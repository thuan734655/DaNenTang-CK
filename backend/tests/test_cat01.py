"""CAT-01. Set CAT01_INTEGRATION=1 to test on disposable PostgreSQL."""
import os
import shutil
from contextlib import closing
from decimal import Decimal

import psycopg2
import pytest
from fastapi.testclient import TestClient

from backend.app import create_app
from backend.catalog import seed as importer
from backend.catalog.adapters import demo
from backend.identity.config import IdentitySettings
from backend.scripts import catalog as runner
from backend.scripts.disposable import disposable_postgres

integration = pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs local Docker")


@pytest.fixture(autouse=True)
def isolate_catalog_config(monkeypatch):
    # runner.connect must not export the developer's .env into later test modules.
    monkeypatch.setenv("PYTHON_DOTENV_DISABLED", "1")


@integration
@pytest.mark.parametrize("db", ["ng_catalog", "ng_test"])
def test_first_install(cluster, db):
    files = sorted((runner.ROOT/"database/postgresql").glob("[0-9]*_*.sql"))
    versions = [int(f.name.split("_")[0]) for f in files]
    assert versions == list(range(1, len(files)+1))
    assert cluster.installed[db] == [f.name for f in files]
    datasets = {"ng_catalog": {"verified-vn": 7, "off": 8}, "ng_test": {"demo": 10}}[db]
    expected = {}
    for name, size in datasets.items():
        batch, digest, _ = importer.snapshot(name)
        expected[batch] = digest
        assert cluster.reports[name] == dict(database=db, dataset=batch, sha256=digest, inserted=size, skipped=0)
    with closing(cluster.connect(db)) as conn, conn.cursor() as cur:
        cur.execute("SELECT version FROM meta.migration ORDER BY version")
        assert [v for v, in cur] == versions
        cur.execute("SELECT dataset, manifest_hash FROM meta.import_batch")
        assert dict(cur) == expected


def test_demo_units():
    _, _, files = importer.snapshot("demo")
    items = [demo(p, i) for i, p in enumerate(files["demo/catalog.json"]["products"])]
    assert {(k, u) for item in items for k, u, _ in item["nutrients"]} == {
        ("sodium", "mg"), ("carbohydrate", "g"), ("protein", "g"), ("potassium", "mg")}
    assert next(i for i in items if i["sku"] == "cracker-serving")["basis"] == {
        "kind": "per_serving", "value": "25", "unit": "g", "display": "1 khẩu phần (25 g)"}


def test_checksum_conflict(tmp_path, monkeypatch):
    monkeypatch.setattr(importer, "ROOT", tmp_path)
    (tmp_path / "demo").mkdir()
    (tmp_path / "demo/catalog.json").write_bytes(b"{}")
    with pytest.raises(ValueError, match="Checksum conflict"):
        importer.snapshot("demo")


def test_mismatched_barcode():
    _, _, files = importer.snapshot("demo")
    product = files["demo/catalog.json"]["products"][0]
    with pytest.raises(ValueError, match="GTIN mismatch"):
        demo(dict(product, gtin14="00000000000000"), 0)


@integration
@pytest.mark.parametrize("db,dataset,required", [
    ("ng_catalog", "demo", "ng_test"),
    ("ng_test", "verified-vn", "ng_catalog"),
    ("ng_test", "off", "ng_catalog"),
])
def test_dataset_isolation(connect, db, dataset, required):
    with closing(connect(db)) as conn, conn.cursor() as cur:
        with pytest.raises(ValueError, match=f"requires {required}"):
            importer.seed(conn, dataset)
        cur.execute("SELECT dataset FROM meta.import_batch")
        assert importer.snapshot(dataset)[0] not in {name for name, in cur}


