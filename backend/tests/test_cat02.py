"""CAT-02 API tests. All test publications are rolled back on connection close."""
import json
import os
from contextlib import closing
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from psycopg2.extras import RealDictCursor

from backend.app import create_app
from backend.catalog.adapters import normalize_text
from backend.catalog.router import database
from backend.identity.config import IdentitySettings
from backend.scripts.catalog import ROOT
from backend.scripts.disposable import disposable_postgres

pytestmark = pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
DEMO = json.loads((ROOT / "datasets/demo/catalog.json").read_bytes())
REAL = json.loads((ROOT / "datasets/verified-vn/cases.json").read_bytes())
PRODUCTS = "/v1/catalog/products/"
BY_CODE = PRODUCTS + "by-code/"


@pytest.fixture(scope="module")
def client(cluster):
    dsn = cluster.app_dsn("ng_test")
    with TestClient(create_app(IdentitySettings(database_dsn=dsn))) as api:
        yield api


@pytest.mark.parametrize("case", DEMO["lookup"])
def test_lookup(client, case):
    body = client.get(BY_CODE + case["gtin14"]).json()
    assert body["status"] == case["status"]
    if "expected" in case:
        assert body["product"]["id"] == case["expected"]
        if case["status"] == "needs_verification":
            assert body["product"]["status"] == "needs_verification"
            assert "sodium_mg" in body["missing_fields"]
            assert body["product"]["nutrients"]["sodium_mg"] is None
            sodium = next(f for f in body["fields"] if f["field_key"] == "sodium_mg")
            assert sodium["value"] == "390" and sodium["status"] == "needs_verification"
        else:
            assert body["missing_fields"] == case.get("missing_fields", [])
        assert all(f["evidence"] for f in body["fields"])
    else:
        assert body["product"] is None


@pytest.mark.parametrize("case", DEMO["search"])
def test_top_five(client, case):
    hits = client.get("/v1/catalog/search", params={"q": case["query"]}).json()["candidates"]
    ids = {h["id"] for h in hits}
    assert set(case["candidates"]) <= ids and len(hits) <= 5
    assert not ids.intersection(case["excluded"])
    for h in hits:
        assert client.get(PRODUCTS + h["id"]).json()["product"]["variant"] == h["variant"]


def test_contract(client):
    cracker = client.get(PRODUCTS+"cracker-serving").json()["product"]
    assert cracker["measure_basis"]["display"] == "1 khẩu phần (25 g)"
    hits = client.get("/v1/catalog/search", params={"q": "  BANH   YÊN MẠCH VỊ CAC", "limit": 1})
    assert hits.json()["candidates"][0]["id"] == "oat-cocoa"
    for code in ("123", "02000000000016"):
        bad = client.get(BY_CODE + code)
        assert bad.status_code == 422 and bad.json()["code"] == "INVALID_CODE_422"
    assert client.get(PRODUCTS+"oat-draft").json()["status"] == "not_found"
    assert client.get(PRODUCTS+"oat-original?market=US").json()["status"] == "not_found"
    for sku, value in [("rice-partial", None), ("no-sodium", "0")]:
        r = client.get(PRODUCTS+sku)
        assert r.json()["product"]["nutrients"]["sodium_mg"] == value
        assert r.headers["etag"] == r.json()["etag"]
        cached = client.get(PRODUCTS+sku, headers={"If-None-Match": r.headers["etag"]})
        assert cached.status_code == 304 and not cached.content
        assert cached.headers["X-Verify-Until"] == r.json()["verify_until"]


def publish(cur, label, state="published"):
    cur.execute("""INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
        VALUES ('cat02-test','catalog',%s,%s,catalog.label_digest(%s),'rollback test')
        RETURNING review_id""", ("withdraw" if state == "withdrawn" else "approve", f"label/{label}", label))
    cur.execute("""INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
        SELECT product_id,label_id,%s,%s,now()+interval '1 day' FROM catalog.label WHERE label_id=%s""",
        (state, cur.fetchone()[0], label))


def transactional_api(conn):
    app = create_app()
    def cursor():
        return conn.cursor(cursor_factory=RealDictCursor)
    app.dependency_overrides[database] = cursor
    return TestClient(app)


@pytest.mark.parametrize("status", ["unverified", "conflict"])
def test_pending_field_on_published_label(status, connect):
    with closing(connect("ng_test")) as conn, conn.cursor() as cur, transactional_api(conn) as api:
        def dashboard_counts():
            cur.execute("SELECT total,published,verification,draft,withdrawn FROM admin.catalog_counts")
            return cur.fetchone()

        total, published, verification, draft, withdrawn = dashboard_counts()
        cur.execute("""SELECT label_id,section_id FROM catalog.label JOIN catalog.section USING(label_id)
                       WHERE product_id='oat-draft' AND kind='nutrition'""")
        label, section = cur.fetchone()
        cur.execute("""INSERT INTO catalog.field(section_id,field_key,kind,amount,unit,
                       basis_amount,basis_unit,status) VALUES (%s,'fiber','nutrient',5,'g',100,'g',%s)""",
                    (section, status))
        publish(cur, label)
        data = api.get(PRODUCTS+"oat-draft").json()
        assert data["status"] == data["product"]["status"] == "needs_verification"
        assert data["missing_fields"] == ["fiber_g"]
        assert data["product"]["nutrients"]["fiber_g"] is None
        assert data["product"]["nutrients"]["sodium_mg"] == "40"
        hits = api.get("/v1/catalog/search", params={"q": "banh yen mach"}).json()["candidates"]
        assert next(h for h in hits if h["id"] == "oat-draft")["status"] == "needs_verification"
        # CAT-03 must classify this SKU once, in the same bucket as CAT-02.
        assert dashboard_counts() == (total, published, verification + 1, draft - 1, withdrawn)
        publish(cur, label, "withdrawn")
        assert dashboard_counts() == (total, published, verification, draft - 1, withdrawn + 1)


