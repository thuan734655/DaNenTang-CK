"""Configuration for OIDC verification, admin sessions, and CSRF protection."""

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class IdentitySettings(BaseSettings):
    """Runtime settings for Keycloak OIDC, session cookies, and re-authentication."""

    model_config = SettingsConfigDict(env_prefix="NUTRIGUARD_", extra="ignore")

    oidc_issuer: str = "http://localhost:8080/realms/nutriguard-dev"
    admin_client_id: str = "nutriguard-admin"
    admin_client_secret: str = "nutriguard-admin-dev-secret-change-me"
    admin_redirect_uri: str = "http://localhost:8000/v1/admin/auth/callback"
    mobile_client_id: str = "nutriguard-mobile"
    keycloak_service_client_id: str = "nutriguard-admin-service"
    keycloak_service_client_secret: str | None = None
    keycloak_admin_timeout_seconds: float = 5.0
    jwks_url: str | None = None
    jwt_algorithms: list[str] = Field(default_factory=lambda: ["RS256"])
    dev_hs256_secret: str | None = None

    session_cookie_name: str = "ng_admin_session"
    session_ttl_seconds: int = 8 * 3600
    reauth_max_age_seconds: int = 15 * 60
    reauth_token_max_age_seconds: int = 180
    cookie_secure: bool = True
    cookie_samesite: str = "lax"
    csrf_header_name: str = "X-CSRF-Token"

    database_dsn: str | None = None
    dataset_object_root: str = ".local/dataset-objects"
