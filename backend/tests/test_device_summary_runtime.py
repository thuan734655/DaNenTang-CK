"""Issue 52: exercise real runtime grants on fresh and upgraded databases."""
import os
from contextlib import closing
from uuid import uuid4

import pytest

from backend.scripts.catalog import migrate
from backend.sync.store import PostgresSyncStore
from backend.tests.test_id05_admin_users_roles_devices import ISSUER, _build_env, _login_admin


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="requires disposable PostgreSQL")
@pytest.mark.parametrize("upgrade", [False, True])
def test_device_summary_scope(connect, app_dsn, upgrade):
    db = "ng_test" if upgrade else "ng_catalog"
    family = "10000000-0000-4000-8000-000000000001"
    staff = "20000000-0000-4000-8000-000000000001"
    account, device = str(uuid4()), str(uuid4())
    with closing(connect(db)) as conn, conn.cursor() as cur:
        if upgrade:
            cur.execute("REVOKE EXECUTE ON FUNCTION admin.device_summary(text,text) FROM ng_app")
            conn.commit()
            assert migrate(conn) == []
        cur.execute("""
            SELECT has_function_privilege('ng_app','admin.device_summary(text,text)','EXECUTE'),
                   has_schema_privilege('ng_app','sync','USAGE'),
                   EXISTS (SELECT FROM pg_class WHERE relnamespace='sync'::regnamespace
                           AND relkind IN ('r','v','p') AND has_table_privilege('ng_app',oid,'SELECT')),
                   EXISTS (SELECT FROM pg_proc WHERE pronamespace='sync'::regnamespace
                           AND has_function_privilege('ng_app',oid,'EXECUTE'))
        """)
        assert cur.fetchone() == (True, False, False, False)
        client, *_, app = _build_env()
        app.state.sync_store = PostgresSyncStore(app_dsn(db))

        def devices(role, target=family):
            client.cookies.clear()
            _login_admin(client, subject=role, username=role, roles=[role])
            return client.get(f"/v1/admin/users/{target}/devices")

        cur.execute("INSERT INTO sync.account(account_id,issuer,subject,current_epoch) VALUES(%s,%s,%s,1)",
                    (account, ISSUER, family))
        cur.execute("INSERT INTO sync.epoch(account_id,epoch) VALUES(%s,1)", (account,))
        conn.commit()
        for count in (0, 1):
            if count:
                cur.execute("""INSERT INTO sync.device(account_id,device_id,box_public,sign_public,state)
                               VALUES(%s,%s,%s,%s,'trusted')""",
                            (account, device, os.urandom(32), os.urandom(32)))
                conn.commit()
            for role in ("account_operator", "system_admin"):
                response = devices(role)
                assert response.status_code == 200, response.text
                data = response.json()
                assert data["account_id"] == account
                assert len(data["items"]) == count
                if count:
                    assert data["items"][0]["device_id"] == device
                    assert set(data["items"][0]) <= {"device_id", "state", "added_at", "revoked_at"}
        assert devices("account_operator", staff).status_code == 403
        for role in ("catalog_editor", "catalog_reviewer", "auditor", "dataset_editor",
                     "clinical_reviewer", "knowledge_reviewer", "release_publisher"):
            assert devices(role).status_code == 403
