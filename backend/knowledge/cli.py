"""Build/validate/import the same medical adapter used by Web Admin."""
import argparse
import json
from pathlib import Path
from uuid import uuid4

from backend.identity.config import IdentitySettings
from backend.identity.models import AuthenticatedActor
from .bundle import build_bundle
from .store import LocalObjects, PostgresDatasetStore, validation


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    build = sub.add_parser("build")
    build.add_argument("--root", type=Path, default=Path("datasets/medical"))
    build.add_argument("--version", required=True)
    build.add_argument("--output", type=Path, required=True)
    check = sub.add_parser("validate")
    check.add_argument("bundle", type=Path)
    seed = sub.add_parser("import")
    seed.add_argument("bundle", type=Path)
    seed.add_argument("--actor", required=True, help="Technical operator identity for audit")
    args = parser.parse_args()
    if args.command == "build":
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes(build_bundle(args.root, args.version))
        print(str(args.output))
        return
    data = args.bundle.read_bytes()
    report, _ = validation(data)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if not report["valid"]:
        raise SystemExit(1)
    if args.command == "import":
        cfg = IdentitySettings()
        if not cfg.database_dsn:
            parser.error("NUTRIGUARD_DATABASE_DSN is required; CLI import never falls back to memory")
        actor = AuthenticatedActor(actor_id=args.actor, username=args.actor, subject=args.actor,
                                   issuer="urn:nutriguard:operator", roles=["dataset_editor"], audience="cli")
        store = PostgresDatasetStore(cfg.database_dsn, LocalObjects(Path(cfg.dataset_object_root)))
        upload = store.upload(data, actor, str(uuid4()))
        store.validate(upload["upload_id"], actor, str(uuid4()))
        result = store.import_upload(upload["upload_id"], actor, str(uuid4()))
        print(json.dumps(result, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
