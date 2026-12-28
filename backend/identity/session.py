"""Server-side Web Admin session store, PKCE state store, and CSRF helpers."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hmac
import secrets

from .models import AuthenticatedActor, SessionRecord


@dataclass(frozen=True, slots=True)
class PkceAuthState:
    """Short-lived PKCE state bound to a login attempt."""

    state: str
    code_verifier: str
    expires_at: datetime


class SessionStore:
    """Server-side session storage with expiration, revocation, and re-auth tracking."""

    def __init__(self, ttl_seconds: int = 8 * 3600) -> None:
        self._ttl_seconds = ttl_seconds
        self._sessions: dict[str, SessionRecord] = {}
        self._pkce_states: dict[str, PkceAuthState] = {}

    def create_pkce_state(self, code_verifier: str, ttl_seconds: int = 300) -> str:
        state = secrets.token_urlsafe(24)
        self._pkce_states[state] = PkceAuthState(
            state=state,
            code_verifier=code_verifier,
            expires_at=datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds),
        )
        return state

    def consume_pkce_state(self, state: str) -> PkceAuthState | None:
        record = self._pkce_states.pop(state, None)
        if record is None or record.expires_at <= datetime.now(timezone.utc):
            return None
        return record

    def create_session(
        self,
        actor: AuthenticatedActor,
        *,
        reauthenticated: bool = True,
        now: datetime | None = None,
    ) -> SessionRecord:
        current = now or datetime.now(timezone.utc)
        session = SessionRecord(
            session_id=secrets.token_urlsafe(32),
            csrf_token=secrets.token_urlsafe(32),
            actor=actor,
            created_at=current,
            expires_at=current + timedelta(seconds=self._ttl_seconds),
            reauthenticated_at=current if reauthenticated else None,
            revoked=False,
        )
        self._sessions[session.session_id] = session
        return session

    def get_active_session(
        self,
        session_id: str | None,
        *,
        now: datetime | None = None,
    ) -> SessionRecord | None:
        if not session_id:
            return None
        session = self._sessions.get(session_id)
        if session is None or session.revoked:
            return None
        current = now or datetime.now(timezone.utc)
        if session.expires_at <= current:
            return None
        return session

    def revoke_session(self, session_id: str | None) -> bool:
        if not session_id or session_id not in self._sessions:
            return False
        self._sessions[session_id].revoked = True
        return True

    def revoke_sessions_for_subject(self, issuer: str, subject: str) -> int:
        """Revoke all active Web Admin sessions belonging to (issuer, subject)."""
        count = 0
        for session in self._sessions.values():
            if not session.revoked and session.actor.issuer == issuer and session.actor.subject == subject:
                session.revoked = True
                count += 1
        return count

    def mark_reauthenticated(
        self,
        session_id: str,
        *,
        now: datetime | None = None,
    ) -> SessionRecord | None:
        session = self.get_active_session(session_id, now=now)
        if session is None:
            return None
        session.reauthenticated_at = now or datetime.now(timezone.utc)
        return session

    def register_consumed_token(self, session: SessionRecord, token_digest: str) -> bool:
        """Record a token digest once; returns False if the token was already used."""
        if token_digest in session.consumed_reauth_digests:
            return False
        session.consumed_reauth_digests.add(token_digest)
        return True

    def verify_csrf(self, session: SessionRecord, provided_token: str | None) -> bool:
        if not provided_token:
            return False
        return hmac.compare_digest(session.csrf_token, provided_token)
