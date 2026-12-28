"""Keycloak Admin REST API client and in-memory counterpart for ID-05."""

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import hashlib
import json
from typing import Any, Literal, Protocol
from urllib.parse import quote, urlparse
import uuid

import httpx
from pydantic import BaseModel, Field

from .config import IdentitySettings
from .models import ADMIN_ROLES
from .oidc import InMemoryAccountStatusChecker

MANAGED_REALM_ROLES: frozenset[str] = ADMIN_ROLES | {"family_user"}

SERVICE_ACCOUNT_PREFIX = "service-account-"


def _is_service_account(raw: dict[str, Any]) -> bool:
    """Detect Keycloak service accounts (backend client identities, not human users)."""
    if raw.get("serviceAccountClientId"):
        return True
    return str(raw.get("username") or "").startswith(SERVICE_ACCOUNT_PREFIX)


class KeycloakAdminError(Exception):
    """Base exception for Keycloak Admin REST operations."""

    def __init__(self, message: str, *, reason_code: str = "keycloak_error") -> None:
        super().__init__(message)
        self.message = message
        self.reason_code = reason_code


class KeycloakTimeoutError(KeycloakAdminError):
    """Raised when Keycloak Admin REST times out (safe for request-ID reconciliation)."""

    def __init__(self, message: str = "Keycloak Admin REST phản hồi quá thời gian.") -> None:
        super().__init__(message, reason_code="keycloak_timeout")


class KeycloakUnavailableError(KeycloakAdminError):
    """Raised when Keycloak Admin REST is unreachable or returns an unexpected error."""

    def __init__(
        self,
        message: str = "Không thể kết nối dịch vụ định danh Keycloak.",
        *,
        reason_code: str = "keycloak_unavailable",
    ) -> None:
        super().__init__(message, reason_code=reason_code)


class KeycloakNotFoundError(KeycloakAdminError):
    """Raised when a user or role is not found in Keycloak."""

    def __init__(self, message: str = "Không tìm thấy tài khoản trên Keycloak.") -> None:
        super().__init__(message, reason_code="user_not_found")


class KeycloakConflictError(KeycloakAdminError):
    """Raised when Keycloak rejects a duplicate username or email."""

    def __init__(self, message: str = "Tên đăng nhập hoặc email đã tồn tại trên Keycloak.") -> None:
        super().__init__(message, reason_code="user_already_exists")


class KeycloakValidationError(KeycloakAdminError):
    """Raised when Keycloak rejects user data or action payload."""

    def __init__(
        self,
        message: str = "Dữ liệu tài khoản không hợp lệ trên Keycloak.",
        *,
        reason_code: str = "keycloak_validation_error",
    ) -> None:
        super().__init__(message, reason_code=reason_code)


class KeycloakUserRecord(BaseModel):
    """Normalized non-secret Keycloak user projection."""

    user_id: str
    username: str
    email: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    enabled: bool = True
    email_verified: bool = False
    roles: list[str] = Field(default_factory=list)
    required_actions: list[str] = Field(default_factory=list)
    created_at: datetime | None = None

    @property
    def account_type(self) -> Literal["staff", "family"]:
        if any(r in ADMIN_ROLES for r in self.roles):
            return "staff"
        # Accounts without any managed realm role (e.g. a staff account whose roles were
        # just cleared, or service accounts) must not fall back into the family scope,
        # otherwise account_operator could reach them. Only explicit family accounts do.
        return "family" if "family_user" in self.roles else "staff"

    @property
    def state_version(self) -> str:
        """Deterministic optimistic-concurrency digest over mutable user attributes."""
        payload = {
            "username": self.username,
            "email": self.email or "",
            "first_name": self.first_name or "",
            "last_name": self.last_name or "",
            "enabled": bool(self.enabled),
            "email_verified": bool(self.email_verified),
            "roles": sorted(r for r in self.roles if r in MANAGED_REALM_ROLES),
        }
        canonical = json.dumps(payload, separators=(",", ":"), sort_keys=True)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