def test_lifecycle(connect):
    with closing(connect("ng_test")) as conn, conn.cursor() as cur, transactional_api(conn) as api:
        url = BY_CODE + "02000000000015"
        first = api.get(url)
        assert first.json()["sections"] and first.json()["verify_until"].endswith("Z")
        headers = {"If-None-Match": first.headers["etag"]}
        assert api.get(url, headers=headers).status_code == 304
        cur.execute("""INSERT INTO catalog.label(product_id,revision,brand,name,variant,pack_text,
            search_text,details) SELECT product_id,2,brand,name,variant,pack_text,search_text,details
            FROM catalog.label WHERE product_id='oat-original' AND revision=1 RETURNING label_id""")
        label = cur.fetchone()[0]
        cur.execute("""INSERT INTO catalog.code(product_id,gtin,raw_code,symbology,source_id,label_id)
            SELECT product_id,gtin,raw_code,symbology,source_id,%s FROM catalog.code
            WHERE product_id='oat-original'""", (label,))
        publish(cur, label, "needs_verification")
        changed = api.get(url, headers=headers)
        conflict = api.get(PRODUCTS+"oat-original?revision=1")
        assert conflict.status_code == 409
        assert conflict.headers["cache-control"] == "no-store"
        assert conflict.json()["code"] == "VERSION_CONFLICT"
        assert conflict.json()["message"]
        assert changed.json()["label_version"] == 2 and changed.json()["evidence"] == []
        assert changed.headers["etag"] != first.headers["etag"]
        cur.execute("SELECT label_id FROM catalog.label WHERE product_id='oat-draft'")
        draft = cur.fetchone()[0]
        cur.execute("""INSERT INTO catalog.code(product_id,gtin,raw_code,symbology,source_id,label_id)
            SELECT 'oat-draft',gtin,raw_code,symbology,source_id,%s FROM catalog.code WHERE label_id=%s""",
            (draft, label))
        publish(cur, draft)
        ambiguous = api.get(url, headers=headers).json()
        assert ambiguous["status"] == "ambiguous" and ambiguous["product"] is None
        assert {h["id"] for h in ambiguous["candidates"]} == {"oat-original", "oat-draft"}
        assert api.get(PRODUCTS+"oat-draft").json()["product"]["id"] == "oat-draft"
        publish(cur, draft, "withdrawn")
        publish(cur, label, "withdrawn")
        assert api.get(url, headers={"If-None-Match": changed.headers["etag"]}).json()["status"] == "not_found"


def test_verified_cases(connect):
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur, transactional_api(conn) as api:
        cur.execute("SELECT label_id FROM catalog.label WHERE revision=1 AND product_id LIKE 'VN-%'")
        for (label,) in cur.fetchall():
            publish(cur, label)
        for ml, gtin in [(500, "8934637517254"), (750, "8934637517315")]:
            for brand in ("cholimex", "cholimx"):
                for unit in (" ml", "ml", "mL"):
                    query = f"nuoc mam {brand} {ml}{unit}"
                    hits = api.get("/v1/catalog/search", params={"q": query}).json()
                    assert hits["candidates"][0]["id"] == "VN-"+gtin, query
        for case in REAL["cases"]:
            data = api.get(BY_CODE + case["gtin"].zfill(14)).json()
            if case["status"] == "ocr_required":
                assert data["status"] == "not_found"
                continue
            p = data["product"]
            assert p["variant"] == case["variant"] and data["status"] == "found"
            basis = p["measure_basis"]
            assert all(e["page"] and e["url"] for e in data["evidence"])
            for metric, expected in case["portion_nutrients"].items():
                if expected.get("reason") == "incompatible_unit":
                    assert basis["unit"] != case["input"]["unit"]
                elif expected.get("reason") == "not_listed_on_label":
                    assert any(k.startswith(metric+"_") for k in data["missing_fields"])
                else:
                    value = p["nutrients"][metric+"_"+expected["unit"].lower()]
                    scaled = Decimal(value)*Decimal(case["input"]["portion"])/Decimal(basis["amount"])
                    assert scaled == Decimal(expected["value"])
            allergens = {a["id"]: a["type"] for a in p["declared_allergens"]}
            for key, expected in case["allergen_checks"].items():
                assert allergens.get(key, "no_label_evidence") == expected


def assert_fold_vi_matches_python(conn):
    with conn.cursor() as cur:
        for text in ("  Đậu  NÀNH\t vị  cacao  ", "   ", "Bánh\n   yến mạch"):
            cur.execute("SELECT catalog.fold_vi(%s)", (text,))
            assert cur.fetchone()[0] == normalize_text(text)


def test_fold_vi_matches_python(connect):
    with closing(connect("ng_test")) as conn:
        assert_fold_vi_matches_python(conn)


def test_fold_vi_from_numbered_migrations_only():
    # A new database installed via psql never runs repeatable_fold_vi.sql.
    with disposable_postgres() as (conn, _, _):
        conn.autocommit = True
        with conn.cursor() as cur:
            for migration in sorted((ROOT / "database/postgresql").glob("[0-9]*_*.sql")):
                cur.execute(migration.read_text(encoding="utf-8"))
        assert_fold_vi_matches_python(conn)