@integration
@pytest.mark.parametrize("db,dataset", [("ng_catalog", "verified-vn"), ("ng_test", "demo")])
def test_all_label_metadata_and_nutrients(connect, db, dataset):
    _, _, files = importer.snapshot(dataset)
    doc = files[f"{dataset}/catalog.json"]
    real = dataset == "verified-vn"
    with closing(connect(db)) as conn, conn.cursor() as cur:
        for product in doc["products"]:
            code = product["gtin" if real else "gtin13"]
            sku = f"{product['market']}-{code}" if real else product["id"]
            cur.execute("SELECT details FROM catalog.label WHERE product_id=%s", (sku,))
            details = cur.fetchone()[0]
            for key in ("density", "missing_knowledge", "precautionary_statement", "market_listing_url"):
                if key in product:
                    assert details[key] == product[key], sku
            if real:
                nutrition = product["nutrition"]
                basis = nutrition["basis"]
                amounts = dict(nutrition["values"])
                amounts.update(dict.fromkeys(nutrition["unlisted_for_mvp"]))
                nutrients = {k: (v, doc["nutrient_units"][k]) for k, v in amounts.items()}
                manufacturer = product["label_evidence"]["label_revision"]
            else:
                raw = product["measure_basis"]
                kind = "per_serving" if "display" in raw else {"g":"per_100_g", "mL":"per_100_ml"}[raw["unit"]]
                basis = dict(kind=kind, value=raw["amount"], unit=raw["unit"])
                if "display" in raw:
                    basis["display"] = raw["display"]
                nutrients = {}
                for key, value in product["nutrients"].items():
                    field, unit = key.rsplit("_", 1)
                    nutrients[field] = (value, unit)
                manufacturer = None
            cur.execute("""SELECT c.raw_code,c.gtin,p.market,l.name,l.brand,l.variant,l.revision,
                                  l.manufacturer_revision,l.details->'basis',r.body
                           FROM catalog.label l JOIN catalog.code c USING(label_id,product_id)
                           JOIN catalog.product p USING(product_id)
                           JOIN meta.source_row r ON r.row_id=l.origin_row
                           WHERE l.product_id=%s""", (sku,))
            assert cur.fetchall() == [(code, code.zfill(14), product["market"], product["name"],
                product["brand"], product["variant"], 1 if real else product["revision"],
                manufacturer, basis, product)], sku
            cur.execute("""SELECT f.field_key,f.amount,f.unit,f.basis_amount,f.basis_unit,f.status
                           FROM catalog.label l JOIN catalog.section s USING(label_id)
                           JOIN catalog.field f USING(section_id)
                           WHERE l.product_id=%s AND f.kind='nutrient' ORDER BY f.field_key""", (sku,))
            verified = "label_verified" if real else "catalog_verified"
            assert cur.fetchall() == [
                (key, Decimal(value) if value is not None else None, unit, Decimal(basis["value"]),
                 basis["unit"], verified if value is not None else "missing")
                for key, (value, unit) in sorted(nutrients.items())
            ], sku


@integration
def test_every_real_field_links_to_original_pdf(connect):
    _, _, files = importer.snapshot("verified-vn")
    sources = {s["id"]: s for s in files["verified-vn/sources.json"]["sources"]}
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        for p in files["verified-vn/catalog.json"]["products"]:
            evidence = p["label_evidence"]
            source = sources[evidence["source_id"]]
            cur.execute("""SELECT f.field_id,m.external_id,m.uri,m.sha256,e.locator
                FROM catalog.code c JOIN catalog.section s USING(label_id)
                JOIN catalog.field f USING(section_id)
                LEFT JOIN catalog.field_evidence e USING(field_id)
                LEFT JOIN meta.source m ON m.source_id=e.source_id WHERE c.raw_code=%s""", (p["gtin"],))
            rows = cur.fetchall()
            assert rows and len({r[0] for r in rows}) == len(rows)
            for field, *link in rows:
                assert link == [source["id"], source["url"], source["sha256"],
                                f"pdf_page={evidence['pdf_page']}"], (p["gtin"], field)