class KeycloakAdminClient(Protocol):
    """Least-privilege Keycloak Admin REST abstraction."""

    def list_users(
        self,
        *,
        q: str | None = None,
        enabled: bool | None = None,
        role: str | None = None,
        account_type: Literal["all", "staff", "family"] = "all",
        first: int = 0,
        max_results: int = 50,
    ) -> list[KeycloakUserRecord]: ...

    def get_user(self, user_id: str) -> KeycloakUserRecord | None: ...

    def find_user_by_username(self, username: str) -> KeycloakUserRecord | None: ...

    def create_user(
        self,
        *,
        username: str,
        email: str | None = None,
        first_name: str | None = None,
        last_name: str | None = None,
        enabled: bool = True,
        roles: list[str] | None = None,
        required_actions: list[str] | None = None,
        temporary_password: str | None = None,
    ) -> KeycloakUserRecord: ...

    def update_user(
        self,
        user_id: str,
        *,
        email: str | None = None,
        first_name: str | None = None,
        last_name: str | None = None,
        email_verified: bool | None = None,
    ) -> KeycloakUserRecord: ...

    def set_user_enabled(self, user_id: str, *, enabled: bool) -> KeycloakUserRecord: ...

    def send_reset_password(
        self,
        user_id: str,
        *,
        actions: list[str] | None = None,
    ) -> None: ...

    def logout_user_sessions(self, user_id: str) -> None: ...

    def list_user_sessions(self, user_id: str) -> list[dict[str, object]]: ...

    def set_user_realm_roles(self, user_id: str, *, roles: list[str]) -> KeycloakUserRecord: ...

    def count_enabled_users_with_role(
        self,
        role_name: str,
        *,
        exclude_user_id: str | None = None,
    ) -> int: ...


@dataclass
class _InMemoryUser:
    user_id: str
    username: str
    email: str | None
    first_name: str | None
    last_name: str | None
    enabled: bool
    email_verified: bool
    roles: list[str]
    required_actions: list[str]
    created_at: datetime
    sessions: list[dict[str, object]] = field(default_factory=list)

    def to_record(self) -> KeycloakUserRecord:
        return KeycloakUserRecord(
            user_id=self.user_id,
            username=self.username,
            email=self.email,
            first_name=self.first_name,
            last_name=self.last_name,
            enabled=self.enabled,
            email_verified=self.email_verified,
            roles=list(self.roles),
            required_actions=list(self.required_actions),
            created_at=self.created_at,
        )


