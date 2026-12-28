"""Tests for OpenFoodFacts live fallback catalog adapter (Phase 3)."""
from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx

from backend.knowledge import openfoodfacts_live
from backend.knowledge.router import public_router


def test_off_live_disabled_by_default(monkeypatch):
    monkeypatch.delenv("CATALOG_OFF_LIVE_FALLBACK", raising=False)
    called = False

    def fail_if_called(_request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json={"status": 1})

    res = openfoodfacts_live.lookup_openfoodfacts_live(
        "08934588012112",
        transport=httpx.MockTransport(fail_if_called),
    )
    assert res is None
    assert called is False


def test_off_live_maps_product_nutrients_allergens_and_marks_needs_verification():
    def mock_off(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": 1,
                "product": {
                    "code": "8934588012112",
                    "product_name_vi": "Sữa đậu nành ít đường",
                    "brands": "Vinasoy",
                    "quantity": "200 ml",
                    "ingredients_text_vi": "Nước, hạt đậu nành, đường mía.",
                    "allergens_tags": ["en:soybeans"],
                    "traces_tags": ["en:milk"],
                    "nutrition_data_per": "100ml",
                    "nutriments": {
                        "energy-kcal_100g": 45,
                        "sodium_100g": 0.04,
                        "salt_100g": 0.99,  # Must NEVER overwrite or fabricate sodium
                        "carbohydrates_100g": 5.2,
                        "sugars_100g": 4.0,
                        "proteins_100g": 3.1,
                    },
                },
            },
        )

    res = openfoodfacts_live.lookup_openfoodfacts_live(
        "08934588012112",
        transport=httpx.MockTransport(mock_off),
        force_enable=True,
    )
    assert res is not None
    assert res.status == "needs_verification"
    assert res.product is not None
    assert res.product.status == "needs_verification"
    assert res.product.provenance == "openfoodfacts-live"
    assert res.product.measure_basis.amount == "100"
    assert res.product.measure_basis.unit == "mL"
    assert res.product.nutrients["sodium_mg"] == "40"
    assert res.product.nutrients["carbohydrate_g"] == "5.2"
    assert res.product.nutrients["total_sugars_g"] == "4"
    assert res.product.nutrients["potassium_mg"] is None  # Never fabricated as 0
    assert [(a.id, a.type) for a in res.product.declared_allergens] == [
        ("soy", "contains"),
        ("milk", "may_contain"),
    ]


def test_off_live_handles_network_errors_and_missing_gracefully():
    def timeout_transport(_request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timeout")

    assert (
        openfoodfacts_live.lookup_openfoodfacts_live(
            "08934588012112",
            transport=httpx.MockTransport(timeout_transport),
            force_enable=True,
        )
        is None
    )

    def not_found_transport(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"status": 0})

    assert (
        openfoodfacts_live.lookup_openfoodfacts_live(
            "08934588012112",
            transport=httpx.MockTransport(not_found_transport),
            force_enable=True,
        )
        is None
    )


def test_knowledge_fallback_route_returns_openfoodfacts_result(monkeypatch):
    app = FastAPI()
    app.include_router(public_router)

    fake_off_lookup = openfoodfacts_live.lookup_openfoodfacts_live(
        "08934588012112",
        force_enable=True,
        transport=httpx.MockTransport(
            lambda _r: httpx.Response(
                200,
                json={
                    "status": 1,
                    "product": {
                        "code": "8934588012112",
                        "product_name": "Sản phẩm cộng đồng",
                        "nutriments": {"sodium_100g": 0.12},
                    },
                },
            )
        ),
    )
    monkeypatch.setattr(
        "backend.knowledge.router.lookup_openfoodfacts_live",
        lambda gtin14, market="VN": fake_off_lookup,
    )

    client = TestClient(app)
    resp = client.get("/v1/knowledge/catalog-fallback/by-code/08934588012112")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "needs_verification"
    assert body["product"]["name"] == "Sản phẩm cộng đồng"
    assert body["product"]["provenance"] == "openfoodfacts-live"


def test_off_live_conversions_sanity_bounds_additives_and_image_url(monkeypatch):
    def mock_rich_off(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": 1,
                "product": {
                    "code": "8934563138165",
                    "product_name_en": "Instant Noodle Shrimp",
                    "brands": "Acecook",
                    "serving_size": "1 gói (75 g)",
                    "serving_quantity": "75",
                    "serving_quantity_unit": "g",
                    "ingredients_text": "Wheat flour, palm oil, shrimp powder.",
                    "allergens_from_ingredients": "en:wheat, en:crustaceans",
                    "additives_tags": ["en:e451", "en:e621"],
                    "image_front_small_url": "https://images.openfoodfacts.org/images/products/893/456/313/8165/front_vi.38.200.jpg",
                    "nutriments": {
                        "energy-kj_100g": 1800,
                        "salt_100g": 5.0,  # sodium_100g absent -> convert 5.0 * 400 = 2000 mg
                        "carbohydrates_serving": 45,  # 45 * 100 / 75 = 60 g/100g
                        "sugars_100g": 5.0,
                        "proteins_100g": 10.0,
                        "fiber_100g": 2.4,  # 2400 mg
                        "potassium_100g": 298.7,  # bogus g-vs-mg entry (298700 mg > 5000) -> rejected
                        "phosphorus_100g": 0,  # unmeasured zero placeholder -> None
                    },
                },
            },
        )

    res = openfoodfacts_live.lookup_openfoodfacts_live(
        "08934563138165",
        transport=httpx.MockTransport(mock_rich_off),
        force_enable=True,
    )
    assert res is not None
    assert res.product is not None
    assert res.product.name == "Instant Noodle Shrimp"
    assert res.product.pack == "1 gói (75 g)"
    assert res.product.portion is not None and res.product.portion.amount == "75"
    assert res.product.nutrients["energy_kcal"] == "430.21"
    assert res.product.nutrients["sodium_mg"] == "2000"
    assert res.product.nutrients["carbohydrate_g"] == "60"
    assert res.product.nutrients["fiber_mg"] == "2400"
    assert res.product.nutrients["potassium_mg"] is None
    assert res.product.nutrients["phosphorus_mg"] is None
    assert "E451" in res.product.ingredients
    assert "E621" in res.product.ingredients
    assert any(a.id == "crustacean" and a.type == "contains" for a in res.product.declared_allergens)
    assert any(a.id == "wheat" and a.type == "contains" for a in res.product.declared_allergens)
    assert any(ev.field_scope == "image_url" and "front_vi.38.200.jpg" in (ev.url or "") for ev in res.evidence)

    app = FastAPI()
    app.include_router(public_router)
    monkeypatch.setattr("backend.knowledge.router.lookup_openfoodfacts_live", lambda g, m="VN": res)
    body = TestClient(app).get("/v1/knowledge/catalog-fallback/by-code/08934563138165").json()
    assert body["product"]["image_url"].endswith("front_vi.38.200.jpg")
