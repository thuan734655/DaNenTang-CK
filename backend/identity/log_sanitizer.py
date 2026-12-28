"""Log and traffic sanitization helpers for NFR-08 and ID-06 security acceptance."""

from collections.abc import Iterable, Mapping
import logging
import re
from typing import Any

REDACTED = "[REDACTED]"

SENSITIVE_HEADERS: frozenset[str] = frozenset(
    {
        "authorization",
        "cookie",
        "set-cookie",
        "x-csrf-token",
        "x-device-signature",
        "x-api-key",
        "proxy-authorization",
    }
)

SENSITIVE_KEYS: frozenset[str] = frozenset(
    {
        "password",
        "secret",
        "token",
        "access_token",
        "id_token",
        "refresh_token",
        "client_secret",
        "admin_client_secret",
        "keycloak_service_client_secret",
        "database_dsn",
        "api_key",
        "llm_api_key",
        "dev_hs256_secret",
        "private_key",
        "box_private",
        "sign_seed",
        "wrapped_key",
        "wrapped_key_b64",
        "ciphertext",
        "ciphertext_b64",
        "signature_b64",
        "transcript_signature_b64",
        "sealed_branch",
        "display_name",
        "allergen_ids",
        "condition_ids",
        "profile",
        "profiles",
        "image_uri",
        "image_bytes",
        "photo",
    }
)

_BEARER_RE = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+")
_API_KEY_RE = re.compile(r"\b(?:sk|ngk|rk)-[A-Za-z0-9_-]{8,}\b")


def redact_secret_text(text: str, extra_secrets: Iterable[str] = ()) -> str:
    """Redact bearer tokens, API key patterns, and known secret values from text."""
    sanitized = _BEARER_RE.sub(lambda m: f"{m.group(1)} {REDACTED}", text)
    sanitized = _API_KEY_RE.sub(REDACTED, sanitized)
    for secret in extra_secrets:
        if secret:
            sanitized = sanitized.replace(secret, REDACTED)
    return sanitized


def _redact_log_value(value: Any, secrets: tuple[str, ...]) -> Any:
    if isinstance(value, str):
        return redact_secret_text(value, secrets)
    if isinstance(value, Mapping):
        return redact_sensitive_mapping(value, extra_secrets=secrets)
    if isinstance(value, list):
        return [_redact_log_value(item, secrets) for item in value]
    if isinstance(value, tuple):
        return tuple(_redact_log_value(item, secrets) for item in value)
    return value


def redact_sensitive_mapping(
    data: Mapping[str, Any],
    *,
    extra_secrets: Iterable[str] = (),
) -> dict[str, Any]:
    """Redact sensitive fields and nested values without changing the caller's data."""
    secrets_tuple = tuple(extra_secrets)
    out: dict[str, Any] = {}
    for key, value in data.items():
        norm_key = str(key).strip().lower()
        if norm_key in SENSITIVE_KEYS or norm_key in SENSITIVE_HEADERS:
            out[str(key)] = REDACTED
        else:
            out[str(key)] = _redact_log_value(value, secrets_tuple)
    return out


def build_safe_request_log(
    *,
    request_id: str,
    method: str,
    path: str,
    status_code: int,
    latency_ms: float,
    app_version: str,
    reason_code: str | None = None,
) -> dict[str, Any]:
    """Build a NFR-08 compliant technical request log without headers, bodies, or PII."""
    entry: dict[str, Any] = {
        "request_id": request_id,
        "method": method.upper(),
        "path": path,
        "status_code": status_code,
        "latency_ms": round(latency_ms, 2),
        "version": app_version,
    }
    if reason_code:
        entry["reason_code"] = reason_code
    return entry


class SecretRedactingFilter(logging.Filter):
    """Logging filter that redacts credentials, tokens, and secrets from log records."""

    def __init__(self, secrets: Iterable[str] = ()) -> None:
        super().__init__()
        self._secrets = tuple(sorted((s for s in secrets if s), key=len, reverse=True))

    def filter(self, record: logging.LogRecord) -> bool:
        if not isinstance(record.msg, str):
            record.msg = _redact_log_value(record.msg, self._secrets)
        record.args = _redact_log_value(record.args, self._secrets)
        # A credential can straddle a format string and its argument ("Bearer %s").
        try:
            rendered = record.getMessage()
        except (TypeError, ValueError, KeyError):
            # A redacted field may no longer match its original numeric format.
            record.msg, record.args = REDACTED, ()
            return True
        sanitized = redact_secret_text(rendered, self._secrets)
        if sanitized != rendered:
            record.msg, record.args = sanitized, ()
        return True
