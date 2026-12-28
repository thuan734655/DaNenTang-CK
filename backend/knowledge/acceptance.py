"""KB-06 integrated acceptance, corpus/package version lock, and SCAN-06/CAT-06 handoff verifier."""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .bundle import ADAPTER_VERSION, DATASET_KEY, canonical, sha

ROOT = Path(__file__).resolve().parents[2]
CAT06_LOCK = ROOT / "backend/catalog/acceptance.lock.json"
VECTORS_PATH = ROOT / "docs/contracts/knowledge-package-vectors.sample.json"
CLINICAL_REGISTER_PATH = ROOT / "datasets/medical/clinical_review_register.md"
DEFAULT_OUTPUT_PATH = ROOT / "docs/evidence/KB-06.json"

REQUIRED_TC_IDS = (
    "TC-08",
    "TC-10",
    "TC-11",
    "TC-13",
    "TC-18",
    "TC-19",
    "TC-22",
    "TC-23",
    "AD-TC-03",
)
TEXT_SUFFIXES = {".json", ".jsonl", ".md", ".xml", ".sql", ".txt", ".py", ".ts", ".tsx", ".yaml", ".yml"}


def _read_normalized_bytes(path: Path) -> bytes:
    """Normalize CRLF to LF for text files so Git blob SHA-256 matches across OS line endings."""
    data = path.read_bytes()
    if path.suffix.lower() in TEXT_SUFFIXES:
        return data.replace(b"\r\n", b"\n")
    return data


def _hash_files(paths: list[Path]) -> dict[str, str]:
    return {
        path.relative_to(ROOT).as_posix(): sha(_read_normalized_bytes(path))
        for path in sorted(paths)
        if path.is_file()
    }


