"""Pinned CAT-01 snapshots, one atomic staging transaction per dataset."""
import json
from hashlib import sha256
from pathlib import Path

from psycopg2.extras import Json

from .adapters import demo, insert_id, verified, write_label

ROOT = Path(__file__).resolve().parents[2] / "datasets"
MANIFEST = Path(__file__).with_name("manifest.json")


def snapshot(dataset):
    spec = json.loads(MANIFEST.read_bytes())[dataset]
    docs = {}
    for path, expected in sorted(spec["files"].items()):
        data = (ROOT / path).read_bytes()
        if sha256(data).hexdigest() != expected:
            raise ValueError(f"Checksum conflict: {path}, version {spec['version']}")
        docs[path] = json.loads(data)
    digest = sha256(json.dumps(spec["files"], sort_keys=True).encode()).hexdigest()
    return f"{dataset}@{spec['version']}", digest, docs


def stage(cur, batch, dataset, docs):
    def row(path, key, body):
        return insert_id(cur, """INSERT INTO meta.source_row(batch_id,path,source_key,body)
            VALUES (%s,%s,%s,%s) RETURNING row_id""", batch, path, key, Json(body))

    path = next(k for k in docs if k.endswith(("catalog.json", "snapshot.json")))
    doc = docs[path]
    sources = {}
    if dataset == "verified-vn":
        src = "verified-vn/sources.json"
        for s in docs[src]["sources"]:
            sources[s["id"]] = insert_id(cur, """
                INSERT INTO meta.source(namespace,external_id,version,row_id,title,issuer,
                    uri,sha256,checked_on,rights_note,attributes)
                VALUES ('verified-vn',%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING source_id""",
                s["id"], s["sha256"], row(src, s["id"], s), s["id"], s["publisher"],
                s["url"], s["sha256"], s["checked_on"], "Manufacturer artwork, reference only",
                Json({"media_type": s["media_type"], "evidence_type": s["evidence_type"]}))
    elif dataset == "demo":
        sources["synthetic-demo-v1"] = insert_id(cur, """
            INSERT INTO meta.source(namespace,external_id,version,title,issuer,uri,checked_on,rights_note)
            VALUES ('demo','synthetic-demo-v1','1','Demo catalog','NutriGuard',%s,
                    DATE '2026-11-30','Synthetic fixtures only') RETURNING source_id""", path)

    for index, p in enumerate(doc["products"]):
        key = p[{"off": "code", "demo": "id", "verified-vn": "gtin"}[dataset]]
        try:
            if dataset == "off":
                if p["verification_status"] != "external_unverified":
                    raise ValueError("Unexpected external status")
                row(path, key, {**p, **{k: doc[k] for k in ("source", "attribution", "database_license")}})
                continue
            item = demo(p, index) if dataset == "demo" else verified(p, doc["nutrient_units"])
            write_label(cur, row(path, key, p), sources[item["source"]], p, item)
        except Exception as exc:
            raise ValueError(f"Import failed: {path} / {key}") from exc


def publish_fixtures(cur, batch):
    # Only ng_test has synthetic approvals. Real labels await CAT-05.
    cur.execute("""
        SELECT l.label_id,l.product_id,l.details->>'status' FROM catalog.label l
        JOIN meta.source_row r ON l.origin_row=r.row_id
        WHERE r.batch_id=%s AND l.details->>'status' <> 'draft'
          AND NOT EXISTS (SELECT FROM catalog.publication p WHERE p.label_id=l.label_id)
        ORDER BY l.label_id""", (batch,))
    for label, sku, status in cur.fetchall():
        review = insert_id(cur, """
            INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
            VALUES ('fixture','catalog','approve',%s,catalog.label_digest(%s),'synthetic test')
            RETURNING review_id""", f"label/{label}", label)
        cur.execute("""INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
            VALUES (%s,%s,%s,%s,now()+interval '1 year')""", (sku, label, status, review))


def seed(conn, dataset):
    name, digest, docs = snapshot(dataset)
    expected = "ng_test" if dataset == "demo" else "ng_catalog"
    with conn, conn.cursor() as cur:
        cur.execute("SELECT current_database()")
        if cur.fetchone()[0] != expected:
            raise ValueError(f"{dataset} requires {expected}")
        cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (name,))
        cur.execute("SELECT batch_id,manifest_hash FROM meta.import_batch WHERE dataset=%s", (name,))
        existing = cur.fetchone()
        if existing:
            batch, previous = existing
            if digest != previous:
                raise ValueError(f"Version conflict: {name}")
        else:
            batch = insert_id(cur, """INSERT INTO meta.import_batch(dataset,manifest_hash)
                VALUES (%s,%s) RETURNING batch_id""", name, digest)
            stage(cur, batch, dataset, docs)
    if dataset == "demo":
        with conn, conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (name,))
            publish_fixtures(cur, batch)
    size = sum(len(d.get("products", [])) for d in docs.values())
    return dict(database=expected, dataset=name, sha256=digest,
                inserted=0 if existing else size, skipped=size if existing else 0)
