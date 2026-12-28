"""CAT-02 regression tests for public lookup, Vietnamese search and revalidation."""
from contextlib import closing
import unicodedata

import pytest

from backend.tests.test_cat02 import (
    BY_CODE, DEMO, PRODUCTS, client, publish, pytestmark, transactional_api,
)

SEARCH = "/v1/catalog/search"


@pytest.mark.parametrize("code", ["0200000000001", "020000000000150", "0200000000001X",
                                  "02000000000016", "０２００００００００００１５"])
def test_invalid_code(client, code):
    response = client.get(BY_CODE + code)
    assert response.status_code == 422
    assert response.json()["code"] == "INVALID_CODE_422"


@pytest.mark.parametrize("params", [
    {}, {"q": ""}, {"q": "x"*161}, {"q": "banh", "limit": 0},
    {"q": "banh", "limit": 51}, {"q": "banh", "market": "vn"},
])
def test_search_validation(client, params):
    assert client.get(SEARCH, params=params).status_code == 422


@pytest.mark.parametrize("query,sku", [
    ("  BÁNH   YẾN MẠCH VỊ CACAO  ", "oat-cocoa"),
    (unicodedata.normalize("NFD", "Bánh gạo rong biển"), "rice-partial"),
    ("cacao", "oat-cocoa"), ("hon hop dau va hat", "bean-mix"),
])
def test_vietnamese_search_and_selection(client, query, sku):
    hits = client.get(SEARCH, params={"q": query}).json()["candidates"]
    assert 0 < len(hits) <= 5 and len({p["id"] for p in hits}) == len(hits)
    assert sku in {p["id"] for p in hits}
    source = {p["id"]: p for p in DEMO["products"] if p["status"] != "draft"}
    for hit in hits:
        expected = source[hit["id"]]
        detail = client.get(PRODUCTS+hit["id"], params={"revision": hit["revision"]}).json()["product"]
        for key in ("id", "name", "brand", "variant", "pack", "market", "gtin14", "revision"):
            assert hit[key] == detail[key] == expected[key]


def test_brand_and_market(client):
    params = {"q": "NutriGuard Demo", "limit": 50}
    hits = client.get(SEARCH, params=params).json()["candidates"]
    assert {h["id"] for h in hits} == {p["id"] for p in DEMO["products"] if p["status"] != "draft"}
    for extra in ({"market": "US"}, {"q": "   "}):
        assert client.get(SEARCH, params={**params, **extra}).json()["candidates"] == []


@pytest.mark.parametrize("p", DEMO["products"], ids=lambda p: p["id"])
def test_lookup_matches_details_and_evidence(client, p):
    scan = client.get(BY_CODE+p["gtin14"])
    detail = client.get(PRODUCTS+p["id"])
    assert scan.status_code == detail.status_code == 200
    if p["status"] == "draft":
        for r in (scan, detail):
            assert r.json()["status"] == "not_found" and r.json()["product"] is None
            assert not r.json()["evidence"] and not r.json()["candidates"]
        return
    data = scan.json()
    assert data == detail.json()
    assert data["product"]["id"] == p["id"] and data["label_version"] == p["revision"]
    assert data["product"]["density"] == p.get("density")
    assert data["product"]["missing_knowledge"] == p.get("missing_knowledge", [])
    assert data["fields"]
    for field in data["fields"]:
        assert field["evidence"]
        for e in field["evidence"]:
            assert e["source"] == p["provenance"] and e["revision"] == p["revision"]
            assert e["field_scope"] == field["field_key"] and e["locator"]


@pytest.mark.parametrize("path", [BY_CODE+"02000000000992", PRODUCTS+"oat-draft",
                                  BY_CODE+"02000000000015?market=US"])
def test_miss_is_never_cacheable(client, path):
    r = client.get(path, headers={"If-None-Match": "*"})
    assert r.status_code == 200 and r.json()["status"] == "not_found"
    assert r.headers["cache-control"] == "no-store" and "etag" not in r.headers


@pytest.mark.parametrize("path", [BY_CODE+"02000000000015", PRODUCTS+"oat-original"])
def test_revalidation_headers(client, path):
    first = client.get(path)
    tag = first.headers["etag"]
    for condition in ("*", tag, '"other", '+tag.removeprefix("W/")):
        cached = client.get(path, headers={"If-None-Match": condition})
        assert cached.status_code == 304 and cached.content == b""
        assert cached.headers["etag"] == tag
        assert cached.headers["x-verify-until"] == first.json()["verify_until"]
        assert cached.headers["cache-control"] == "no-cache"
    assert client.get(path, headers={"If-None-Match": '"other"'}).status_code == 200


def test_same_revision_status_change_and_withdrawal(connect):
    paths = (BY_CODE+"02000000000015", PRODUCTS+"oat-original")
    with closing(connect("ng_test")) as conn, conn.cursor() as cur, transactional_api(conn) as api:
        cur.execute("SELECT label_id FROM catalog.current_label WHERE product_id='oat-original'")
        label, = cur.fetchone()
        old = api.get(paths[0])
        assert old.json()["status"] == "found"
        publish(cur, label, "needs_verification")
        for path in paths:
            updated = api.get(path, headers={"If-None-Match": old.headers["etag"]})
            assert updated.status_code == 200 and updated.headers["etag"] != old.headers["etag"]
            body = updated.json()
            assert body["label_version"] == old.json()["label_version"]
            assert body["status"] == body["product"]["status"] == "needs_verification"
            assert body["product"]["nutrients"]["sodium_mg"] is None
        publish(cur, label, "withdrawn")
        for path in paths:
            miss = api.get(path, headers={"If-None-Match": updated.headers["etag"]})
            assert miss.status_code == 200 and miss.json()["status"] == "not_found"
            assert not miss.json()["fields"] and not miss.json()["evidence"]
            assert "etag" not in miss.headers
        hits = api.get(SEARCH, params={"q":"banh yen mach", "limit":50}).json()["candidates"]
        assert "oat-original" not in {h["id"] for h in hits}