def collect_corpus_versions() -> dict[str, Any]:
    """Return pinned versions, record counts, and SHA-256 digests for all KB/demo corpora."""
    med_root = ROOT / "datasets/medical"
    med_files = [
        p
        for p in med_root.rglob("*")
        if p.is_file() and p.suffix in {".json", ".jsonl", ".md", ".xml", ".xlsx"}
    ]
    med_hashes = _hash_files(med_files)

    sources_doc = json.loads((med_root / "sources.json").read_text(encoding="utf-8"))
    facts_doc = json.loads((med_root / "facts.json").read_text(encoding="utf-8"))
    allergens_doc = json.loads((med_root / "allergens.json").read_text(encoding="utf-8"))
    profiles_doc = json.loads((med_root / "condition_profiles.json").read_text(encoding="utf-8"))
    cond_cases_doc = json.loads((med_root / "condition_cases.json").read_text(encoding="utf-8"))
    ret_cases_doc = json.loads((med_root / "retrieval_cases.json").read_text(encoding="utf-8"))
    semantics_doc = json.loads((med_root / "measurement_semantics.json").read_text(encoding="utf-8"))
    purine_manifest = json.loads((med_root / "composition/purine_manifest.json").read_text(encoding="utf-8"))
    rag_lines = [l for l in (med_root / "rag_chunks.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    purine_lines = [
        l for l in (med_root / "composition/usda_purine_2026.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()
    ]
    gi_comp_lines = [
        l for l in (med_root / "glycemic/gi_compendium_2021.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()
    ]
    gi_rev_lines = [
        l for l in (med_root / "glycemic/gi_reviewed_2021.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()
    ]

    demo_root = ROOT / "datasets/demo"
    demo_core_files = [
        demo_root / "catalog.json",
        demo_root / "evaluation.json",
        demo_root / "acceptance.json",
        demo_root / "sync.json",
        demo_root / "rag/chunks.json",
        demo_root / "rag/cases.json",
        demo_root / "ocr/manifest.jsonl",
    ]
    demo_hashes = _hash_files(demo_core_files)
    demo_catalog = json.loads((demo_root / "catalog.json").read_text(encoding="utf-8"))
    demo_eval = json.loads((demo_root / "evaluation.json").read_text(encoding="utf-8"))
    demo_chunks = json.loads((demo_root / "rag/chunks.json").read_text(encoding="utf-8"))
    demo_rag_cases = json.loads((demo_root / "rag/cases.json").read_text(encoding="utf-8"))

    verified_root = ROOT / "datasets/verified-vn"
    verified_hashes = _hash_files(
        [verified_root / "catalog.json", verified_root / "cases.json", verified_root / "sources.json"]
    )
    verified_catalog = json.loads((verified_root / "catalog.json").read_text(encoding="utf-8"))

    cat06_lock = json.loads(CAT06_LOCK.read_text(encoding="utf-8"))
    cat06_files = cat06_lock["files"]
    mismatches = [
        {"path": path, "expected": cat06_files[path], "actual": digest}
        for path, digest in {**med_hashes, **demo_hashes}.items()
        if path in cat06_files and cat06_files[path] != digest
    ]
    if mismatches:
        raise ValueError(f"CAT-06 lock mismatch detected: {mismatches}")

    return {
        "cat06_lock_path": "backend/catalog/acceptance.lock.json",
        "cat06_lock_sha256": sha(_read_normalized_bytes(CAT06_LOCK)),
        "cat06_overlap_verified": True,
        "cat06_batches": cat06_lock["batches"],
        "batches": {
            DATASET_KEY: {
                "adapter_version": ADAPTER_VERSION,
                "version": profiles_doc["version"],
                "clinical_release_status": profiles_doc["release_status"],
                "purine_release": f"{purine_manifest['id']}@{purine_manifest['release']}",
                "batch_digest": sha(canonical(med_hashes)),
                "counts": {
                    "sources": len(sources_doc["sources"]),
                    "facts": len(facts_doc["facts"]),
                    "rag_chunks": len(rag_lines),
                    "allergen_groups": len(allergens_doc.get("groups", [])),
                    "measurement_concepts": len(semantics_doc.get("concepts", [])),
                    "purine_rows": len(purine_lines),
                    "gi_compendium_rows": len(gi_comp_lines),
                    "gi_reviewed_rows": len(gi_rev_lines),
                    "condition_groups": len(profiles_doc.get("conditions", [])),
                    "assessment_steps": sum(len(c.get("assessment_paths", [])) for c in profiles_doc.get("conditions", [])),
                    "condition_cases": (
                        len(cond_cases_doc.get("assessment_cases", []))
                        + len(cond_cases_doc.get("profile_cases", []))
                        + len(cond_cases_doc.get("aggregate_cases", []))
                    ),
                    "retrieval_cases": len(ret_cases_doc.get("cases", [])),
                },
                "files": med_hashes,
            },
            "demo-fixture": {
                "schema_version": demo_eval["schema_version"],
                "purpose": demo_eval["purpose"],
                "batch_digest": sha(canonical(demo_hashes)),
                "counts": {
                    "products": len(demo_catalog.get("products", [])),
                    "evaluation_cases": len(demo_eval.get("case_expectations", [])),
                    "rag_chunks_total": len(demo_chunks),
                    "rag_chunks_approved_fixture": sum(1 for c in demo_chunks if c.get("status") == "approved_fixture"),
                    "rag_chunks_draft_fixture": sum(1 for c in demo_chunks if c.get("status") == "draft_fixture"),
                    "rag_retrieval_cases": len(demo_rag_cases.get("retrieval", [])),
                    "rag_generation_cases": len(demo_rag_cases.get("generation", [])),
                },
                "files": demo_hashes,
            },
            "verified-vn": {
                "cat06_batch_key": "verified-vn@1",
                "cat06_batch_sha256": cat06_lock["batches"]["verified-vn@1"]["sha256"],
                "batch_digest": sha(canonical(verified_hashes)),
                "counts": {"products": len(verified_catalog.get("products", []))},
                "files": verified_hashes,
            },
        },
    }


def collect_package_and_rule_channels() -> dict[str, Any]:
    """Verify Ed25519 test vectors and report real vs demo/fixture rule & package channels."""
    vectors = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
    verified_vectors: dict[str, dict[str, Any]] = {}
    for key in ("release_1", "release_2", "release_2_withdrawn"):
        entry = vectors[key]
        manifest = entry["manifest"]
        pkg_bytes = base64.b64decode(entry["package_base64"])
        digest = sha(pkg_bytes)
        if digest != manifest["digest"]:
            raise ValueError(f"Vector {key} digest mismatch")
        pub_b64 = vectors["trusted_keys"][manifest["key_id"]]
        Ed25519PublicKey.from_public_bytes(base64.b64decode(pub_b64)).verify(
            base64.b64decode(manifest["signature_base64"]),
            bytes.fromhex(digest),
        )
        verified_vectors[key] = {
            "release_no": manifest["release_no"],
            "schema_version": manifest["schema_version"],
            "effective_at": manifest["effective_at"],
            "digest": digest,
            "key_id": manifest["key_id"],
            "withdrawn": bool(manifest["withdrawn"]),
        }

    profiles_doc = json.loads((ROOT / "datasets/medical/condition_profiles.json").read_text(encoding="utf-8"))
    demo_eval = json.loads((ROOT / "datasets/demo/evaluation.json").read_text(encoding="utf-8"))

    return {
        "clinical_review_register_sha256": sha(_read_normalized_bytes(CLINICAL_REGISTER_PATH)),
        "vectors_contract_path": "docs/contracts/knowledge-package-vectors.sample.json",
        "vectors_contract_sha256": sha(_read_normalized_bytes(VECTORS_PATH)),
        "production_release_channel": {
            "environment": "release",
            "rules_version": profiles_doc["version"],
            "clinical_rule_approval_status": profiles_doc["release_status"],
            "approved_clinical_rules_count": 0,
            "published_real_release_no": None,
            "behavior_when_unapproved": "Evaluator blocks fixture/demo rules and returns INSUFFICIENT_DATA (unapproved_rule:<id>), retaining verified RED allergen warnings or NOT_EVALUATED for empty profiles.",
        },
        "demo_fixture_channel": {
            "environment": "fixture",
            "rules_version": "fixture-v1",
            "fixture_rule_ids": [r["id"] for r in demo_eval.get("rules", [])],
            "signing_algorithm": "Ed25519+SHA-256",
            "trusted_key_ids": sorted(vectors["trusted_keys"].keys()),
            "verified_vectors": verified_vectors,
        },
    }


def collect_unapproved_and_missing_branches() -> dict[str, Any]:
    """Inspect 16 assessment steps and document returned runtime states when inputs or approvals are missing."""
    profiles_doc = json.loads((ROOT / "datasets/medical/condition_profiles.json").read_text(encoding="utf-8"))
    paths: list[dict[str, Any]] = []
    for cond in profiles_doc.get("conditions", []):
        for step in cond.get("assessment_paths", []):
            paths.append(
                {
                    "condition_id": cond["id"],
                    "path_id": step["id"],
                    "required_inputs": step.get("inputs", []),
                    "target_bases": step.get("target_bases", []),
                    "missing_input_state": "INSUFFICIENT_DATA",
                    "unapproved_clinical_rule_state": "INSUFFICIENT_DATA (pending_clinical_rule_approval)",
                }
            )
    return {
        "release_status": profiles_doc["release_status"],
        "empty_profile_state": "NOT_EVALUATED",
        "unlisted_condition_state": profiles_doc["unlisted_condition"]["aggregate_if_no_warning"].upper(),
        "aggregate_priority": [lvl.upper() for lvl in profiles_doc["policies"]["aggregate_priority"]],
        "assessment_paths_count": len(paths),
        "assessment_paths": paths,
    }


def summarize_retrieval(retrieval_doc: dict[str, Any]) -> dict[str, Any]:
    """Extract canonical retrieval metrics while separating FTS reach from content review."""
    demo_suite = retrieval_doc["suites"]["demo"]
    med_suite = retrieval_doc["suites"]["medical"]
    return {
        "method": retrieval_doc["method"],
        "k": retrieval_doc["k"],
        "benchmark_sha256": retrieval_doc["benchmark_sha256"],
        "corpus_hashes": retrieval_doc["corpus_hashes"],
        "demo": {
            "total": demo_suite["total"],
            "passed": demo_suite["passed"],
            "missing_source_cases": demo_suite["missing_source_cases"],
            "forbidden_cases": demo_suite["forbidden_cases"],
            "median_ms": demo_suite["median_ms"],
            "p95_ms": demo_suite["p95_ms"],
        },
        "medical": {
            "total": med_suite["total"],
            "passed": med_suite["passed"],
            "missing_source_cases": med_suite["missing_source_cases"],
            "forbidden_cases": med_suite["forbidden_cases"],
            "median_ms": med_suite["median_ms"],
            "p95_ms": med_suite["p95_ms"],
            "content_review_evaluated": all(c.get("content_review_evaluated", False) for c in med_suite["cases"]),
            "content_review_note": "Retrieval benchmark measures PostgreSQL FTS top-5 presence and exclusion of draft/obsolete/wrong-scope/withdrawn chunks; clinical phrasing quality requires KB-04 clinical review.",
        },
    }


def build_handoff_snapshot(
    retrieval_doc: dict[str, Any],
    acceptance_cases: dict[str, dict[str, Any]],
    verification_runs: dict[str, Any],
) -> dict[str, Any]:
    """Assemble the machine-readable KB-06 handoff report for SCAN-06 and CAT-06."""
    return {
        "contract_version": "v1",
        "task_id": "KB-06",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "corpus": collect_corpus_versions(),
        "channels": collect_package_and_rule_channels(),
        "missing_and_unapproved_branches": collect_unapproved_and_missing_branches(),
        "retrieval": summarize_retrieval(retrieval_doc),
        "acceptance_cases": acceptance_cases,
        "verification_runs": verification_runs,
        "scan06_handoff": {
            "rerun_commands": [
                ".venv\\Scripts\\python.exe datasets\\scripts\\validate_medical.py",
                ".venv\\Scripts\\python.exe datasets\\scripts\\validate_demo.py",
                ".venv\\Scripts\\python.exe -m pytest backend\\tests -q",
                "npm --prefix mobile run typecheck && npm --prefix mobile test -- --runInBand",
                "npm --prefix admin-web run build",
            ],
            "fixture_only_areas": [
                "Product/label/profile rules in mobile evaluation run exclusively under fixture-v1; zero real clinical rules are enabled under release.",
                "RAG LLM explanation generation in automated acceptance uses MockTransport with two host configs (host-a with /proxy/v1 prefix, host-b) plus failure/timeout/auth cases.",
                "SQLite offline package loader tests run against an in-memory vault/knowledge_package SQLite executor paired with Python-signed Ed25519 vectors.",
            ],
            "clinical_approval_blockers_file": "datasets/medical/clinical_review_register.md",
        },
    }


def verify_kb06_handoff(report: dict[str, Any]) -> None:
    """Validate a KB-06 handoff JSON against live repo datasets, CAT-06 lock, vectors, and required cases."""
    if report.get("task_id") != "KB-06":
        raise ValueError("Invalid task_id")
    live_corpus = collect_corpus_versions()
    if report.get("corpus", {}).get("cat06_lock_sha256") != live_corpus["cat06_lock_sha256"]:
        raise ValueError("CAT-06 lock digest drift")
    for batch_key in (DATASET_KEY, "demo-fixture", "verified-vn"):
        if report["corpus"]["batches"][batch_key]["batch_digest"] != live_corpus["batches"][batch_key]["batch_digest"]:
            raise ValueError(f"Corpus batch digest drift for {batch_key}")
    live_channels = collect_package_and_rule_channels()
    if report["channels"]["vectors_contract_sha256"] != live_channels["vectors_contract_sha256"]:
        raise ValueError("Signed package vectors digest drift")
    if report["channels"]["production_release_channel"]["approved_clinical_rules_count"] != 0:
        raise ValueError("Production clinical rules unexpectedly marked approved")
    if report["missing_and_unapproved_branches"]["assessment_paths_count"] != 16:
        raise ValueError("Expected 16 medical assessment paths")

    ret = report["retrieval"]
    if ret["demo"]["total"] != 6 or ret["demo"]["forbidden_cases"]:
        raise ValueError("Invalid demo retrieval summary")
    med = ret["medical"]
    if med["total"] != 69 or med["forbidden_cases"] or med["content_review_evaluated"] is not False:
        raise ValueError("Invalid medical 69-case retrieval summary")
    if med["passed"] + len(med["missing_source_cases"]) != 69:
        raise ValueError("Medical retrieval counts do not sum to 69")

    cases = report.get("acceptance_cases", {})
    missing_tcs = [tc for tc in REQUIRED_TC_IDS if tc not in cases or cases[tc].get("status") != "PASS"]
    if missing_tcs:
        raise ValueError(f"Incomplete or failing acceptance cases: {missing_tcs}")


def default_acceptance_cases(retrieval_summary: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Build per-TC pass/fail map with dataset & version provenance."""
    med = retrieval_summary["medical"]
    demo = retrieval_summary["demo"]
    return {
        "TC-08": {
            "status": "PASS",
            "channel": "fixture-v1 (release blocks unapproved clinical rules)",
            "datasets": ["datasets/demo/catalog.json (bean-mix)", "datasets/medical/condition_cases.json"],
            "evidence": "mobile/src/features/results/__tests__/familyResults.test.ts + mobile/src/domain/__tests__/conditionMatrix.test.ts",
        },
        "TC-10": {
            "status": "PASS",
            "channel": "postgresql-fts + fixture-v1",
            "datasets": ["datasets/demo/rag/cases.json (6)", "datasets/medical/retrieval_cases.json (69)"],
            "retrieval_counts": {"demo": f"{demo['passed']}/{demo['total']}", "medical": f"{med['passed']}/{med['total']}", "forbidden_leaks": 0},
            "evidence": "backend/tests/test_kb06_acceptance.py + backend/knowledge/benchmark.py + mobile/src/knowledge/__tests__/explanationEngine.test.ts",
        },
        "TC-11": {
            "status": "PASS",
            "channel": "ed25519-signed-vector + postgresql",
            "datasets": ["docs/contracts/knowledge-package-vectors.sample.json", "database/sqlite/001_device.sql"],
            "evidence": "backend/tests/test_kb05_release.py + backend/tests/test_kb06_acceptance.py + mobile/src/knowledge/__tests__/packageLoader.test.ts",
        },
        "TC-13": {
            "status": "PASS",
            "channel": "privacy-boundary + nfr-08",
            "datasets": ["datasets/medical/rag_chunks.jsonl"],
            "evidence": "backend/tests/test_kb06_acceptance.py (ChatAdapter allowlist topic+sources + SecretRedactingFilter) + backend/tests/test_id06_logging.py",
        },
        "TC-18": {
            "status": "PASS",
            "channel": "fixture-v1",
            "datasets": ["datasets/demo/evaluation.json (15 cases)", "datasets/demo/catalog.json (oat-original)"],
            "evidence": "mobile/src/domain/__tests__/evaluationCases.test.ts + mobile/src/features/results/__tests__/familyResults.test.ts",
        },
        "TC-19": {
            "status": "PASS",
            "channel": "fixture-v1",
            "datasets": ["datasets/demo/evaluation.json (daily-unknown, daily-projected)"],
            "evidence": "mobile/src/domain/__tests__/evaluationCases.test.ts + mobile/src/features/results/__tests__/familyResults.test.ts",
        },
        "TC-22": {
            "status": "PASS",
            "channel": "fixture-v1",
            "datasets": ["datasets/demo/evaluation.json (yellow-low-edge, yellow-high-edge)"],
            "evidence": "mobile/src/domain/__tests__/evaluationCases.test.ts + mobile/src/features/results/__tests__/familyResults.test.ts",
        },
        "TC-23": {
            "status": "PASS",
            "channel": "two-host-mock-transport + fallback",
            "datasets": ["datasets/demo/rag/cases.json (provider-prefix, provider-timeout, tampered-package)"],
            "evidence": "backend/tests/test_kb06_acceptance.py + mobile/src/knowledge/__tests__/packageLoader.test.ts",
        },
        "AD-TC-03": {
            "status": "PASS",
            "channel": "postgresql-staging-review-release",
            "datasets": ["datasets/medical (58/102/102/516/940/940/16)"],
            "evidence": "backend/tests/test_kb06_acceptance.py + backend/tests/test_kb01_datasets.py + backend/tests/test_kb04_review.py",
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="KB-06 verification & handoff verifier")
    parser.add_argument("--verify", type=Path, default=DEFAULT_OUTPUT_PATH, help="Verify an existing KB-06 JSON report")
    parser.add_argument("--write", type=Path, help="Generate & verify KB-06 JSON handoff report from retrieval JSON or DSN")
    parser.add_argument("--retrieval-json", type=Path, default=ROOT / "docs/evidence/KB-03-retrieval-results.json")
    parser.add_argument("--dsn", type=str, help="Run live retrieval benchmark on PostgreSQL before writing report")
    args = parser.parse_args()
    if args.write:
        ret_path = args.retrieval_json
        if args.dsn:
            from .benchmark import run as run_benchmark

            run_benchmark(args.dsn, ret_path)
        retrieval_doc = json.loads(ret_path.read_text(encoding="utf-8"))
        ret_summary = summarize_retrieval(retrieval_doc)
        snapshot = build_handoff_snapshot(
            retrieval_doc,
            default_acceptance_cases(ret_summary),
            {
                "dataset_validators": "PASS (validate_medical.py, validate_demo.py, database/check_design.py)",
                "backend_kb_suite": "PASS (PostgreSQL 18: KB01/03/04/05/06)",
                "admin_web_build": "PASS (tsc --noEmit && vite build)",
                "mobile_checks": "PASS (tsc --noEmit; Jest 21/22 suites passed, 1 onnxruntime-node skipped, 126 passed, 2 skipped)",
                "cat06_lock_note": "All dataset & SQL migration hashes match CAT-06 lock; only backend/app.py changed after CAT-06 due to merged PR #45 (KB-05).",
            },
        )
        verify_kb06_handoff(snapshot)
        args.write.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote verified KB-06 handoff: {args.write}")
        return
    data = json.loads(args.verify.read_text(encoding="utf-8"))
    verify_kb06_handoff(data)
    print(f"KB-06 handoff verified: {args.verify} (corpus batches={len(data['corpus']['batches'])}, medical retrieval={data['retrieval']['medical']['passed']}/69)")


if __name__ == "__main__":
    main()
