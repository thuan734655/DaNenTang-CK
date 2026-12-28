"""Disposable, seeded PostgreSQL shared by catalog tests."""
from contextlib import closing
from types import SimpleNamespace

import psycopg2
import pytest

from backend.catalog import seed as importer
from backend.scripts import catalog as runner
from backend.scripts.disposable import disposable_postgres


@pytest.fixture(scope="module")
def cluster():
    with disposable_postgres() as (catalog, port, env):
        def connect(db):
            return psycopg2.connect(host="127.0.0.1", port=port, dbname=db,
                                    user="ng_migrate", password=env["MIGRATION_PASSWORD"])

        def app_dsn(db):
            return f"postgresql://ng_app:{env['APP_PASSWORD']}@127.0.0.1:{port}/{db}"

        installed, reports = {}, {}
        with closing(connect("ng_test")) as demo_db:
            for conn in (catalog, demo_db):
                db = conn.info.dbname
                installed[db] = runner.migrate(conn)
                for name in runner.TARGETS[db]:
                    reports[name] = importer.seed(conn, name)
        yield SimpleNamespace(connect=connect, app_dsn=app_dsn, installed=installed, reports=reports)


@pytest.fixture
def connect(cluster):
    return cluster.connect


@pytest.fixture
def app_dsn(cluster):
    return cluster.app_dsn