@integration
def test_external_staging_and_private_labels(connect, app_dsn):
    _, _, files = importer.snapshot("off")
    path = "external/open-food-facts/snapshot.json"
    doc = files[path]
    attribution = {k: doc[k] for k in ("source", "attribution", "database_license")}
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        cur.execute("SELECT source_key,body FROM meta.source_row WHERE path=%s", (path,))
        assert dict(cur) == {p["code"]: {**p, **attribution} for p in doc["products"]}
        cur.execute("SELECT raw_code FROM catalog.code")
        codes = {code for code, in cur}
        external = {p["code"] for p in doc["products"]}
        assert len(codes) == 7 and codes.isdisjoint(external)
    with closing(psycopg2.connect(app_dsn("ng_catalog"))) as conn, conn.cursor() as cur:
        cur.execute("SELECT gtin FROM catalog.current_code")
        assert cur.fetchall() == []
        cur.execute("SELECT product_id FROM catalog.current_label")
        assert cur.fetchall() == []


@integration
def test_public_demo_matches_fixture(app_dsn):
    _, _, files = importer.snapshot("demo")
    expected = sorted((p["id"], p["gtin14"], p["market"], p["revision"], p["status"])
                      for p in files["demo/catalog.json"]["products"] if p["status"] != "draft")
    with closing(psycopg2.connect(app_dsn("ng_test"))) as conn, conn.cursor() as cur:
        cur.execute("""SELECT c.product_id,c.gtin,c.market,l.revision,c.state
                       FROM catalog.current_code c JOIN catalog.current_label l USING(product_id,label_id)
                       ORDER BY c.product_id""")
        assert cur.fetchall() == expected


@integration
@pytest.mark.parametrize("db,size", [("ng_catalog", 7), ("ng_test", 10)])
def test_rerun(connect, db, size):
    with closing(connect(db)) as conn:
        assert runner.migrate(conn) == []
        with conn.cursor() as cur:
            def state():
                cur.execute("SELECT catalog.label_digest(label_id) FROM catalog.label ORDER BY label_id")
                labels = cur.fetchall()
                cur.execute("""SELECT (SELECT count(*) FROM meta.source_row),
                    (SELECT count(*) FROM meta.source), (SELECT count(*) FROM catalog.field),
                    (SELECT count(*) FROM catalog.field_evidence), (SELECT count(*) FROM meta.review),
                    (SELECT count(*) FROM catalog.publication), (SELECT count(*) FROM catalog.code)""")
                counts = cur.fetchone()
                cur.execute("SELECT dataset, manifest_hash FROM meta.import_batch ORDER BY dataset")
                return labels, counts, cur.fetchall()

            before = state()
            assert len(before[0]) == size
            for dataset in (["demo"] if db == "ng_test" else ["verified-vn", "off"]):
                report = importer.seed(conn, dataset)
                assert report["inserted"] == 0
                assert report["skipped"] == (8 if dataset == "off" else size)
            assert state() == before
            cur.execute("SELECT count(*) FROM catalog.current_label")
            assert cur.fetchone()[0] == (9 if db == "ng_test" else 0)


@integration
def test_real_evidence_and_staging(connect):
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        with pytest.raises(ValueError, match="requires ng_test"):
            importer.seed(conn, "demo")
        cur.execute("""SELECT count(*) FROM meta.source_row
            WHERE body->>'verification_status'='external_unverified'""")
        assert cur.fetchone() == (8,)
        cur.execute("""SELECT f.amount,f.unit,f.basis_unit,m.external_id,e.locator
            FROM catalog.field f JOIN catalog.section USING(section_id)
            JOIN catalog.code USING(label_id) JOIN catalog.field_evidence e USING(field_id)
            JOIN meta.source m ON e.source_id=m.source_id
            WHERE gtin='08934614015025' AND field_key='fiber'""")
        assert cur.fetchall() == [(220, "mg", "mL", "fami-original", "pdf_page=27")]