def _default_dev_users() -> list[_InMemoryUser]:
    base_ts = datetime(2026, 12, 12, 8, 0, 0, tzinfo=timezone.utc)
    return [
        _InMemoryUser(
            user_id="10000000-0000-4000-8000-000000000001",
            username="family-dev-001",
            email="family-dev-001@nutriguard.local",
            first_name="Gia",
            last_name="Dinh",
            enabled=True,
            email_verified=True,
            roles=["family_user"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="20000000-0000-4000-8000-000000000001",
            username="admin-dev",
            email="admin-dev@nutriguard.local",
            first_name="System",
            last_name="Admin",
            enabled=True,
            email_verified=True,
            roles=["system_admin"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="20000000-0000-4000-8000-000000000002",
            username="catalog-editor-001",
            email="catalog-editor@nutriguard.local",
            first_name="Catalog",
            last_name="Editor",
            enabled=True,
            email_verified=True,
            roles=["catalog_editor"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="20000000-0000-4000-8000-000000000003",
            username="catalog-reviewer-001",
            email="catalog-reviewer@nutriguard.local",
            first_name="Catalog",
            last_name="Reviewer",
            enabled=True,
            email_verified=True,
            roles=["catalog_reviewer"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="20000000-0000-4000-8000-000000000004",
            username="account-operator-001",
            email="account-operator@nutriguard.local",
            first_name="Account",
            last_name="Operator",
            enabled=True,
            email_verified=True,
            roles=["account_operator"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="20000000-0000-4000-8000-000000000005",
            username="clinical-reviewer-001",
            email="clinical-reviewer@nutriguard.local",
            first_name="Clinical",
            last_name="Reviewer",
            enabled=True,
            email_verified=True,
            roles=["clinical_reviewer", "knowledge_reviewer"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="20000000-0000-4000-8000-000000000006",
            username="auditor-001",
            email="auditor@nutriguard.local",
            first_name="System",
            last_name="Auditor",
            enabled=True,
            email_verified=True,
            roles=["auditor"],
            required_actions=[],
            created_at=base_ts,
        ),
        # Compatibility fixtures referenced by ID-01 auth tests.
        _InMemoryUser(
            user_id="staff-editor-001",
            username="staff-editor-001",
            email="staff-editor-001@nutriguard.local",
            first_name="Staff",
            last_name="Editor",
            enabled=True,
            email_verified=True,
            roles=["catalog_editor"],
            required_actions=[],
            created_at=base_ts,
        ),
        _InMemoryUser(
            user_id="staff-op-001",
            username="staff-op-001",
            email="staff-op-001@nutriguard.local",
            first_name="Staff",
            last_name="Operator",
            enabled=True,
            email_verified=True,
            roles=["account_operator"],
            required_actions=[],
            created_at=base_ts,
        ),
    ]


class InMemoryKeycloakAdminClient:
    """In-memory Keycloak Admin REST implementation for unit/integration testing."""

    def __init__(
        self,
        *,
        issuer: str = "http://localhost:8080/realms/nutriguard-dev",
        account_status: InMemoryAccountStatusChecker | None = None,
        seed_defaults: bool = True,
    ) -> None:
        self._issuer = issuer
        self._account_status = account_status
        self._users: dict[str, _InMemoryUser] = {}
        self.reset_password_requests: list[dict[str, object]] = []
        if seed_defaults:
            for user in _default_dev_users():
                self._users[user.user_id] = user
                if self._account_status is not None and not user.enabled:
                    self._account_status.set_disabled(self._issuer, user.user_id, True)

    def add_fixture_session(self, user_id: str, session_id: str | None = None) -> None:
        user = self._users.get(user_id)
        if user is not None:
            user.sessions.append(
                {
                    "id": session_id or str(uuid.uuid4()),
                    "username": user.username,
                    "started": int(datetime.now(timezone.utc).timestamp() * 1000),
                }
            )

    def list_users(
        self,
        *,
        q: str | None = None,
        enabled: bool | None = None,
        role: str | None = None,
        account_type: Literal["all", "staff", "family"] = "all",
        first: int = 0,
        max_results: int = 50,
    ) -> list[KeycloakUserRecord]:
        needle = (q or "").strip().lower()
        results: list[KeycloakUserRecord] = []
        ordered = sorted(self._users.values(), key=lambda u: (u.username.lower(), u.user_id))
        for user in ordered:
            rec = user.to_record()
            if account_type != "all" and rec.account_type != account_type:
                continue
            if enabled is not None and rec.enabled is not enabled:
                continue
            if role and role not in rec.roles:
                continue
            if needle:
                haystack = " ".join(
                    filter(
                        None,
                        [
                            rec.user_id,
                            rec.username,
                            rec.email,
                            rec.first_name,
                            rec.last_name,
                        ],
                    )
                ).lower()
                if needle not in haystack:
                    continue
            results.append(rec)
        return results[first : first + max_results]

    def get_user(self, user_id: str) -> KeycloakUserRecord | None:
        user = self._users.get(user_id)
        if user is None or user.username.lower().startswith(SERVICE_ACCOUNT_PREFIX):
            return None
        return user.to_record()

    def find_user_by_username(self, username: str) -> KeycloakUserRecord | None:
        target = username.strip().lower()
        if target.startswith(SERVICE_ACCOUNT_PREFIX):
            return None
        for user in self._users.values():
            if user.username.lower() == target:
                return user.to_record()
        return None

    def create_user(
        self,
        *,
        username: str,
        email: str | None = None,
        first_name: str | None = None,
        last_name: str | None = None,
        enabled: bool = True,
        roles: list[str] | None = None,
        required_actions: list[str] | None = None,
        temporary_password: str | None = None,
    ) -> KeycloakUserRecord:
        del temporary_password  # Never persisted in non-secret store or echoed back.
        norm_username = username.strip()
        norm_email = email.strip().lower() if email else None
        for existing in self._users.values():
            if existing.username.lower() == norm_username.lower():
                raise KeycloakConflictError("Tên đăng nhập đã tồn tại.")
            if norm_email and existing.email and existing.email.lower() == norm_email:
                raise KeycloakConflictError("Email đã được sử dụng bởi tài khoản khác.")

        new_id = str(uuid.uuid4())
        assigned_roles = sorted(set(roles or ["family_user"]))
        user = _InMemoryUser(
            user_id=new_id,
            username=norm_username,
            email=norm_email,
            first_name=first_name.strip() if first_name else None,
            last_name=last_name.strip() if last_name else None,
            enabled=enabled,
            email_verified=False,
            roles=assigned_roles,
            required_actions=list(required_actions or []),
            created_at=datetime.now(timezone.utc),
        )
        self._users[new_id] = user
        if self._account_status is not None:
            self._account_status.set_disabled(self._issuer, new_id, not enabled)
        return user.to_record()

    def update_user(
        self,
        user_id: str,
        *,
        email: str | None = None,
        first_name: str | None = None,
        last_name: str | None = None,
        email_verified: bool | None = None,
    ) -> KeycloakUserRecord:
        user = self._users.get(user_id)
        if user is None:
            raise KeycloakNotFoundError()
        if email is not None:
            norm_email = email.strip().lower() or None
            if norm_email:
                for other in self._users.values():
                    if other.user_id != user_id and other.email and other.email.lower() == norm_email:
                        raise KeycloakConflictError("Email đã được sử dụng bởi tài khoản khác.")
            user.email = norm_email
        if first_name is not None:
            user.first_name = first_name.strip() or None
        if last_name is not None:
            user.last_name = last_name.strip() or None
        if email_verified is not None:
            user.email_verified = email_verified
        return user.to_record()

    def set_user_enabled(self, user_id: str, *, enabled: bool) -> KeycloakUserRecord:
        user = self._users.get(user_id)
        if user is None:
            raise KeycloakNotFoundError()
        user.enabled = enabled
        if not enabled:
            user.sessions.clear()
        if self._account_status is not None:
            self._account_status.set_disabled(self._issuer, user_id, not enabled)
        return user.to_record()

    def send_reset_password(
        self,
        user_id: str,
        *,
        actions: list[str] | None = None,
    ) -> None:
        user = self._users.get(user_id)
        if user is None:
            raise KeycloakNotFoundError()
        effective = list(actions or ["UPDATE_PASSWORD"])
        for action in effective:
            if action not in user.required_actions:
                user.required_actions.append(action)
        self.reset_password_requests.append(
            {
                "user_id": user_id,
                "actions": effective,
                "requested_at": datetime.now(timezone.utc),
            }
        )

    def logout_user_sessions(self, user_id: str) -> None:
        user = self._users.get(user_id)
        if user is None:
            raise KeycloakNotFoundError()
        user.sessions.clear()

    def list_user_sessions(self, user_id: str) -> list[dict[str, object]]:
        user = self._users.get(user_id)
        if user is None:
            raise KeycloakNotFoundError()
        return list(user.sessions)

    def set_user_realm_roles(self, user_id: str, *, roles: list[str]) -> KeycloakUserRecord:
        user = self._users.get(user_id)
        if user is None:
            raise KeycloakNotFoundError()
        preserved = [r for r in user.roles if r not in MANAGED_REALM_ROLES]
        user.roles = sorted(set(preserved) | (set(roles) & MANAGED_REALM_ROLES))
        return user.to_record()

    def count_enabled_users_with_role(
        self,
        role_name: str,
        *,
        exclude_user_id: str | None = None,
    ) -> int:
        return sum(
            1
            for u in self._users.values()
            if u.enabled
            and u.user_id != exclude_user_id
            and role_name in u.roles
            and not u.username.lower().startswith(SERVICE_ACCOUNT_PREFIX)
        )


class KeycloakAdminRestClient:
    """Production Keycloak Admin REST client using dedicated service account credentials."""

    def __init__(self, settings: IdentitySettings) -> None:
        self._settings = settings
        parsed = urlparse(settings.oidc_issuer.rstrip("/"))
        realm = parsed.path.rsplit("/realms/", 1)[-1]
        base = f"{parsed.scheme}://{parsed.netloc}"
        self._token_url = f"{settings.oidc_issuer.rstrip('/')}/protocol/openid-connect/token"
        self._admin_base = f"{base}/admin/realms/{realm}"
        self._timeout = settings.keycloak_admin_timeout_seconds
        self._cached_token: str | None = None
        self._token_expires_at: datetime = datetime.min.replace(tzinfo=timezone.utc)

    def _get_service_token(self, *, force_refresh: bool = False) -> str:
        if not self._settings.keycloak_service_client_secret:
            raise KeycloakUnavailableError(
                "Thiếu thông tin service account Keycloak.",
                reason_code="missing_service_credentials",
            )
        now = datetime.now(timezone.utc)
        if not force_refresh and self._cached_token and now < self._token_expires_at:
            return self._cached_token
        try:
            with httpx.Client(timeout=self._timeout) as client:
                resp = client.post(
                    self._token_url,
                    data={
                        "grant_type": "client_credentials",
                        "client_id": self._settings.keycloak_service_client_id,
                        "client_secret": self._settings.keycloak_service_client_secret,
                    },
                )
        except httpx.TimeoutException as exc:
            raise KeycloakTimeoutError() from exc
        except httpx.HTTPError as exc:
            raise KeycloakUnavailableError() from exc

        if resp.status_code != 200:
            raise KeycloakUnavailableError(
                "Không thể lấy access token từ Keycloak service account.",
                reason_code="service_token_failed",
            )
        data = resp.json()
        token = data.get("access_token")
        if not token:
            raise KeycloakUnavailableError(
                "Keycloak không trả access token cho service account.",
                reason_code="missing_service_token",
            )
        expires_in = int(data.get("expires_in") or 60)
        self._cached_token = str(token)
        self._token_expires_at = now + timedelta(seconds=max(expires_in - 15, 5))
        return self._cached_token

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: Any = None,
    ) -> httpx.Response:
        token = self._get_service_token()
        url = f"{self._admin_base}{path}"
        for attempt in range(2):
            try:
                with httpx.Client(timeout=self._timeout) as client:
                    resp = client.request(
                        method,
                        url,
                        params=params,
                        json=json_body,
                        headers={"Authorization": f"Bearer {token}"},
                    )
            except httpx.TimeoutException as exc:
                raise KeycloakTimeoutError() from exc
            except httpx.HTTPError as exc:
                raise KeycloakUnavailableError() from exc

            if resp.status_code == 401 and attempt == 0:
                token = self._get_service_token(force_refresh=True)
                continue
            return resp
        raise KeycloakUnavailableError()

    def _raise_for_status(self, resp: httpx.Response) -> None:
        if resp.status_code < 400:
            return
        if resp.status_code == 404:
            raise KeycloakNotFoundError()
        if resp.status_code == 409:
            raise KeycloakConflictError()
        if resp.status_code == 400:
            raise KeycloakValidationError()
        if resp.status_code in (401, 403):
            raise KeycloakUnavailableError(
                "Service account Keycloak không đủ quyền thực hiện thao tác.",
                reason_code="keycloak_permission_denied",
            )
        if resp.status_code == 504:
            raise KeycloakTimeoutError()
        raise KeycloakUnavailableError(
            f"Keycloak Admin REST trả lỗi HTTP {resp.status_code}.",
            reason_code="keycloak_http_error",
        )

    def _fetch_user_realm_roles(self, user_id: str) -> list[str]:
        encoded_id = quote(user_id, safe="")
        resp = self._request("GET", f"/users/{encoded_id}/role-mappings/realm")
        self._raise_for_status(resp)
        return sorted(
            str(role["name"])
            for role in resp.json()
            if isinstance(role, dict) and role.get("name") in MANAGED_REALM_ROLES
        )

    def _to_user_record(self, raw: dict[str, Any], *, roles: list[str] | None = None) -> KeycloakUserRecord:
        uid = str(raw["id"])
        created_ms = raw.get("createdTimestamp")
        created_at = (
            datetime.fromtimestamp(int(created_ms) / 1000.0, tz=timezone.utc)
            if isinstance(created_ms, (int, float))
            else None
        )
        resolved_roles = roles if roles is not None else self._fetch_user_realm_roles(uid)
        req_actions = [str(a) for a in (raw.get("requiredActions") or [])]
        return KeycloakUserRecord(
            user_id=uid,
            username=str(raw.get("username") or uid),
            email=raw.get("email"),
            first_name=raw.get("firstName"),
            last_name=raw.get("lastName"),
            enabled=bool(raw.get("enabled", False)),
            email_verified=bool(raw.get("emailVerified", False)),
            roles=resolved_roles,
            required_actions=req_actions,
            created_at=created_at,
        )

    def list_users(
        self,
        *,
        q: str | None = None,
        enabled: bool | None = None,
        role: str | None = None,
        account_type: Literal["all", "staff", "family"] = "all",
        first: int = 0,
        max_results: int = 50,
    ) -> list[KeycloakUserRecord]:
        needle = (q or "").strip().lower()
        if needle:
            try:
                uuid.UUID(needle)
                exact_by_id = self.get_user(needle)
            except ValueError:
                exact_by_id = None
            if exact_by_id is not None:
                if account_type != "all" and exact_by_id.account_type != account_type:
                    return []
                if enabled is not None and exact_by_id.enabled is not enabled:
                    return []
                if role and role not in exact_by_id.roles:
                    return []
                return [exact_by_id] if first == 0 and max_results > 0 else []

        matched: list[KeycloakUserRecord] = []
        kc_first = 0
        batch_size = max(50, max_results)
        while len(matched) < first + max_results:
            if role:
                encoded_role = quote(role, safe="")
                resp = self._request(
                    "GET",
                    f"/roles/{encoded_role}/users",
                    params={"first": kc_first, "max": batch_size},
                )
                if resp.status_code == 404:
                    return []
                self._raise_for_status(resp)
                raw_users = resp.json()
            else:
                params: dict[str, Any] = {"first": kc_first, "max": batch_size}
                if q:
                    params["search"] = q.strip()
                if enabled is not None:
                    params["enabled"] = str(enabled).lower()
                resp = self._request("GET", "/users", params=params)
                self._raise_for_status(resp)
                raw_users = resp.json()

            if not raw_users:
                break

            for raw in raw_users:
                if not isinstance(raw, dict) or not raw.get("id"):
                    continue
                if _is_service_account(raw):
                    continue
                rec = self._to_user_record(raw)
                if account_type != "all" and rec.account_type != account_type:
                    continue
                if enabled is not None and rec.enabled is not enabled:
                    continue
                if needle and role:
                    haystack = " ".join(
                        filter(None, [rec.user_id, rec.username, rec.email, rec.first_name, rec.last_name])
                    ).lower()
                    if needle not in haystack:
                        continue
                matched.append(rec)
                if len(matched) >= first + max_results:
                    break

            if len(raw_users) < batch_size:
                break
            kc_first += len(raw_users)

        return matched[first : first + max_results]

    def get_user(self, user_id: str) -> KeycloakUserRecord | None:
        encoded_id = quote(user_id, safe="")
        resp = self._request("GET", f"/users/{encoded_id}")
        if resp.status_code == 404:
            return None
        self._raise_for_status(resp)
        raw = resp.json()
        # Service accounts are backend client identities; never expose them to Web Admin.
        if not isinstance(raw, dict) or _is_service_account(raw):
            return None
        return self._to_user_record(raw)

    def find_user_by_username(self, username: str) -> KeycloakUserRecord | None:
        if username.strip().lower().startswith(SERVICE_ACCOUNT_PREFIX):
            return None
        resp = self._request("GET", "/users", params={"username": username.strip(), "exact": "true"})
        self._raise_for_status(resp)
        items = resp.json()
        if not items:
            return None
        raw = items[0]
        if not isinstance(raw, dict) or _is_service_account(raw):
            return None
        return self._to_user_record(raw)

    def _resolve_realm_role_reps(self, role_names: list[str]) -> list[dict[str, Any]]:
        if not role_names:
            return []
        resp = self._request("GET", "/roles")
        self._raise_for_status(resp)
        by_name = {
            str(r["name"]): r
            for r in resp.json()
            if isinstance(r, dict) and r.get("name")
        }
        reps: list[dict[str, Any]] = []
        for name in role_names:
            rep = by_name.get(name)
            if rep is None:
                raise KeycloakValidationError(
                    f"Vai trò '{name}' chưa được cấu hình trong Keycloak realm.",
                    reason_code="unknown_realm_role",
                )
            reps.append({"id": rep["id"], "name": rep["name"]})
        return reps

    def create_user(
        self,
        *,
        username: str,
        email: str | None = None,
        first_name: str | None = None,
        last_name: str | None = None,
        enabled: bool = True,
        roles: list[str] | None = None,
        required_actions: list[str] | None = None,
        temporary_password: str | None = None,
    ) -> KeycloakUserRecord:
        payload: dict[str, Any] = {
            "username": username.strip(),
            "enabled": enabled,
            "emailVerified": False,
        }
        if email:
            payload["email"] = email.strip().lower()
        if first_name is not None:
            payload["firstName"] = first_name.strip()
        if last_name is not None:
            payload["lastName"] = last_name.strip()
        if required_actions:
            payload["requiredActions"] = list(required_actions)
        if temporary_password:
            payload["credentials"] = [
                {"type": "password", "value": temporary_password, "temporary": True}
            ]

        resp = self._request("POST", "/users", json_body=payload)
        self._raise_for_status(resp)
        location = resp.headers.get("Location", "")
        user_id = location.rstrip("/").rsplit("/", 1)[-1] if location else ""
        if not user_id:
            created = self.find_user_by_username(username)
            if created is None:
                raise KeycloakUnavailableError("Không xác định được ID tài khoản mới tạo trên Keycloak.")
            user_id = created.user_id

        target_roles = sorted(set(roles or ["family_user"]) & MANAGED_REALM_ROLES)
        if target_roles:
            reps = self._resolve_realm_role_reps(target_roles)
            encoded_id = quote(user_id, safe="")
            role_resp = self._request(
                "POST",
                f"/users/{encoded_id}/role-mappings/realm",
                json_body=reps,
            )
            self._raise_for_status(role_resp)

        user = self.get_user(user_id)
        if user is None:
            raise KeycloakUnavailableError("Không thể đọc lại thông tin tài khoản mới tạo.")
        return user

    def update_user(
        self,
        user_id: str,
        *,
        email: str | None = None,
        first_name: str | None = None,
        last_name: str | None = None,
        email_verified: bool | None = None,
    ) -> KeycloakUserRecord:
        encoded_id = quote(user_id, safe="")
        get_resp = self._request("GET", f"/users/{encoded_id}")
        self._raise_for_status(get_resp)
        raw = dict(get_resp.json())
        if email is not None:
            raw["email"] = email.strip().lower() or None
        if first_name is not None:
            raw["firstName"] = first_name.strip()
        if last_name is not None:
            raw["lastName"] = last_name.strip()
        if email_verified is not None:
            raw["emailVerified"] = email_verified
        put_resp = self._request("PUT", f"/users/{encoded_id}", json_body=raw)
        self._raise_for_status(put_resp)
        updated = self.get_user(user_id)
        if updated is None:
            raise KeycloakNotFoundError()
        return updated

    def set_user_enabled(self, user_id: str, *, enabled: bool) -> KeycloakUserRecord:
        encoded_id = quote(user_id, safe="")
        get_resp = self._request("GET", f"/users/{encoded_id}")
        self._raise_for_status(get_resp)
        raw = dict(get_resp.json())
        raw["enabled"] = enabled
        put_resp = self._request("PUT", f"/users/{encoded_id}", json_body=raw)
        self._raise_for_status(put_resp)
        if not enabled:
            self.logout_user_sessions(user_id)
        updated = self.get_user(user_id)
        if updated is None:
            raise KeycloakNotFoundError()
        return updated

    def send_reset_password(
        self,
        user_id: str,
        *,
        actions: list[str] | None = None,
    ) -> None:
        encoded_id = quote(user_id, safe="")
        resp = self._request(
            "PUT",
            f"/users/{encoded_id}/execute-actions-email",
            json_body=list(actions or ["UPDATE_PASSWORD"]),
        )
        self._raise_for_status(resp)

    def logout_user_sessions(self, user_id: str) -> None:
        encoded_id = quote(user_id, safe="")
        resp = self._request("POST", f"/users/{encoded_id}/logout")
        self._raise_for_status(resp)

    def list_user_sessions(self, user_id: str) -> list[dict[str, object]]:
        encoded_id = quote(user_id, safe="")
        resp = self._request("GET", f"/users/{encoded_id}/sessions")
        self._raise_for_status(resp)
        data = resp.json()
        return list(data) if isinstance(data, list) else []

    def set_user_realm_roles(self, user_id: str, *, roles: list[str]) -> KeycloakUserRecord:
        encoded_id = quote(user_id, safe="")
        curr_resp = self._request("GET", f"/users/{encoded_id}/role-mappings/realm")
        self._raise_for_status(curr_resp)
        current_managed_reps = [
            r
            for r in curr_resp.json()
            if isinstance(r, dict) and r.get("name") in MANAGED_REALM_ROLES
        ]
        current_names = {str(r["name"]) for r in current_managed_reps}
        target_names = set(roles) & MANAGED_REALM_ROLES

        to_add = sorted(target_names - current_names)
        to_remove = [
            {"id": r["id"], "name": r["name"]}
            for r in current_managed_reps
            if str(r["name"]) not in target_names
        ]

        if to_add:
            add_reps = self._resolve_realm_role_reps(to_add)
            add_resp = self._request(
                "POST",
                f"/users/{encoded_id}/role-mappings/realm",
                json_body=add_reps,
            )
            self._raise_for_status(add_resp)

        # Removal runs after grants so a timeout/error mid-way never leaves the
        # account with fewer roles than the higher of (current, requested) sets.
        if to_remove:
            del_resp = self._request(
                "DELETE",
                f"/users/{encoded_id}/role-mappings/realm",
                json_body=to_remove,
            )
            self._raise_for_status(del_resp)

        updated = self.get_user(user_id)
        if updated is None:
            raise KeycloakNotFoundError()
        return updated

    def count_enabled_users_with_role(
        self,
        role_name: str,
        *,
        exclude_user_id: str | None = None,
    ) -> int:
        encoded_role = quote(role_name, safe="")
        count = 0
        first = 0
        page_size = 100
        while True:
            resp = self._request(
                "GET",
                f"/roles/{encoded_role}/users",
                params={"first": first, "max": page_size},
            )
            if resp.status_code == 404:
                return 0
            self._raise_for_status(resp)
            rows = resp.json()
            if not rows:
                break
            for row in rows:
                if (
                    isinstance(row, dict)
                    and row.get("id") != exclude_user_id
                    and bool(row.get("enabled", False))
                    and not _is_service_account(row)
                ):
                    count += 1
            if len(rows) < page_size:
                break
            first += page_size
        return count
