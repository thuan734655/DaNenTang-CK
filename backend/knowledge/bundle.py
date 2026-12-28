"""Versioned, checksum-pinned medical bundle adapter. Never extracts ZIP paths."""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
from pathlib import Path
import zipfile

ADAPTER_VERSION = "medical-v1"
DATASET_KEY = "medical-reference"
MAX_BYTES = 16 * 1024 * 1024
MAX_EXPANDED_BYTES = 32 * 1024 * 1024
JSON_FILES = {
    "sources.json", "facts.json", "allergens.json", "condition_profiles.json",
    "measurement_semantics.json", "condition_cases.json", "retrieval_cases.json",
    "composition/purine_manifest.json", "composition/usda_purine_studies_2026.json",
    "glycemic/study_references.json", "glycemic/review_decisions.json",
}
LINE_FILES = {
    "rag_chunks.jsonl", "composition/usda_purine_2026.jsonl",
    "glycemic/gi_compendium_2021.jsonl", "glycemic/gi_reviewed_2021.jsonl",
    "glycemic/review_ledger.jsonl",
}
RAW_FILES = {
    "composition/PURINEDATABASEANDDATASOURCES2026.xlsx", "glycemic/PMC7791047.xml",
    "glycemic/evidence/PMC5946234.xml", "glycemic/evidence/PMC6024783.xml",
    "glycemic/evidence/PMC7353363.xml",
}
ALLOWED_FILES = JSON_FILES | LINE_FILES | RAW_FILES
MEASUREMENT_BASES = {
    "g/day": {"total_daily_intake"}, "mg/day": {"total_daily_intake"},
    "g/kg/day": {"total_daily_protein_per_kg"}, "mg": {"1 g salt"},
    "mg/L": {"food_ready_for_consumption"},
    "mg/kg": {"food_as_sold", "food_concentration", "food_ready_for_consumption"},
    "mg/kg/day": {"group_additive_exposure_per_body_weight", "total_dietary_exposure_per_kg", "total_exposure_per_body_weight"},
    "percent_energy": {"total_dietary_energy"},
}


def canonical(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class BundleError(ValueError):
    def __init__(self, code: str, path: str = "manifest.json", pointer: str = "", line: int | None = None):
        self.issue = {"code": code, "path": path, "pointer": pointer, "line": line}
        super().__init__(code)


def read_json(data: bytes, path: str, line: int | None = None):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise BundleError("duplicate_json_key", path, line=line)
            result[key] = value
        return result
    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=unique,
                          parse_constant=lambda _: (_ for _ in ()).throw(ValueError("non_finite")))
    except (UnicodeError, ValueError) as exc:
        if isinstance(exc, BundleError):
            raise
        raise BundleError("invalid_json", path, line=line or getattr(exc, "lineno", None)) from exc


@dataclass
class StagedRow:
    path: str
    key: str
    body: dict
    kind: str | None = None
    external_id: str | None = None
    version: str = ""
    citations: list[dict] = field(default_factory=list)


@dataclass
class ParsedBundle:
    manifest: dict
    manifest_hash: str
    rows: list[StagedRow]
    sources: dict[str, dict]
    errors: list[dict]

    def report(self):
        return {"valid": not self.errors, "errors": self.errors,
                "manifest_hash": self.manifest_hash, "version": self.manifest.get("version"),
                "adapter_version": ADAPTER_VERSION, "counts": dict(Counter(r.kind or "raw" for r in self.rows)),
                "rows": len(self.rows), "release_eligible": False}


