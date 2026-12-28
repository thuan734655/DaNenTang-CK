"""PostgreSQL instance with a private tmpfs and random host port."""
import os
import secrets
import subprocess
import time
from contextlib import closing, contextmanager

import psycopg2
from .catalog import ROOT

POSTGRES_IMAGE = "postgres@sha256:160c9d77c84f677c94b26bd4756374f9e5a482a2d225b727776e4d8ad864bf58"


@contextmanager
def disposable_postgres():
    env = dict(os.environ)
    for var in ("POSTGRES_PASSWORD", "MIGRATION_PASSWORD", "APP_PASSWORD"):
        env[var] = secrets.token_hex(20)
    cid = subprocess.check_output([
        "docker","run","--rm","-d","--tmpfs","/var/lib/postgresql","-p","127.0.0.1::5432",
        "-e","POSTGRES_PASSWORD","-e","MIGRATION_PASSWORD","-e","APP_PASSWORD",
        "-v",str(ROOT/"infra/postgres/init.sh")+":/docker-entrypoint-initdb.d/01-init.sh:ro",
        POSTGRES_IMAGE],text=True,env=env).strip()
    try:
        port = int(subprocess.check_output(["docker","port",cid,"5432/tcp"],text=True).strip().split(":")[-1])
        for attempt in range(40):
            try:
                conn = psycopg2.connect(host="127.0.0.1",port=port,dbname="ng_catalog",
                    user="ng_migrate",password=env["MIGRATION_PASSWORD"],connect_timeout=2)
                break
            except psycopg2.OperationalError:
                if attempt==39:
                    raise
                time.sleep(1)
        with closing(conn):
            yield conn, port, env
    finally:
        subprocess.run(["docker","stop",cid],check=True,stdout=subprocess.DEVNULL)
