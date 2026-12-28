"""CAT-06 reproducibility checks. No connections to persistent databases."""
import argparse
from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
from math import ceil, isfinite
import os
import platform
from pathlib import Path
from statistics import median
import subprocess
import sys
from time import perf_counter_ns

from fastapi.testclient import TestClient
import psycopg2

from backend.app import create_app
from backend.catalog.seed import snapshot
from backend.identity.config import IdentitySettings
from .catalog import ROOT, TARGETS, migrate, seed
from .disposable import POSTGRES_IMAGE, disposable_postgres

LOCK = ROOT / "backend/catalog/acceptance.lock.json"
CASES = ROOT / "backend/catalog/search_cases.json"
PACK_CASES = ROOT / "backend/catalog/pack_cases.json"
DEMO = ROOT / "datasets/demo/catalog.json"
ROUNDS = 10


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def inputs():
    paths = [CASES, PACK_CASES, ROOT/"backend/catalog/manifest.json", ROOT/"datasets/verified-vn/cases.json",
             ROOT/"backend/requirements-cat06.txt", ROOT/"admin-web/package-lock.json",
             ROOT/"infra/keycloak/realm-dev.json", ROOT/"infra/keycloak/docker-compose.yml",
             ROOT/"infra/postgres/init.sh", ROOT/"compose.yaml", ROOT/"backend/app.py",
             ROOT/"database/check_design.py", ROOT/"backend/scripts/catalog.py",
             ROOT/"backend/scripts/disposable.py", Path(__file__).resolve()]
    for pattern in ("backend/catalog/*.py", "datasets/scripts/*.py"):
        paths.extend(ROOT.glob(pattern))
    for pattern in ("database/postgresql/*.sql", "database/sqlite/*.sql", "datasets/demo/**/*",
                    "datasets/medical/**/*"):
        paths.extend(p for p in ROOT.glob(pattern) if p.suffix in
                     {".sql", ".json", ".jsonl", ".png", ".xml", ".xlsx"})
    files = {p.relative_to(ROOT).as_posix(): sha256(p.read_bytes()).hexdigest() for p in sorted(paths)}
    batches = {}
    for db, names in TARGETS.items():
        for name in names:
            version, checksum, _ = snapshot(name)
            batches[version] = {"db": db, "sha256": checksum}
    return dict(postgres=POSTGRES_IMAGE, batches=batches, files=files)


def rows(cur, query):
    cur.execute(query)
    return [dict(zip([d.name for d in cur.description], row)) for row in cur.fetchall()]


def inventory(conn):
    with conn, conn.cursor() as cur:
        labels = rows(cur, """SELECT product_id,gtin14,revision,manufacturer_revision,status,source_id,
            name,variant FROM admin.label_history ORDER BY product_id,revision""")
        fields = rows(cur, """SELECT l.product_id,l.revision,f.kind,f.field_key,f.status,
            count(*) AS occurrences, count(*) FILTER (WHERE EXISTS (
                SELECT FROM catalog.field_evidence e WHERE e.field_id=f.field_id
                AND btrim(e.locator)<>'')) AS evidenced
            FROM catalog.label l JOIN catalog.section s USING(label_id)
            JOIN catalog.field f USING(section_id)
            GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5""")
        sources = rows(cur, """SELECT namespace,external_id,version,uri,issuer,rights_note,
            CASE WHEN namespace <> 'demo' THEN checked_on::text END AS checked_on
            FROM meta.source ORDER BY namespace,external_id,version""")
        external = rows(cur, """SELECT body->>'source' AS source, body->>'verification_status' AS status,
            body->>'database_license' AS license,body->>'attribution' AS attribution,count(*) AS records
            FROM meta.source_row WHERE body ? 'database_license' GROUP BY 1,2,3,4 ORDER BY 1,2,3,4""")
        versions = rows(cur, "SELECT version FROM meta.migration ORDER BY version")
        batches = rows(cur, "SELECT dataset,manifest_hash FROM meta.import_batch ORDER BY dataset")
        return dict(schema=[v["version"] for v in versions], batches=batches, labels=labels,
                    sources=sources, external=external, fields=fields, **field_totals(labels, fields))


def field_totals(labels, fields):
    counts = Counter()
    per_sku = {v["product_id"]: Counter() for v in labels}
    revisions = {(v["product_id"], v["revision"]) for v in labels}
    evidenced = 0
    for field in fields:
        sku, status = field["product_id"], field["status"]
        n, linked = field["occurrences"], field["evidenced"]
        if (sku, field["revision"]) not in revisions:
            raise ValueError(f"Unknown label revision: {sku}")
        if type(n) is not int or type(linked) is not int or not 0 <= linked <= n or n == 0:
            raise ValueError(f"Invalid field counts: {sku}")
        if status in ("label_verified", "catalog_verified", "reconciled") and linked != n:
            raise ValueError(f"Missing evidence: {sku}")
        counts[status] += n
        per_sku[sku][status] += n
        evidenced += linked
    return dict(by_status=dict(counts), per_sku={k: dict(v) for k, v in per_sku.items()},
                evidenced=evidenced)


