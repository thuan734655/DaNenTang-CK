"""AD-TC-01 access matrix and audit filtering."""
from datetime import timedelta

import pytest

from backend.admin import overview
from backend.tests.test_id01_auth import _build_test_env, _login_admin


@pytest.mark.parametrize("role,groups", [
    ("catalog_editor", {"catalog"}), ("catalog_reviewer", {"catalog"}),
    ("dataset_editor", {"dataset"}), ("knowledge_reviewer", {"dataset", "rag"}),
    ("clinical_reviewer", {"dataset", "rag"}), ("release_publisher", {"release"}),
    ("account_operator", set()), ("auditor", {"recent"}),
    ("system_admin", {"catalog", "dataset", "rag", "release", "recent"}),
])
def test_dashboard_permissions(monkeypatch, role, groups):
    client, audit, _, _ = _build_test_env()
    monkeypatch.setattr(overview, "metrics", lambda dsn, scopes: {
        k: {"count": 1} for k in scopes - {"recent"}})
    csrf, _ = _login_admin(client, subject="staff-1", username="staff", roles=[role])
    assert client.get("/v1/admin/me").headers["X-CSRF-Token"] == csrf
    response = client.get("/v1/admin/dashboard?roles=system_admin")
    assert response.status_code == 200
    assert set(response.json()) == groups
    assert response.headers["cache-control"] == "no-store"
    history = client.get("/v1/admin/audit")
    if "recent" in groups:
        assert history.status_code == 200
    else:
        assert history.status_code == 403 and "items" not in history.json()
        assert audit.list_events()[0].outcome == "denied"


def test_audit_pagination_filters():
    client, audit, _, _ = _build_test_env()
    assert client.get("/v1/admin/dashboard").status_code == 401
    assert client.get("/v1/admin/audit").status_code == 401
    _login_admin(client, subject="actor-one", username="reader", roles=["auditor"])
    event = audit.list_events()[0]
    filters = dict(actor="ONE", action="admin_login", resource="user/actor", outcome="succeeded",
                   start=(event.occurred_at-timedelta(seconds=1)).isoformat(),
                   end=(event.occurred_at+timedelta(seconds=1)).isoformat())
    body = client.get("/v1/admin/audit", params=filters).json()
    assert len(body["items"]) == 1 and not body["has_more"]
    assert body["items"][0]["request_id"] == event.request_id
    assert not {"csrf_token","session_id","username","email"} & body["items"][0].keys()
    for key in ("actor", "resource", "action", "outcome", "end"):
        wrong = {"end": filters["start"], "outcome": "failed"}.get(key, "absent")
        args = {**filters, key: wrong}
        if key == "end":
            args.pop("start")
        assert client.get("/v1/admin/audit", params=args).json()["items"] == []
    first = client.get("/v1/admin/audit?limit=1").json()
    second = client.get("/v1/admin/audit?limit=1&page=2").json()
    assert first["has_more"] and first["items"] != second["items"]
    assert client.get("/v1/admin/audit?limit=201").status_code == 422
