"""NFR-08 regression tests for the application logger and request middleware."""

from collections import UserDict
import logging
import uuid

from fastapi.testclient import TestClient
import pytest

from backend.app import create_app
from backend.identity.config import IdentitySettings
from backend.identity.log_sanitizer import REDACTED


@pytest.fixture
def api_logger(monkeypatch: pytest.MonkeyPatch) -> logging.Logger:
    # create_app installs a configuration-specific filter on the shared logger.
    logger = logging.getLogger("nutriguard.api")
    monkeypatch.setattr(logger, "filters", logger.filters.copy())
    return logger


def test_api_logger_redacts_positional_and_named_arguments(
    api_logger: logging.Logger, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    dsn = "postgresql://app:p%40ss@localhost/catalog"
    monkeypatch.setenv("LLM_API_KEY", "fixture-llm-key")
    create_app(IdentitySettings(database_dsn=dsn, admin_client_secret="fixture-admin-secret"))
    data = {
        "status": 200,
        "Authorization": "Bearer fixture-header",
        "details": [{"display_name": "private-name", "note": "Bearer fixture-token"}],
        "sync": {"wrapped_key_b64": "fixture-wrap", "ciphertext_b64": "fixture-cipher"},
        "connection": dsn,
        "context": "credentials=p@ss",
    }

    with caplog.at_level(logging.INFO, logger=api_logger.name):
        api_logger.info("req=%s data=%s key=%s", "req-1", data, "fixture-admin-secret")
        api_logger.info("status=%(status)d note=%(details)s", UserDict(data))
        api_logger.info("Bearer %s key=fixture-llm-key db=%s", "fixture-split-token", dsn)
        api_logger.info("token=%(token)d", {"token": 123456})

    messages = [record.getMessage() for record in caplog.records if record.name == api_logger.name]
    assert len(messages) == 4
    assert "req=req-1" in messages[0] and "'status': 200" in messages[0]
    assert "status=200" in messages[1]
    assert messages[2] == f"Bearer {REDACTED} key={REDACTED} db={REDACTED}"
    assert messages[3] == REDACTED
    for private in (
        "fixture-header", "fixture-token", "private-name", "fixture-admin-secret",
        "fixture-wrap", "fixture-cipher", "fixture-llm-key", "postgresql://", "p%40ss", "p@ss",
    ):
        assert private not in caplog.text
    assert data["details"][0]["display_name"] == "private-name"
    assert data["connection"] == dsn


def test_unhandled_exception_logs_one_technical_500(
    api_logger: logging.Logger, caplog: pytest.LogCaptureFixture
) -> None:
    app = create_app()

    @app.get("/test-error")
    def fail() -> None:
        raise RuntimeError("private-error-detail")

    request_id = str(uuid.uuid4())
    with TestClient(app) as client, caplog.at_level(logging.INFO, logger=api_logger.name):
        with pytest.raises(RuntimeError, match="private-error-detail"):
            client.get("/test-error?value=private-query", headers={"X-Request-Id": request_id})

    records = [record for record in caplog.records if record.name == api_logger.name]
    assert len(records) == 1
    message = records[0].getMessage()
    assert request_id in message and "'path': '/test-error'" in message
    assert "'status_code': 500" in message and "latency_ms" in message
    assert records[0].exc_info is None
    assert "private-error-detail" not in message and "private-query" not in message