def verify_inventory(inventory, lock):
    migrations = sorted(int(Path(path).stem.split("_")[0]) for path in lock["files"]
                        if Path(path).match("database/postgresql/[0-9]*_*.sql"))
    for db, data in inventory.items():
        if not migrations or data["schema"] != migrations:
            raise ValueError(f"Migration mismatch: {db}")
        expected = sorted((name, batch["sha256"]) for name, batch in lock["batches"].items()
                          if batch["db"] == db)
        actual = sorted((b["dataset"], b["manifest_hash"]) for b in data["batches"])
        if actual != expected:
            raise ValueError(f"Seed mismatch: {db}")
        for key, value in field_totals(data["labels"], data["fields"]).items():
            if data[key] != value:
                raise ValueError(f"Incorrect inventory {key}: {db}")


def search_cases(db):
    if db == "ng_catalog":
        groups = json.loads(CASES.read_bytes()) + json.loads(PACK_CASES.read_bytes())
        cases = [(q, ["VN-"+sku], []) for sku, *variants in groups for q in variants]
    else:
        cases = [(c["query"], c["candidates"], c["excluded"])
                 for c in json.loads(DEMO.read_bytes())["search"]]
    if not cases or len({q for q, _, _ in cases}) != len(cases):
        raise ValueError(f"Empty or duplicate query set: {db}")
    return cases


def summary(results):
    times = [ms for r in results for ms in r["warm_ms"]]
    return dict(top5=sum(r["top5"] for r in results),
                wrong_first=sum(r["wrong_first"] for r in results),
                no_hit=sum(not r["hits"] for r in results), samples=len(times),
                median_ms=round(median(times),3), p95_ms=sorted(times)[ceil(.95*len(times))-1])


def measure(api, cases):
    results = []
    for turn in range(ROUNDS + 1):
        for i, (query, expected, excluded) in enumerate(cases):
            start = perf_counter_ns()
            r = api.get("/v1/catalog/search", params={"q":query, "limit":5})
            elapsed = (perf_counter_ns()-start)/1e6
            r.raise_for_status()
            ids = [p["id"] for p in r.json()["candidates"]]
            if len(ids)>5 or len(set(ids)) != len(ids) or set(ids).intersection(excluded):
                raise ValueError(f"Invalid search result for {query}: {ids}")
            if turn:
                results[i]["warm_ms"].append(round(elapsed, 6))
                if ids != results[i]["hits"]:
                    raise ValueError(f"Unstable ranking: {query}")
            else:
                results.append(dict(query=query, expected=expected, hits=ids,
                                    top5=set(expected).issubset(ids),
                                    wrong_first=bool(ids and ids[0] not in expected),
                                    first_pass_ms=round(elapsed, 6), warm_ms=[]))
    return dict(cases=results, **summary(results))


def benchmark(conn, dsn, data):
    real = conn.info.dbname == "ng_catalog"
    cases = search_cases(conn.info.dbname)
    if real:
        queries = json.loads(CASES.read_bytes())
        if sorted("VN-"+q[0] for q in queries) != sorted(v["product_id"] for v in data["labels"]):
            raise ValueError("Query set does not match catalog")
        # Test publication exists only in the disposable instance, after inventory.
        with conn, conn.cursor() as cur:
            cur.execute("SELECT label_id FROM catalog.label ORDER BY label_id")
            for label, in cur.fetchall():
                cur.execute("""INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
                    VALUES ('cat06','catalog','approve',%s,catalog.label_digest(%s),'isolated benchmark')
                    RETURNING review_id""", (f"label/{label}", label))
                cur.execute("""INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
                    SELECT product_id,label_id,'published',%s,now()+interval '1 day'
                    FROM catalog.label WHERE label_id=%s""", (cur.fetchone()[0], label))
    with TestClient(create_app(IdentitySettings(database_dsn=dsn))) as api:
        for label in data["labels"]:
            r = api.get("/v1/catalog/products/by-code/"+label["gtin14"])
            r.raise_for_status()
            p = r.json()["product"]
            if not real and label["status"]=="draft":
                if r.json()["status"]!="not_found":
                    raise ValueError("Draft leaked")
            elif not p or (p["id"],p["variant"],p["revision"]) != (
                    label["product_id"],label["variant"],label["revision"]):
                raise ValueError(f"GTIN mismatch: {label['gtin14']}")
        return dict(gtin_checked=len(data["labels"]), **measure(api, cases))


