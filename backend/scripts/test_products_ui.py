"""Run CAT-04/05 browser writes only against a disposable PostgreSQL instance."""
import os
import subprocess
import sys
import time
from urllib.request import urlopen

from .disposable import disposable_postgres
from .catalog import ROOT, migrate, seed


def run():
    with disposable_postgres() as (conn, port, env):
        migrate(conn)
        seed(conn,"verified-vn")
        env["NUTRIGUARD_DATABASE_DSN"] = f"postgresql://ng_app:{env['APP_PASSWORD']}@127.0.0.1:{port}/ng_catalog"
        env["ADMIN_DEV_PORT"] = "8014"
        server = subprocess.Popen([sys.executable,"-m","backend.scripts.admin_dev"],env=env)
        try:
            for attempt in range(30):
                if server.poll() is not None:
                    raise RuntimeError("Isolated API did not start")
                try:
                    with urlopen("http://127.0.0.1:8014/health",timeout=1):
                        break
                except OSError:
                    if attempt==29:
                        raise
                    time.sleep(1)
            subprocess.run(["node","node_modules/@playwright/test/cli.js","test","products.spec.ts",
                            "--reporter=line"],cwd=ROOT/"admin-web",
                           env={**os.environ, "CAT04_ISOLATED":"1",
                                "NUTRIGUARD_DATABASE_DSN":env["NUTRIGUARD_DATABASE_DSN"]},check=True)
        finally:
            server.terminate()
            server.wait(timeout=15)


if __name__ == "__main__":
    run()
