"""Run KB-06 with a disposable Docker database: python -m backend.scripts.test_kb06."""
import os
import subprocess
import sys

from .catalog import ROOT
from .disposable import disposable_postgres


def main() -> int:
    with disposable_postgres() as (connection, port, credentials):
        connection.close()
        env = os.environ.copy()
        env["KB06_TEST_DSN"] = (
            f"postgresql://ng_migrate:{credentials['MIGRATION_PASSWORD']}"
            f"@127.0.0.1:{port}/ng_catalog"
        )
        return subprocess.run(
            [sys.executable, "-m", "pytest", "backend/tests/test_kb06_acceptance.py",
             "-v", "-rs", "--tb=short"],
            cwd=ROOT, env=env,
        ).returncode


if __name__ == "__main__":
    raise SystemExit(main())