@integration
def test_demo_visibility(connect):
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("""SELECT product_id,amount FROM catalog.current_label
            JOIN catalog.section USING(label_id) JOIN catalog.field USING(section_id)
            WHERE field_key='sodium'""")
        rows = dict(cur)
        assert rows["rice-partial"] is None and rows["no-sodium"] == 0
        assert "oat-draft" not in rows
        cur.execute("SELECT product_id FROM catalog.current_code WHERE state='needs_verification'")
        assert cur.fetchall() == [("oat-verify",)]


@integration
def test_conflict_and_rollback(connect, monkeypatch):
    name, digest, docs = importer.snapshot("demo")
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        monkeypatch.setattr(importer, "snapshot", lambda _: (name, "0"*64, docs))
        with pytest.raises(ValueError, match="Version conflict"):
            importer.seed(conn, "demo")
        monkeypatch.setattr(importer, "snapshot", lambda _: ("demo@broken", digest, docs))
        def fail(cur, batch, dataset, docs):
            cur.execute("INSERT INTO meta.source_row VALUES (DEFAULT,%s,'bad','bad','{}')", (batch,))
            raise ValueError("broken row")
        monkeypatch.setattr(importer, "stage", fail)
        with pytest.raises(ValueError, match="broken row"):
            importer.seed(conn, "demo")
        cur.execute("SELECT count(*) FROM meta.import_batch WHERE dataset='demo@broken'")
        assert cur.fetchone() == (0,)


@integration
def test_runtime(app_dsn):
    dsn = app_dsn("ng_catalog")
    app = create_app(IdentitySettings(database_dsn=dsn))
    with TestClient(app) as client:
        response = client.get("/health")
        assert response.status_code == 200 and response.json() == {"status": "ok"}
        assert app.state.audit_logger.list_events(limit=1) is not None
    with closing(psycopg2.connect(dsn)) as conn, conn.cursor() as cur:
        cur.execute("SELECT current_database(),current_user,count(*) FROM catalog.current_label")
        assert cur.fetchone() == ("ng_catalog", "ng_app", 0)


@pytest.fixture(scope="module")
def recovery_cluster():
    with disposable_postgres() as cluster:
        yield cluster


@integration
def test_failed_migration_stops_and_resumes(recovery_cluster, tmp_path, monkeypatch):
    conn, _, _ = recovery_cluster
    folder = tmp_path / "database/postgresql"
    shutil.copytree(runner.ROOT / "database/postgresql", folder)
    files = sorted(folder.glob("[0-9]*_*.sql"))
    files[1].write_text("BEGIN; INSERT INTO meta.migration(version) VALUES (2); SELECT 1/0; COMMIT;")
    with monkeypatch.context() as patch:
        patch.setattr(runner, "ROOT", tmp_path)
        with pytest.raises(psycopg2.errors.DivisionByZero):
            runner.migrate(conn)
        with conn, conn.cursor() as cur:
            cur.execute("SELECT version FROM meta.migration")
            assert cur.fetchall() == [(1,)]
    assert runner.migrate(conn) == [f.name for f in files[1:]]
    assert runner.migrate(conn) == []