def build_bundle(root: Path, version: str) -> bytes:
    files = {path: (root / path).read_bytes() for path in sorted(ALLOWED_FILES)}
    manifest = {"schema_version": 1, "dataset_key": DATASET_KEY, "adapter_version": ADAPTER_VERSION,
                "version": version, "files": [{"path": path, "sha256": sha(data), "bytes": len(data)}
                                              for path, data in files.items()]}
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, data in {"manifest.json": canonical(manifest), **files}.items():
            info = zipfile.ZipInfo(path, (2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)
    return output.getvalue()


def parse_bundle(raw: bytes) -> ParsedBundle:
    if not raw or len(raw) > MAX_BYTES:
        raise BundleError("upload_size_limit")
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
        with archive:
            infos = archive.infolist()
            names = [i.filename for i in infos]
            if len(names) != len(set(names)) or set(names) != ALLOWED_FILES | {"manifest.json"}:
                raise BundleError("unexpected_or_missing_files")
            if sum(i.file_size for i in infos) > MAX_EXPANDED_BYTES or any(i.flag_bits & 1 for i in infos):
                raise BundleError("archive_size_or_encryption")
            files = {}
            expanded_bytes = 0
            for info in infos:
                chunks = []
                with archive.open(info, "r") as member:
                    while chunk := member.read(65536):
                        expanded_bytes += len(chunk)
                        if expanded_bytes > MAX_EXPANDED_BYTES:
                            raise BundleError("archive_size_or_encryption", info.filename)
                        chunks.append(chunk)
                files[info.filename] = b"".join(chunks)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
        raise BundleError("invalid_zip") from exc
    manifest = read_json(files.pop("manifest.json"), "manifest.json")
    if (not isinstance(manifest, dict) or manifest.get("schema_version") != 1
            or manifest.get("dataset_key") != DATASET_KEY or manifest.get("adapter_version") != ADAPTER_VERSION
            or not isinstance(manifest.get("version"), str) or not 1 <= len(manifest["version"]) <= 100):
        raise BundleError("invalid_manifest")
    entries = manifest.get("files")
    if (not isinstance(entries, list) or any(not isinstance(e, dict) for e in entries)
            or len(entries) != len(files) or {e.get("path") for e in entries} != set(files)):
        raise BundleError("invalid_manifest_files")
    for entry in entries:
        data = files[entry["path"]]
        if entry.get("sha256") != sha(data) or entry.get("bytes") != len(data):
            raise BundleError("checksum_mismatch", entry["path"])
    # Manifest identity is independent of archive ordering/compression and entry ordering.
    manifest["files"] = sorted(entries, key=lambda e: e["path"])
    docs = {path: read_json(files[path], path) for path in sorted(JSON_FILES)}
    for path in sorted(LINE_FILES):
        docs[path] = [read_json(line, path, n) for n, line in enumerate(files[path].splitlines(), 1) if line.strip()]
    errors: list[dict] = []
    rows: list[StagedRow] = []
    version = manifest["version"]

    def error(code, path, pointer="", line=None):
        errors.append({"code": code, "path": path, "pointer": pointer, "line": line})

    def add(path, key, body, kind=None, external_id=None, item_version=None, citations=None):
        if not isinstance(body, dict):
            error("expected_object", path, key)
            return
        rows.append(StagedRow(path, key, body, kind, external_id, str(item_version or version), citations or []))

    for path, doc in docs.items():
        if path in JSON_FILES:
            if not isinstance(doc, dict):
                raise BundleError("expected_object", path)
            if path not in {"composition/usda_purine_studies_2026.json", "glycemic/study_references.json"} and doc.get("schema_version") != 1:
                error("unsupported_schema", path, "/schema_version")
            add(path, "/", doc)  # Retain metadata/policies and original source semantics.
        elif any(not isinstance(r, dict) for r in doc):
            raise BundleError("expected_object", path)

    def collection(path, key):
        values = docs[path].get(key)
        if not isinstance(values, list) or not values or any(not isinstance(r, dict) for r in values):
            raise BundleError("invalid_collection", path, "/" + key)
        return values

    source_list = collection("sources.json", "sources")
    sources = {}
    for n, source in enumerate(source_list):
        key = source.get("id")
        if not isinstance(key, str) or not key or key in sources:
            error("invalid_or_duplicate_id", "sources.json", f"/sources/{n}/id")
            continue
        sources[key] = source
        for required in ("title", "issuer", "version", "url", "scope", "source_checked_on"):
            if not isinstance(source.get(required), str) or not source[required].strip():
                error("required_field", "sources.json", f"/sources/{n}/{required}")
        try:
            date.fromisoformat(source.get("source_checked_on", ""))
        except ValueError:
            error("invalid_date", "sources.json", f"/sources/{n}/source_checked_on")
        if not source.get("url", "").startswith("https://"):
            error("invalid_source_url", "sources.json", f"/sources/{n}/url")
        add("sources.json", key, source, "source", key, source.get("version"))

    facts = collection("facts.json", "facts")
    fact_ids = {r.get("id") for r in facts if isinstance(r.get("id"), str)}

    def items(path, values, kind, prefix="", item_version=None):
        seen = set()
        for n, item in enumerate(values):
            pointer = f"/{prefix}/{n}" if prefix else f"/{n}"
            key = item.get("id")
            if not isinstance(key, str) or not key or key in seen:
                error("invalid_or_duplicate_id", path, pointer + "/id", n + 1 if path in LINE_FILES else None)
                continue
            seen.add(key)
            citations = item.get("citations", [])
            if kind in {"fact", "chunk"} and (not isinstance(citations, list) or not citations):
                error("missing_citation", path, pointer + "/citations")
                citations = []
            for ci, citation in enumerate(citations):
                if not isinstance(citation, dict) or citation.get("source_id") not in sources or not citation.get("locator"):
                    error("invalid_citation", path, pointer + f"/citations/{ci}", n + 1 if path in LINE_FILES else None)
            if kind == "fact":
                if item.get("automated_personal_limit") is not False:
                    error("personal_limit_not_allowed", path, pointer)
                if not item.get("statement_vi") or not item.get("population"):
                    error("required_field", path, pointer)
                m = item.get("measurement")
                if m:
                    if not isinstance(m, dict) or not all(m.get(k) for k in ("metric", "unit", "basis", "operator")):
                        error("invalid_measurement", path, pointer + "/measurement")
                    else:
                        if m["basis"] not in MEASUREMENT_BASES.get(m["unit"], set()):
                            error("invalid_unit_basis", path, pointer + "/measurement/basis")
                        for k in ("value", "min", "max"):
                            if k in m:
                                try:
                                    if not isinstance(m[k], str) or not Decimal(m[k]).is_finite() or Decimal(m[k]) < 0:
                                        raise ValueError()
                                except (ValueError, InvalidOperation):
                                    error("invalid_decimal", path, pointer + "/measurement/" + k)
                        if m.get("operator") not in {"lt", "lte", "gt", "gte", "eq", "approx_eq", "target", "range_inclusive"}:
                            error("invalid_operator", path, pointer + "/measurement/operator")
                        if m.get("operator") == "range_inclusive":
                            try:
                                if Decimal(m["min"]) > Decimal(m["max"]):
                                    raise ValueError()
                            except (KeyError, ValueError, InvalidOperation):
                                error("invalid_range", path, pointer + "/measurement")
                        elif "value" not in m:
                            error("missing_value", path, pointer + "/measurement/value")
            if kind == "chunk" and (not item.get("text") or not item.get("language") or item.get("status") != "source_checked_reference"):
                error("invalid_reference_chunk", path, pointer)
            if kind in {"gi_raw", "gi_reviewed"}:
                if item.get("automatic_sku_match") is not False or item.get("clinical_approval") is not False:
                    error("unapproved_sku_inference", path, pointer)
                if item.get("eligibility") not in {"candidate_requires_food_match", "requires_source_review", "reviewed_non_glucose_scale"}:
                    error("invalid_eligibility", path, pointer + "/eligibility", n + 1)
                studies = docs["glycemic/study_references.json"].get("references", {})
                if any(ref not in studies for ref in item.get("study_reference_ids", [])):
                    error("unknown_study", path, pointer + "/study_reference_ids", n + 1)
            if kind == "purine":
                if item.get("basis_unit") not in {"mg/100g", "mg/100mL"}:
                    error("invalid_basis", path, pointer + "/basis_unit", n + 1)
                expected_basis = "mg/100mL" if item.get("record_kind") == "alcoholic_beverage" else "mg/100g"
                if item.get("basis_unit") != expected_basis:
                    error("invalid_basis", path, pointer + "/basis_unit", n + 1)
                if set(item.get("measurements", {})) != {"adenine", "guanine", "hypoxanthine", "xanthine", "total_four_purine_bases", "uric_acid"}:
                    error("missing_measurement", path, pointer + "/measurements", n + 1)
                known_studies = docs["composition/usda_purine_studies_2026.json"].get("literature_source_codes", {})
                if any(ref != "USDA" and ref not in known_studies for ref in item.get("source_codes", [])):
                    error("unknown_study", path, pointer + "/source_codes", n + 1)
                for name, measurement in item.get("measurements", {}).items():
                    status, value = measurement.get("status"), measurement.get("value")
                    try:
                        if status == "reported":
                            if not isinstance(value, str) or not Decimal(value).is_finite() or Decimal(value) < 0:
                                raise ValueError()
                        elif status not in {"not_reported", "not_detected", "trace", "unparsed_footnote"} or value is not None:
                            raise ValueError()
                    except (ValueError, InvalidOperation):
                        error("invalid_measurement", path, pointer + "/measurements/" + name, n + 1)
            if kind in {"purine", "gi_raw", "gi_reviewed"} or "source_id" in item:
                source_id = item.get("source_id")
                line_no = n + 1 if path in LINE_FILES else None
                if not isinstance(source_id, str) or not source_id.strip():
                    error("missing_source_id" if source_id is None else "invalid_source_id",
                          path, pointer + "/source_id", line_no)
                else:
                    if source_id not in sources:
                        error("unknown_source", path, pointer + "/source_id", line_no)
                    citations = [*citations, {"source_id": source_id, "locator":
                        f"{item.get('source_sheet', item.get('source_table', path))}:{item.get('source_row', item.get('source_row_number', key))}"}]
            for source_id in item.get("source_ids", []):
                if source_id not in sources:
                    error("unknown_source", path, pointer + "/source_ids")
                citations = [*citations, {"source_id": source_id, "locator": item.get("locator", pointer)}]
            evidence_ids = item.get("evidence_ids")
            if evidence_ids is not None:
                if not isinstance(evidence_ids, list) or any(not isinstance(ref, str) or ref not in fact_ids for ref in evidence_ids):
                    error("unknown_reference", path, pointer + "/evidence_ids", n + 1 if path in LINE_FILES else None)
            add(path, key, item, kind, key, item.get("version", item_version), citations)

    items("facts.json", facts, "fact", "facts")
    items("rag_chunks.jsonl", docs["rag_chunks.jsonl"], "chunk")
    for path, kind in (("composition/usda_purine_2026.jsonl", "purine"),
                       ("glycemic/gi_compendium_2021.jsonl", "gi_raw"),
                       ("glycemic/gi_reviewed_2021.jsonl", "gi_reviewed"),
                       ("glycemic/review_ledger.jsonl", "review_decision")):
        items(path, docs[path], kind)
    for key in ("definitions", "groups", "additional_groups", "separately_tracked"):
        values = collection("allergens.json", key)
        # The group name is part of identity: dictionaries may reuse a term ID across sections.
        items("allergens.json", [{**r, "id": key + ":" + r["id"]} for r in values], "allergen_dictionary", key)
    for key, kind in (("concepts", "concept"), ("unsafe_equivalences", "unsafe_equivalence")):
        values = collection("measurement_semantics.json", key)
        items("measurement_semantics.json", [{**r, "id": r.get("id", f"pair-{n}")} for n, r in enumerate(values)], kind, key,
              docs["measurement_semantics.json"].get("version"))
    condition_doc = docs["condition_profiles.json"]
    conditions = collection("condition_profiles.json", "conditions")
    items("condition_profiles.json", conditions, "condition", "conditions", condition_doc.get("version"))
    items("condition_profiles.json", collection("condition_profiles.json", "comorbidities"), "comorbidity", "comorbidities", condition_doc.get("version"))
    for condition in conditions:
        for n, assessment in enumerate(condition.get("assessment_paths", [])):
            if any(key not in condition_doc.get("input_definitions", {}) for key in assessment.get("inputs", [])):
                error("unknown_input", "condition_profiles.json", f"/conditions/{condition['id']}/assessment_paths/{n}/inputs")
            if any(basis not in {"per_serving", "per_day", "per_kg_day"} for basis in assessment.get("target_bases", [])):
                error("invalid_basis", "condition_profiles.json", f"/conditions/{condition['id']}/assessment_paths/{n}/target_bases")
            add("condition_profiles.json", f"{condition['id']}/path/{n}", assessment, "assessment_path",
                condition["id"] + ":" + assessment["id"], condition_doc.get("version"))
    add("condition_profiles.json", "policies", condition_doc["policies"], "policy", "assessment-policies", condition_doc.get("version"))
    for path, key, source in (("glycemic/study_references.json", "references", "GI-COMPENDIUM-2021"),
                              ("composition/usda_purine_studies_2026.json", "literature_source_codes", "USDA-PURINE-DATA-2026")):
        for identifier, study in docs[path][key].items():
            body = study if isinstance(study, dict) else {"citation": study}
            add(path, identifier, body, "study", source + ":" + identifier,
                citations=[{"source_id": source, "locator": identifier}])
    # Cross-file FK checks retain every source qualifier; they never synthesize clinical approvals.
    def references(value, path, pointer=""):
        if isinstance(value, dict):
            for key, child in value.items():
                if key in {"source_ids", "evidence_ids"} and isinstance(child, list):
                    valid = sources if key == "source_ids" else fact_ids
                    for ref in child:
                        if not isinstance(ref, str) or ref not in valid:
                            error("unknown_reference", path, pointer + "/" + key)
                references(child, path, pointer + "/" + key)
        elif isinstance(value, list):
            for n, child in enumerate(value):
                references(child, path, pointer + f"/{n}")
    for path in ("allergens.json", "condition_profiles.json", "measurement_semantics.json"):
        references(docs[path], path)
    chunk_map = {r["id"]: r for r in docs["rag_chunks.jsonl"] if isinstance(r.get("id"), str)}
    for fact in facts:
        chunk = chunk_map.get(fact.get("id"))
        if not chunk or chunk.get("citations") != fact.get("citations") or chunk.get("text") != fact.get("statement_vi"):
            error("fact_chunk_mismatch", "facts.json", "/facts/" + str(fact.get("id")))
    raw_ids = {r.get("id") for r in docs["glycemic/gi_compendium_2021.jsonl"]}
    if raw_ids != {r.get("id") for r in docs["glycemic/gi_reviewed_2021.jsonl"]}:
        error("gi_layer_mismatch", "glycemic/gi_reviewed_2021.jsonl")
    known_paths = {p["id"] for c in conditions for p in c.get("assessment_paths", [])}
    for n, case in enumerate(docs["condition_cases.json"].get("assessment_cases", [])):
        if case.get("path_id") not in known_paths:
            error("unknown_assessment_path", "condition_cases.json", f"/assessment_cases/{n}/path_id")
    for n, case in enumerate(docs["retrieval_cases.json"].get("cases", [])):
        if not case.get("must_find") or any(ref not in chunk_map for ref in case["must_find"]):
            error("unknown_chunk", "retrieval_cases.json", f"/cases/{n}/must_find")
    purine_manifest = docs["composition/purine_manifest.json"]
    if purine_manifest.get("source_sha256") != sha(files["composition/PURINEDATABASEANDDATASOURCES2026.xlsx"]):
        error("source_checksum_mismatch", "composition/purine_manifest.json", "/source_sha256")
    if purine_manifest.get("automatic_packaged_sku_inference") is not False or purine_manifest.get("personal_purine_limit") is not False:
        error("unapproved_sku_inference", "composition/purine_manifest.json")
    for evidence in docs["glycemic/review_decisions.json"].get("evidence_files", []):
        path = "glycemic/" + evidence.get("path", "")
        if path not in files or sha(files[path]) != evidence.get("sha256"):
            error("source_checksum_mismatch", "glycemic/review_decisions.json", "/evidence_files")
    return ParsedBundle(manifest, sha(canonical(manifest)), rows, sources, errors)
