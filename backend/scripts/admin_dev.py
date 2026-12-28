"""Local admin only. Start with python -m backend.scripts.admin_dev."""
import json
import os
from pathlib import Path

from dotenv import load_dotenv
import uvicorn

if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    load_dotenv(root / ".env")
    if os.getenv("NUTRIGUARD_LOCAL_DEMO") == "1":
        from backend.scripts.demo_signing import configure_demo_signer
        configure_demo_signer(root)
    realm = json.loads((root / "infra/keycloak/realm-dev.json").read_bytes())
    service = next(c for c in realm["clients"] if c["clientId"] == "nutriguard-admin-service")
    os.environ.setdefault("NUTRIGUARD_KEYCLOAK_SERVICE_CLIENT_SECRET", service["secret"])
    os.environ["NUTRIGUARD_ADMIN_REDIRECT_URI"] = "http://localhost:5173/auth/callback"
    os.environ["NUTRIGUARD_COOKIE_SECURE"] = "false"
    if not os.getenv("NUTRIGUARD_DATABASE_DSN"):
        raise SystemExit("Missing NUTRIGUARD_DATABASE_DSN in .env")
    uvicorn.run("backend.app:app", host="127.0.0.1",
                port=int(os.getenv("ADMIN_DEV_PORT","8000")), access_log=False)
