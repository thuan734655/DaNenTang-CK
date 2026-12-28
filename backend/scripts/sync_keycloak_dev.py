"""Repair missing NutriGuard dev mappings without replacing the realm."""
import argparse
import json
import os
from getpass import getpass
from pathlib import Path

import httpx

REALM = "nutriguard-dev"
SERVICE = "nutriguard-admin-service"
MANAGEMENT = {"view-users", "query-users", "manage-users", "view-realm"}
APP = {"family_user", "system_admin", "account_operator", "auditor", "catalog_editor",
       "catalog_reviewer", "dataset_editor", "knowledge_reviewer", "clinical_reviewer",
       "release_publisher"}


def sync(client, check):
    def api(method, path, **kwargs):
        response = client.request(method, f"/admin/realms/{REALM}/{path}", **kwargs)
        response.raise_for_status()
        if response.content:
            return response.json()

    def client_id(name):
        entry, = api("GET", "clients", params={"clientId": name})
        if entry["clientId"] != name:
            raise ValueError(name)
        return entry["id"]

    service = client_id(SERVICE)
    management = client_id("realm-management")
    admin = client_id("nutriguard-admin")
    user = api("GET", f"clients/{service}/service-account-user")
    if user["username"] != f"service-account-{SERVICE}":
        raise ValueError("Unexpected service account")
    root = f"users/{user['id']}/role-mappings"
    pending = False
    for mapping, source, expected in [
        (f"clients/{management}", f"clients/{management}/roles", MANAGEMENT),
        ("realm", "roles", APP),
    ]:
        path = f"{root}/{mapping}"
        current = {role["name"] for role in api("GET", path)}
        if current - expected:
            raise SystemExit(f"Review unexpected direct grants: {sorted(current - expected)}")
        missing = sorted(expected - current)
        print(f"{source} missing: {missing}")
        if missing:
            pending = True
            if not check:
                api("POST", path, json=[api("GET", f"{source}/{name}") for name in missing])

    config = Path(__file__).resolve().parents[2] / "infra/keycloak/realm-dev.json"
    realm = json.loads(config.read_bytes())
    web = next(c for c in realm["clients"] if c["clientId"] == "nutriguard-admin")
    mapper = next(m for m in web["protocolMappers"] if m["name"] == "nutriguard-admin-realm-roles")
    path = f"clients/{admin}/protocol-mappers/models"
    old = next((m for m in api("GET", path) if m["name"] == mapper["name"]), None)
    # Keycloak adds version-specific defaults to the mapper configuration.
    if not old or any(old.get(k) != mapper[k] for k in ("protocol", "protocolMapper")) or any(
        old.get("config", {}).get(k) != v for k, v in mapper["config"].items()
    ):
        print("Mapper needs sync:", mapper["name"])
        pending = True
        if not check:
            if old:
                api("PUT", f"{path}/{old['id']}", json={
                    **old, **mapper, "config": {**old.get("config", {}), **mapper["config"]},
                })
            else:
                api("POST", path, json=mapper)
    return pending


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--check", action="store_true", help="Report drift without writing")
    args = parser.parse_args()
    with httpx.Client(base_url=f"http://127.0.0.1:{args.port}", trust_env=False, timeout=20) as client:
        token = client.post("/realms/master/protocol/openid-connect/token", data={
            "client_id": "admin-cli", "grant_type": "password",
            "username": os.getenv("KEYCLOAK_ADMIN", "admin"),
            "password": os.getenv("KEYCLOAK_ADMIN_PASSWORD") or getpass("Keycloak dev password: "),
        })
        token.raise_for_status()
        client.headers["Authorization"] = "Bearer " + token.json()["access_token"]
        if sync(client, args.check) and (args.check or sync(client, True)):
            raise SystemExit("Dev mappings differ from the expected configuration")
        print("Keycloak dev mappings OK")


if __name__ == "__main__":
    main()