@integration
def test_demo_recovers_after_publication_error(recovery_cluster, monkeypatch):
    _, port, env = recovery_cluster
    with closing(psycopg2.connect(
            host="127.0.0.1", port=port, dbname="ng_test", user="ng_migrate",
            password=env["MIGRATION_PASSWORD"])) as conn:
        runner.migrate(conn)
        publish = importer.publish_fixtures

        def fail_after_writes(cur, batch):
            publish(cur, batch)
            raise RuntimeError("interrupted publication")

        with monkeypatch.context() as patch:
            patch.setattr(importer, "publish_fixtures", fail_after_writes)
            with pytest.raises(RuntimeError, match="interrupted publication"):
                importer.seed(conn, "demo")
        with conn.cursor() as cur:
            cur.execute("""SELECT (SELECT count(*) FROM meta.import_batch),
                (SELECT count(*) FROM catalog.label), (SELECT count(*) FROM meta.review),
                (SELECT count(*) FROM catalog.publication)""")
            assert cur.fetchone() == (1, 10, 0, 0)
            report = importer.seed(conn, "demo")
            assert (report["inserted"], report["skipped"]) == (0, 10)
            cur.execute("SELECT state,count(*) FROM catalog.publication GROUP BY state")
            assert dict(cur) == {"published": 8, "needs_verification": 1}
            cur.execute("SELECT count(*) FROM meta.review")
            assert cur.fetchone() == (9,)


@integration
def test_invalid_external_status_rolls_back_whole_batch(connect, monkeypatch):
    _, digest, docs = importer.snapshot("off")
    products = docs["external/open-food-facts/snapshot.json"]["products"]
    products[-1]["verification_status"] = "label_verified"
    monkeypatch.setattr(importer, "snapshot", lambda _: ("off@invalid", digest, docs))
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM meta.source_row")
        before = cur.fetchone()
        with pytest.raises(ValueError, match=products[-1]["code"]) as error:
            importer.seed(conn, "off")
        assert str(error.value.__cause__) == "Unexpected external status"
        cur.execute("SELECT count(*) FROM meta.source_row")
        assert cur.fetchone() == before
        cur.execute("SELECT count(*) FROM meta.import_batch WHERE dataset='off@invalid'")
        assert cur.fetchone() == (0,)


def test_connection_overrides(monkeypatch):
    for key, value in dict(PGHOST="db", PGPORT="5438", PGUSER="owner", MIGRATION_PASSWORD="test").items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(psycopg2, "connect", lambda **kwargs: kwargs)
    options = runner.connect("ng_test")
    assert (options["host"], options["port"], options["user"]) == ("db", 5438, "owner")


@integration
def test_allergen_observations(monkeypatch):
    snapshot = importer.snapshot("demo")
    products = snapshot[2]["demo/catalog.json"]["products"]
    sample = next(p["declared_allergens"][0] for p in products if p["declared_allergens"])
    products[0]["declared_allergens"] = [sample, dict(sample, id="other"), dict(sample, text="second")]
    products[1]["declared_allergens"] = None
    products[2]["declared_allergens"] = []
    monkeypatch.setattr(importer, "snapshot", lambda _: snapshot)
    with disposable_postgres() as (_, port, env):
        monkeypatch.setenv("PGPORT", str(port))
        monkeypatch.setenv("PGHOST", "127.0.0.1")
        monkeypatch.setenv("PGUSER", "ng_migrate")
        monkeypatch.setenv("MIGRATION_PASSWORD", env["MIGRATION_PASSWORD"])
        with closing(runner.connect("ng_test")) as conn, conn.cursor() as cur:
            runner.migrate(conn)
            importer.seed(conn, "demo")
            cur.execute("SELECT checked_on FROM meta.source WHERE namespace='demo'")
            assert cur.fetchone()[0].isoformat() == "2026-11-30"
            cur.execute("""SELECT product_id,coverage FROM catalog.label JOIN catalog.section USING(label_id)
                           WHERE kind='allergens'""")
            coverage = dict(cur.fetchall())
            assert [coverage[p["id"]] for p in products[:3]] == ["partial", "unobserved", "partial"]
            cur.execute("""SELECT field_key,occurrence,raw_text FROM catalog.label
                           JOIN catalog.section USING(label_id) JOIN catalog.field USING(section_id)
                           WHERE product_id=%s AND catalog.field.kind='allergen' ORDER BY field_id""",
                        (products[0]["id"],))
            assert cur.fetchall() == [(sample["id"], 1, sample["text"]), ("other", 1, sample["text"]),
                                      (sample["id"], 2, "second")]