def clean_run():
    inventories, metrics = {}, {}
    with disposable_postgres() as (catalog, port, env):
        with closing(psycopg2.connect(host="127.0.0.1", port=port, dbname="ng_test",
                                      user="ng_migrate", password=env["MIGRATION_PASSWORD"])) as demo:
            for conn in (catalog, demo):
                db = conn.info.dbname
                migrate(conn)
                if db=="ng_test":
                    subprocess.run([sys.executable, "database/check_design.py", "--postgres"], cwd=ROOT,
                        env=dict(os.environ, PGHOST="127.0.0.1", PGPORT=str(port), PGDATABASE=db,
                                 PGUSER="ng_migrate", PGPASSWORD=env["MIGRATION_PASSWORD"]), check=True)
                for name in TARGETS[db]:
                    seed(conn,name)
                data = inventory(conn)
                if migrate(conn) or any(seed(conn,n)["inserted"] for n in TARGETS[db]) or inventory(conn)!=data:
                    raise ValueError(f"Non-idempotent migration or seed: {db}")
                inventories[db] = data
                dsn = f"postgresql://ng_app:{env['APP_PASSWORD']}@127.0.0.1:{port}/{db}"
                metrics[db] = benchmark(conn,dsn,data)
            return dict(postgres=catalog.server_version, inventory_sha256=digest(inventories),
                        metrics=metrics), inventories


def verify_report(report, lock):
    if report["lock_sha256"] != digest(lock) or report["warm_rounds"] != ROUNDS:
        raise ValueError("Report does not match locked inputs or round count")
    inventory = report["inventory"]
    if set(inventory) != set(TARGETS) or len(report["runs"]) != 2:
        raise ValueError("Expected two complete clean installs")
    verify_inventory(inventory, lock)
    for run in report["runs"]:
        if run["inventory_sha256"] != digest(inventory) or set(run["metrics"]) != set(TARGETS):
            raise ValueError("Inventory or database mismatch")
        for db, data in inventory.items():
            metrics = run["metrics"][db]
            cases = metrics["cases"]
            expected_cases = search_cases(db)
            if metrics["gtin_checked"] != len(data["labels"]) or len(cases) != len(expected_cases):
                raise ValueError(f"Coverage mismatch: {db}")
            visible = {v["product_id"] for v in data["labels"]
                       if db == "ng_catalog" or v["status"] in ("published","needs_verification")}
            for case, (query, expected, excluded) in zip(cases, expected_cases, strict=True):
                if case["query"] != query or case["expected"] != expected:
                    raise ValueError(f"Query or target mismatch: {query}")
                hits = case["hits"]
                if (not isinstance(hits, list) or len(hits)>5 or len(set(hits)) != len(hits)
                        or set(hits)-visible or set(hits).intersection(excluded)
                        or case["top5"] is not set(expected).issubset(hits)
                        or case["wrong_first"] is not bool(hits and hits[0] not in expected)):
                    raise ValueError(f"Invalid ranking: {query}")
                if len(case["warm_ms"]) != ROUNDS or any(
                        type(t) not in (float,int) or not isfinite(t) or t <= 0
                        for t in [case["first_pass_ms"], *case["warm_ms"]]):
                    raise ValueError(f"Invalid latency samples: {query}")
            for key, value in summary(cases).items():
                if metrics[key] != value:
                    raise ValueError(f"Incorrect {key}: {db}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write-lock", action="store_true")
    mode.add_argument("--check-lock", action="store_true")
    mode.add_argument("--check-report", type=Path)
    parser.add_argument("--output", default="cat06-report.json")
    args = parser.parse_args()
    lock = inputs()
    if args.write_lock:
        LOCK.write_text(json.dumps(lock,indent=2)+"\n", encoding="utf8")
        return
    if lock != json.loads(LOCK.read_bytes()):
        raise ValueError("CAT-06 input drift. Review inputs before updating acceptance.lock.json")
    if args.check_lock:
        print("CAT-06 lock OK",digest(lock))
        return
    if args.check_report:
        verify_report(json.loads(args.check_report.read_bytes()), lock)
        print("CAT-06 report OK", digest(lock))
        return
    for script in ("check_verified_vn","validate_demo","validate_medical"):
        subprocess.run([sys.executable, f"datasets/scripts/{script}.py"],cwd=ROOT,check=True)
    runs = []
    for _ in range(2):
        run,data = clean_run()
        if runs and runs[0]["inventory_sha256"]!=run["inventory_sha256"]:
            raise ValueError("Clean installs differ")
        runs.append(run)
        print(run["inventory_sha256"],flush=True)
    report = dict(lock_sha256=digest(lock), os=platform.platform(), cpu=platform.processor(),
                  logical_cpus=os.cpu_count(), python=platform.python_version(),
                  warm_rounds=ROUNDS, runs=runs, inventory=data)
    verify_report(report, lock)
    Path(args.output).write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf8")


if __name__ == "__main__":
    main()
