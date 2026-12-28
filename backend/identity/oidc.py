"""OIDC JWT verification, PKCE helpers, and account lock status checks."""

from datetime import datetime, timezone
import base64
import hashlib
import secrets
from typing import Any, Protocol
from urllib.parse import quote, urlparse

import httpx
import jwt
from jwt import PyJWKClient

from .config import IdentitySettings
from .models import ApiError, ApiErrorCode, AuthenticatedActor


class AccountStatusChecker(Protocol):
    """Checks whether an OIDC subject is currently active (not locked/disabled)."""

    def is_active(self, issuer: str, subject: str) -> bool: ...


class InMemoryAccountStatusChecker:
    """In-memory account status store for unit tests and local dev."""

    def __init__(self) -> None:
        self._disabled_keys: set[tuple[str, str]] = set()

    def set_disabled(self, issuer: str, subject: str, disabled: bool = True) -> None:
        key = (issuer, subject)
        if disabled:
            self._disabled_keys.add(key)
        else:
            self._disabled_keys.discard(key)

    def is_active(self, issuer: str, subject: str) -> bool:
        return (issuer, subject) not in self._disabled_keys


class KeycloakAccountStatusChecker:
    """Queries Keycloak Admin REST API to verify a user's enabled status in real time."""

    def __init__(self, settings: IdentitySettings) -> None:
        self._settings = settings
        parsed = urlparse(settings.oidc_issuer.rstrip("/"))
        realm = parsed.path.rsplit("/realms/", 1)[-1]
        base = f"{parsed.scheme}://{parsed.netloc}"
        self._token_url = f"{settings.oidc_issuer.rstrip('/')}/protocol/openid-connect/token"
        self._user_url_template = f"{base}/admin/realms/{realm}/users/{{subject}}"

    def is_active(self, issuer: str, subject: str) -> bool:
        if not self._settings.keycloak_service_client_secret:
            # Fail closed: never assume active if service credentials are missing.
            return False
        try:
            with httpx.Client(timeout=5.0) as client:
                token_resp = client.post(
                    self._token_url,
                    data={
                        "grant_type": "client_credentials",
                        "client_id": self._settings.keycloak_service_client_id,
                        "client_secret": self._settings.keycloak_service_client_secret,
                    },
                )
                if token_resp.status_code != 200:
                    return False
                access_token = token_resp.json().get("access_token")
                if not access_token:
                    return False

                encoded_subject = quote(subject, safe="")
                user_resp = client.get(
                    self._user_url_template.format(subject=encoded_subject),
                    headers={"Authorization": f"Bearer {access_token}"},
                )
                if user_resp.status_code != 200:
                    return False
                return bool(user_resp.json().get("enabled", False))
        except httpx.HTTPError:
            # Fail closed per WEB-ADMIN.md: block admin/sync actions if IdP cannot verify status.
            return False


def generate_pkce_pair() -> tuple[str, str]:
    """Generate (code_verifier, S256 code_challenge) per RFC 7636."""
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def token_sha256(token: str) -> str:
    """Return hex SHA-256 digest of a raw JWT for anti-replay tracking."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _parse_epoch_claim(value: Any) -> datetime | None:
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, tz=timezone.utc)
    return None


def _extract_roles(claims: dict[str, Any]) -> list[str]:
    realm_access = claims.get("realm_access")
    if isinstance(realm_access, dict) and isinstance(realm_access.get("roles"), list):
        return [str(r) for r in realm_access["roles"]]
    roles = claims.get("roles")
    if isinstance(roles, list):
        return [str(r) for r in roles]
    return []


class OidcTokenVerifier:
    """Validates OIDC JWTs against issuer, audience, expiry, and account status."""

    def __init__(
        self,
        settings: IdentitySettings,
        account_status: AccountStatusChecker | None = None,
    ) -> None:
        self._settings = settings
        self._account_status = account_status or InMemoryAccountStatusChecker()
        jwks_uri = settings.jwks_url or f"{settings.oidc_issuer.rstrip('/')}/protocol/openid-connect/certs"
        self._jwk_client = PyJWKClient(jwks_uri)

    def verify_token(self, token: str, *, expected_audience: str) -> AuthenticatedActor:
        """Decode and validate an OIDC JWT for the given expected audience."""
        try:
            if self._settings.dev_hs256_secret:
                claims = jwt.decode(
                    token,
                    self._settings.dev_hs256_secret,
                    algorithms=["HS256"],
                    issuer=self._settings.oidc_issuer,
                    audience=expected_audience,
                    options={"require": ["exp", "iss", "sub"]},
                )
            else:
                signing_key = self._jwk_client.get_signing_key_from_jwt(token)
                claims = jwt.decode(
                    token,
                    signing_key.key,
                    algorithms=self._settings.jwt_algorithms,
                    issuer=self._settings.oidc_issuer,
                    audience=expected_audience,
                    options={"require": ["exp", "iss", "sub"]},
                )
        except jwt.PyJWTError as exc:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.",
                reason_code="invalid_token",
            ) from exc

        issuer = str(claims["iss"])
        subject = str(claims["sub"])
        if not self._account_status.is_active(issuer, subject):
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Tài khoản đã bị khóa hoặc vô hiệu hóa.",
                reason_code="account_disabled",
            )

        username = str(claims.get("preferred_username") or claims.get("username") or subject)
        actor_id = str(claims.get("actor_id") or subject)
        return AuthenticatedActor(
            actor_id=actor_id,
            username=username,
            issuer=issuer,
            subject=subject,
            roles=_extract_roles(claims),
            audience=expected_audience,
            auth_time=_parse_epoch_claim(claims.get("auth_time")),
            issued_at=_parse_epoch_claim(claims.get("iat")),
        )
