"""Tests for anonymized RAG profile-assist endpoint (Option 1B / NFR-08)."""
import json

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.identity.config import IdentitySettings
from backend.knowledge.profile_assist import ProfileAssistRequest, run_profile_assist
from backend.knowledge.rag import RagSettings
from backend.knowledge.router import public_router


def test_profile_assist_rejects_pii_fields():
    app = FastAPI()
    app.state.identity_settings = IdentitySettings(database_dsn=None)
    app.include_router(public_router)
    client = TestClient(app)

    resp = client.post(
        "/v1/knowledge/profile-assist",
        json={"description": "Bố 62 tuổi bị gout", "profile_id": "abc", "display_name": "Ông Hùng"},
    )
    assert resp.status_code == 422


def test_profile_assist_falls_back_gracefully_when_llm_offline():
    app = FastAPI()
    app.state.identity_settings = IdentitySettings(database_dsn=None)
    app.include_router(public_router)
    client = TestClient(app)

    resp = client.post(
        "/v1/knowledge/profile-assist",
        json={"description": "Bố 62 tuổi, cao 1m68, nặng 72 kg, bị gout và tăng huyết áp, dị ứng tôm"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["mode"] in {"local_rules_fallback", "ai_rag"}
    assert "gout" in data["suggested_conditions"]
    assert "hypertension" in data["suggested_conditions"]
    assert "crustacean" in data["suggested_allergens"]
    assert data["suggested_context"]["age_years"] == 62
    assert data["suggested_context"]["height_cm"] == "168"
    assert data["suggested_context"]["weight_kg"] == "72"
    assert data["suggested_context"]["sex"] == "male"


def test_profile_assist_ai_rag_validates_schema_and_falls_back_on_bad_citation():
    seen_payloads: list[str] = []

    def ok_transport(request: httpx.Request) -> httpx.Response:
        seen_payloads.append(request.content.decode("utf-8"))
        body = json.loads(request.content)
        user_obj = json.loads(body["messages"][1]["content"])
        first_src = user_obj["sources"][0]["source_id"]
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps({
                                "condition_ids": ["gout"],
                                "allergen_ids": ["crustacean"],
                                "advice_summary_vi": "Nên hạn chế rượu bia, nội tạng giàu purin và siro bắp giàu fructose.",
                                "source_ids": [first_src],
                            })
                        }
                    }
                ]
            },
        )

    req = ProfileAssistRequest(description="Tên là Nguyễn Văn A, sđt 0912345678, bị gout dị ứng tôm")
    res_ok = run_profile_assist(
        req,
        dsn=None,
        settings=RagSettings(base_url="https://llm.test/v1", model="test-model"),
        transport=httpx.MockTransport(ok_transport),
    )
    assert res_ok.mode == "ai_rag"
    assert "Nguyễn Văn A" not in seen_payloads[0]
    assert "0912345678" not in seen_payloads[0]
    assert len(res_ok.citations) == 1

    def bad_citation_transport(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps({
                                "condition_ids": ["gout"],
                                "allergen_ids": [],
                                "advice_summary_vi": "Uống thật nhiều nước.",
                                "source_ids": ["invented.hallucinated.source"],
                            })
                        }
                    }
                ]
            },
        )

    res_fallback = run_profile_assist(
        req,
        dsn=None,
        settings=RagSettings(base_url="https://llm.test/v1", model="test-model"),
        transport=httpx.MockTransport(bad_citation_transport),
    )
    assert res_fallback.mode == "local_rules_fallback"
    assert "gout" in res_fallback.suggested_conditions
