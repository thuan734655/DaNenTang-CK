"""Local CAT-01 bootstrap. Run from repository root with python -m backend.scripts.catalog."""
import argparse
import json
import os
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

from backend.catalog.seed import seed

ROOT = Path(__file__).resolve().parents[2]
TARGETS = {"ng_catalog": ("verified-vn", "off"), "ng_test": ("demo",)}


def connect(database):
    load_dotenv(ROOT / ".env")
    return psycopg2.connect(host=os.getenv("PGHOST", "127.0.0.1"),
                            port=int(os.getenv("PGPORT", "55432")), dbname=database,
                            user=os.getenv("PGUSER", "ng_migrate"), password=os.environ["MIGRATION_PASSWORD"],
                            connect_timeout=5)


def migrate(conn):
    # Each baseline file owns its BEGIN/COMMIT.
    conn.autocommit = True
    applied = []
    with conn.cursor() as cur:
        cur.execute("SELECT pg_advisory_lock(55432)")
        try:
            cur.execute("SELECT to_regclass('meta.migration')")
            versions = []
            if cur.fetchone()[0]:
                cur.execute("SELECT version FROM meta.migration ORDER BY version")
                versions = [r[0] for r in cur]
            files = sorted((ROOT / "database/postgresql").glob("[0-9]*_*.sql"))
            expected = [int(f.name.split("_")[0]) for f in files]
            if not files or versions != expected[:len(versions)]:
                raise ValueError(f"Inconsistent migration history: {versions}")
            for file in files[len(versions):]:
                print(conn.info.dbname, file.name, flush=True)
                cur.execute(file.read_text(encoding="utf-8"))
                applied.append(file.name)
            cur.execute("SELECT version FROM meta.migration ORDER BY version")
            if [r[0] for r in cur] != expected:
                raise ValueError("Migration versions do not match SQL files")
            # Refresh search normalization on existing 006-008 installations too.
            cur.execute((ROOT / "database/postgresql/repeatable_fold_vi.sql").read_text(encoding="utf-8"))
            cur.execute("""
                GRANT USAGE ON SCHEMA admin, catalog TO ng_app;
                GRANT EXECUTE ON FUNCTION admin.device_summary(text,text) TO ng_app;
                GRANT USAGE ON SCHEMA meta TO ng_app;
                -- KB-04 reads item history without exposing unrelated review notes.
                GRANT USAGE ON SCHEMA kb TO ng_app;
                GRANT SELECT, INSERT(upload_id,dataset_key,adapter_version,sha256,object_key,
                    object_bytes,actor_issuer,actor_subject), UPDATE(state,report,batch_id)
                    ON admin.dataset_upload TO ng_app;
                GRANT SELECT ON admin.dataset_manifest, kb.context_chunk TO ng_app;
                GRANT SELECT(row_id,batch_id,path,source_key), INSERT(batch_id,path,source_key,body)
                    ON meta.source_row TO ng_app;
                GRANT SELECT(batch_id,manifest_hash,dataset), INSERT(dataset,manifest_hash)
                    ON meta.import_batch TO ng_app;
                GRANT INSERT ON kb.item,kb.link,kb.citation,kb.approval,kb.item_withdrawal,
                    kb.explanation_review TO ng_app;
                GRANT SELECT(review_id), INSERT(actor,capacity,verdict,subject,subject_sha256,reason)
                    ON admin.knowledge_review TO ng_app;
                -- FOR UPDATE locks immutable rows; append-only triggers reject edits.
                GRANT UPDATE(item_id) ON kb.item TO ng_app;
                GRANT UPDATE(job_id) ON kb.explanation TO ng_app;
                GRANT UPDATE(state,attempts,error_code) ON kb.job TO ng_app;
                GRANT SELECT ON admin.knowledge_item_reviews, kb.item, kb.link, kb.citation,
                    kb.approval, kb.item_withdrawal, kb.current_item, kb.explanation,
                    kb.explanation_review, kb.explanation_citation, kb.release,
                    kb.release_item, kb.release_explanation, kb.release_withdrawal TO ng_app;
                GRANT SELECT ON kb.current_release TO ng_app;
                GRANT SELECT(review_id,actor,reason), INSERT(actor,capacity,verdict,subject,subject_sha256,reason)
                    ON admin.release_review TO ng_app;
                GRANT INSERT ON kb.release, kb.release_item, kb.release_explanation,
                    kb.release_withdrawal TO ng_app;
                GRANT SELECT(job_id,rule_id,host_alias,model,prompt_version,state,attempts,
                    error_code,queued_at,input_hash,lease_until) ON kb.job TO ng_app;
                GRANT SELECT ON admin.label_history,catalog.publication TO ng_app;
                GRANT SELECT,INSERT ON admin.catalog_command,catalog.product,catalog.code,
                    catalog.label,catalog.section,catalog.field,catalog.field_evidence,
                    catalog.discarded_label,meta.source TO ng_app;
                -- SELECT FOR UPDATE in the existing label guards needs column UPDATE.
                -- The append-only trigger still rejects any mutation.
                GRANT UPDATE(revision) ON catalog.label TO ng_app;
                -- guard_publication locks the SKU. catalog.product is append-only.
                GRANT UPDATE(market) ON catalog.product TO ng_app;
                REVOKE INSERT, SELECT ON meta.review FROM ng_app;
                -- meta.require_review reads just these columns during publication.
                GRANT SELECT(review_id,subject,subject_sha256,capacity,verdict) ON meta.review TO ng_app;
                GRANT SELECT(review_id), INSERT(actor,capacity,verdict,subject,subject_sha256,reason)
                    ON admin.catalog_review TO ng_app;
                GRANT INSERT ON catalog.publication, admin.publication_audit TO ng_app;
                GRANT SELECT ON admin.decision_history TO ng_app;
                GRANT SELECT, INSERT ON admin.audit_event TO ng_app;
                GRANT SELECT ON admin.catalog_counts, admin.dataset_counts,
                    admin.rag_counts, admin.release_counts TO ng_app;
                GRANT SELECT ON catalog.current_label, catalog.current_code,
                    catalog.current_field, catalog.current_section,
                    catalog.current_verification TO ng_app;
            """)
        finally:
            cur.execute("ROLLBACK")
            cur.execute("SELECT pg_advisory_unlock(55432)")
            conn.autocommit = False
    return applied


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["migrate", "seed", "all"])
    parser.add_argument("--dataset", choices=["verified-vn", "off", "demo"])
    args = parser.parse_args()
    if args.action != "migrate":
        for script in ("check_verified_vn", "validate_demo", "validate_medical"):
            subprocess.run([sys.executable, str(ROOT / f"datasets/scripts/{script}.py")],
                           cwd=ROOT, check=True)
    for db, datasets in TARGETS.items():
        if args.dataset and args.dataset not in datasets:
            continue
        with closing(connect(db)) as conn:
            if args.action != "seed":
                print(db, "migrations applied:", len(migrate(conn)))
            if args.action != "migrate":
                for dataset in datasets:
                    if not args.dataset or dataset == args.dataset:
                        print(json.dumps(seed(conn, dataset)))


if __name__ == "__main__":
    main()
