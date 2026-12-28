"""Anonymized RAG profile-assist helper (KB-03 / NFR-08 compliant)."""
from __future__ import annotations

import json
import re
import unicodedata
from contextlib import closing
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx
import psycopg2
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .rag import RagSettings, _extract_json_payload

ALLOWED_CONDITIONS = frozenset({"gout", "diabetes", "hypertension", "ckd", "food_allergy"})
ALLOWED_SELECTABLE_CONDITIONS = frozenset({"gout", "diabetes", "hypertension", "ckd"})
ALLOWED_ALLERGENS = frozenset({
    "milk", "egg", "fish", "crustacean", "tree_nut", "wheat", "peanut", "soy", "sesame",
    "coconut", "mollusk", "mustard", "celery", "sulfite", "oats", "barley", "rye",
    "buckwheat", "lupin", "almond", "walnut", "cashew", "pecan", "pistachio",
    "hazelnut", "brazil_nut", "macadamia", "pine_nut",
})

_ALLERGEN_KEYWORDS: dict[str, tuple[str, ...]] = {
    "milk": ("sua bo", "sua bot", "dam sua", "casein", "whey", "milk", "dairy", "sua"),
    "egg": ("trung ga", "long trang trung", "trung", "egg", "eggs"),
    "fish": ("ca hoi", "ca ngu", "nuoc mam", "fish"),
    "crustacean": ("giap xac", "tom hum", "tom", "cua", "ghe", "crustacean", "shrimp", "crab", "lobster"),
    "tree_nut": ("hat cay", "tree nut", "tree nuts"),
    "wheat": ("bot lua mi", "bot mi", "lua mi", "wheat", "wheat flour"),
    "peanut": ("dau phong", "dau lac", "lac", "peanut", "peanuts", "groundnut"),
    "soy": ("dau nanh", "dau tuong", "sua dau nanh", "soy", "soya", "soybean"),
    "sesame": ("hat me", "hat vung", "vung", "sesame"),
    "coconut": ("nuoc cot dua", "dua", "coconut"),
    "mollusk": ("nhuyen the", "bach tuoc", "ngheu", "muc", "hau", "so", "oc", "mollusk", "mollusc"),
    "mustard": ("hat mu tat", "mu tat", "mustard"),
    "celery": ("can tay", "celery", "celeriac"),
    "sulfite": ("sulfite", "sulphite", "sunfit", "sulfur dioxide"),
    "oats": ("yen mach", "oats", "oat"),
    "barley": ("dai mach", "lua mach", "barley"),
    "rye": ("lua mach den", "rye"),
    "buckwheat": ("kieu mach", "tam giac mach", "buckwheat"),
    "lupin": ("dau lupin", "lupin", "lupine"),
    "almond": ("hanh nhan", "almond"),
    "walnut": ("oc cho", "walnut"),
    "cashew": ("hat dieu", "cashew"),
    "pecan": ("ho dao", "pecan"),
    "pistachio": ("hat de cuoi", "de cuoi", "pistachio"),
    "hazelnut": ("hat phi", "hazelnut"),
    "brazil_nut": ("hat brazil", "brazil nut"),
    "macadamia": ("mac ca", "macca", "macadamia"),
    "pine_nut": ("hat thong", "pine nut"),
}

_RAG_CHUNKS_PATH = Path(__file__).resolve().parents[2] / "datasets" / "medical" / "rag_chunks.jsonl"
_DISCLAIMER_VI = (
    "Gợi ý tham khảo được tổng hợp từ kho hướng dẫn y khoa đã kiểm duyệt; "
    "vui lòng kiểm tra lại từng mục và không thay thế chỉ định của bác sĩ."
)


class ProfileAssistRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    description: str = Field(min_length=2, max_length=600)


class SuggestedClinicalContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sex: Literal["male", "female", "unknown"] | None = None
    age_years: int | None = Field(default=None, ge=0, le=120)
    height_cm: str | None = Field(default=None, max_length=16)
    weight_kg: str | None = Field(default=None, max_length=16)
    pregnancy: bool | None = None
    ckd_stage: str | None = Field(default=None, max_length=16)
    gout_status: Literal["confirmed_gout", "asymptomatic_hyperuricemia", "unknown"] | None = None
    diabetes_type: Literal["type1", "type2", "gestational", "prediabetes", "unknown"] | None = None
    uses_insulin: bool | None = None
    ckd_therapy: Literal["non_dialysis", "dialysis", "transplant", "unknown"] | None = None
    ckd_potassium_restricted: bool | None = None
    ckd_phosphorus_restricted: bool | None = None


class CitationRef(BaseModel):
    source_id: str
    scope: str
    text: str


class ProfileAssistResponse(BaseModel):
    mode: Literal["ai_rag", "local_rules_fallback"]
    suggested_conditions: list[str]
    suggested_allergens: list[str]
    suggested_context: SuggestedClinicalContext
    advice_summary_vi: str
    citations: list[CitationRef]
    disclaimer_vi: str = _DISCLAIMER_VI


class _LlmAssistOutput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    condition_ids: list[str] = Field(default_factory=list, max_length=6)
    allergen_ids: list[str] = Field(default_factory=list, max_length=28)
    advice_summary_vi: str = Field(min_length=1, max_length=1500)
    source_ids: list[str] = Field(min_length=1, max_length=10)


def _fold_vi(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text).replace("Đ", "d").replace("đ", "d")
    return "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn").lower()


def _scrub_pii(text: str) -> str:
    text = re.sub(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b", "[email]", text, flags=re.IGNORECASE)
    text = re.sub(r"(?:\+?84|0)\d[\d\s.-]{7,11}\d", "[sđt]", text)
    text = re.sub(r"\b(?:tên\s+là|họ\s+tên)\s+[^,.;\n]{2,40}", "thành viên", text, flags=re.IGNORECASE)
    return text.strip()


def extract_structured_from_text(description: str) -> tuple[list[str], list[str], SuggestedClinicalContext]:
    folded = _fold_vi(description)
    conditions: list[str] = []
    allergens: list[str] = []
    ctx = SuggestedClinicalContext()

    if re.search(r"\b(?:ong noi|ong ngoai|bo toi|bo em|\bong\b|\bbo\b|be trai|con trai|chong|gioi tinh nam|\bnam\b)\b", folded) and not re.search(r"\bnam (?:o|nay|truoc|sau)\b", folded):
        ctx.sex = "male"
    elif re.search(r"\b(?:ba noi|ba ngoai|me toi|me em|\bba\b|\bme\b|be gai|con gai|vo|gioi tinh nu|\bnu\b|phu nu|mang thai|co bau|ba bau)\b", folded):
        ctx.sex = "female"

    if re.search(r"\b(?:mang thai|co bau|ba bau|thai ky|thai phu|dang bau)\b", folded):
        ctx.pregnancy = True
        ctx.sex = "female"

    age_m = re.search(r"\b(\d{1,3})\s*(?:tuoi|t\b)", folded) or re.search(r"\btuoi\s*[:=]?\s*(\d{1,3})\b", folded)
    if age_m:
        age = int(age_m.group(1))
        if 0 <= age <= 120:
            ctx.age_years = age

    meter_m = re.search(r"\b([12])\s*m\s*(\d{1,2})\b", folded)
    dec_m = re.search(r"\b([12][.,]\d{1,2})\s*m\b", folded)
    cm_m = re.search(r"\b(\d{2,3}(?:[.,]\d)?)\s*cm\b", folded) or re.search(r"\bcao\s*(\d{2,3}(?:[.,]\d)?)\b", folded)
    if meter_m:
        cm_val = int(meter_m.group(1)) * 100 + (int(meter_m.group(2)) * 10 if len(meter_m.group(2)) == 1 else int(meter_m.group(2)))
        if 40 <= cm_val <= 250:
            ctx.height_cm = str(cm_val)
    elif dec_m:
        cm_val = round(float(dec_m.group(1).replace(",", ".")) * 100)
        if 40 <= cm_val <= 250:
            ctx.height_cm = str(cm_val)
    elif cm_m:
        cm_val = float(cm_m.group(1).replace(",", "."))
        if 40 <= cm_val <= 250:
            ctx.height_cm = str(int(cm_val) if cm_val.is_integer() else cm_val)

    w_m = re.search(r"\b(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:kg|ki|ky|can)\b", folded) or re.search(r"\bnang\s*(\d{1,3}(?:[.,]\d{1,2})?)\b", folded)
    if w_m:
        w_val = float(w_m.group(1).replace(",", "."))
        if 1 < w_val <= 350:
            ctx.weight_kg = w_m.group(1).replace(",", ".")

    if re.search(r"\b(?:gout|gut|benh gut|axit uric|acid uric|tang urat)\b", folded):
        conditions.append("gout")
        if re.search(r"\b(?:chua co con|chi tang axit uric|chua chan doan|nghi ngo)\b", folded):
            ctx.gout_status = "asymptomatic_hyperuricemia"
        else:
            ctx.gout_status = "confirmed_gout"

    if re.search(r"\b(?:dai thao duong|tieu duong|duong huyet cao|diabetes)\b", folded):
        conditions.append("diabetes")
        if re.search(r"\b(?:thai ky|mang thai|co bau)\b", folded):
            ctx.diabetes_type = "gestational"
            ctx.pregnancy = True
            ctx.sex = "female"
        elif re.search(r"\b(?:tip 1|type 1|tuyp 1|loai 1)\b", folded):
            ctx.diabetes_type = "type1"
        elif re.search(r"\b(?:tip 2|type 2|tuyp 2|loai 2)\b", folded):
            ctx.diabetes_type = "type2"
        elif re.search(r"\b(?:tien dai thao duong|tien tieu duong)\b", folded):
            ctx.diabetes_type = "prediabetes"
        if re.search(r"\b(?:insulin|tiem insulin)\b", folded):
            ctx.uses_insulin = True

    if re.search(r"\b(?:tang huyet ap|cao huyet ap|huyet ap cao|hypertension)\b", folded):
        conditions.append("hypertension")

    if re.search(r"\b(?:benh than man|suy than|than man|ckd|chay than|loc mau|ghep than)\b", folded):
        conditions.append("ckd")
        st_m = re.search(r"\b(?:g|giai doan\s*)(1|2|3a|3b|3|4|5)\b", folded)
        if st_m:
            s = st_m.group(1)
            ctx.ckd_stage = "G3a" if s == "3" else f"G{s}"
        if re.search(r"\b(?:chay than|loc mau|loc mang bung)\b", folded):
            ctx.ckd_therapy = "dialysis"
        elif re.search(r"\bghep than\b", folded):
            ctx.ckd_therapy = "transplant"
        else:
            ctx.ckd_therapy = "non_dialysis"
        if re.search(r"\b(?:kieng kali|han che kali|tang kali)\b", folded):
            ctx.ckd_potassium_restricted = True
        if re.search(r"\b(?:kieng phot pho|kieng phospho|han che phospho)\b", folded):
            ctx.ckd_phosphorus_restricted = True

    for alg_id, kws in _ALLERGEN_KEYWORDS.items():
        matched = False
        for kw in kws:
            if kw in {"ca", "me"}:
                if re.search(rf"(?:di ung|kieng|tranh|khong an)[^,.;]*\b{re.escape(kw)}\b", folded):
                    matched = True
                    break
            elif re.search(rf"\b{re.escape(kw)}\b", folded):
                matched = True
                break
        if matched and alg_id not in allergens:
            allergens.append(alg_id)

    return conditions, allergens, ctx


def _topics_for_conditions(conditions: list[str], allergens: list[str]) -> list[str]:
    topics: list[str] = []
    if "gout" in conditions:
        topics.append("gout")
    if "hypertension" in conditions:
        topics.append("sodium")
    if "diabetes" in conditions:
        topics.extend(["carbohydrate", "diabetes"])
    if "ckd" in conditions:
        topics.extend(["ckd", "sodium"])
    if allergens:
        topics.append("food_allergen")
    if not topics:
        topics = ["sodium", "carbohydrate"]
    return list(dict.fromkeys(topics))


def load_public_chunks(topics: list[str], dsn: str | None = None, limit: int = 6) -> list[dict[str, str]]:
    if dsn:
        try:
            with closing(psycopg2.connect(dsn, connect_timeout=2)) as conn:
                conn.set_session(readonly=True)
                with conn.cursor() as cur:
                    cur.execute(
                        """SELECT external_id, COALESCE(body->>'source_scope', external_id), body->>'text', topic
                           FROM kb.current_item
                           WHERE kind='chunk' AND language='vi' AND topic = ANY(%s)
                             AND body->>'text' IS NOT NULL
                           ORDER BY item_id LIMIT %s""",
                        (topics, limit),
                    )
                    rows = cur.fetchall()
                    if rows:
                        return [
                            {"source_id": r[0], "scope": r[1] or r[0], "text": r[2], "topic": r[3]}
                            for r in rows
                        ]
        except Exception:
            pass

    if not _RAG_CHUNKS_PATH.exists():
        return []
    chunks: list[dict[str, str]] = []
    topic_set = set(topics)
    with _RAG_CHUNKS_PATH.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if item.get("topic") in topic_set and item.get("language") == "vi" and item.get("text"):
                chunks.append({
                    "source_id": str(item["id"]),
                    "scope": str(item.get("source_scope") or item["id"]),
                    "text": str(item["text"]),
                    "topic": str(item["topic"]),
                })
                if len(chunks) >= limit:
                    break
    return chunks


def _build_local_summary(
    conditions: list[str],
    allergens: list[str],
    chunks: list[dict[str, str]],
) -> str:
    parts: list[str] = []
    if conditions:
        names = {"gout": "Gout", "diabetes": "Đái tháo đường", "hypertension": "Tăng huyết áp", "ckd": "Bệnh thận mạn"}
        parts.append("Đã nhận diện tình trạng: " + ", ".join(names.get(c, c) for c in conditions) + ".")
    if allergens:
        parts.append(f"Đã chọn {len(allergens)} dị nguyên tương ứng trong hồ sơ.")
    if chunks:
        parts.append("Lưu ý tham khảo từ nguồn y khoa: " + " ".join(c["text"] for c in chunks[:2]))
    if not parts:
        parts.append("Chưa nhận diện bệnh lý cụ thể từ mô tả. Bạn có thể chọn trực tiếp ở các bước bên dưới.")
    return " ".join(parts)


def run_profile_assist(
    req: ProfileAssistRequest,
    *,
    dsn: str | None = None,
    settings: RagSettings | None = None,
    transport=None,
) -> ProfileAssistResponse:
    scrubbed = _scrub_pii(req.description)
    det_conditions, det_allergens, det_ctx = extract_structured_from_text(scrubbed)
    topics = _topics_for_conditions(det_conditions, det_allergens)
    chunks = load_public_chunks(topics, dsn=dsn, limit=6)

    cfg = settings or RagSettings(_env_file=".env")
    url = urlsplit(cfg.base_url)
    valid_url = (
        url.scheme in {"http", "https"}
        and bool(url.netloc)
        and not url.query
        and not url.fragment
        and url.username is None
        and url.password is None
    )

    if valid_url and chunks:
        allowed_chunk_ids = {c["source_id"] for c in chunks}
        headers = {"Content-Type": "application/json"}
        if cfg.api_key:
            headers["Authorization"] = "Bearer " + cfg.api_key
        llm_payload = {
            "anonymized_note": scrubbed,
            "detected_biometrics": {
                "age_years": det_ctx.age_years,
                "sex": det_ctx.sex,
                "height_cm": det_ctx.height_cm,
                "weight_kg": det_ctx.weight_kg,
                "pregnancy": det_ctx.pregnancy,
            },
            "allowed_condition_ids": sorted(ALLOWED_SELECTABLE_CONDITIONS),
            "allowed_allergen_ids": sorted(ALLOWED_ALLERGENS),
            "sources": [{"source_id": c["source_id"], "text": c["text"]} for c in chunks],
        }
        messages = [
            {
                "role": "system",
                "content": (
                    "Bạn là trợ lý phân loại thông tin dinh dưỡng y tế bằng tiếng Việt. "
                    "Chỉ dùng các mã trong allowed_condition_ids, allowed_allergen_ids và chỉ trích dẫn source_id từ sources. "
                    "Không tự bịa liều lượng hoặc chẩn đoán ngoài sources. "
                    "Trả về duy nhất JSON gồm 4 khóa: condition_ids, allergen_ids, advice_summary_vi, source_ids."
                ),
            },
            {"role": "user", "content": json.dumps(llm_payload, ensure_ascii=False)},
        ]
        timeout_sec = min(float(cfg.timeout_seconds), 25.0)
        try:
            with httpx.Client(timeout=timeout_sec, transport=transport, follow_redirects=False) as client:
                resp = client.post(
                    cfg.base_url.rstrip("/") + "/chat/completions",
                    headers=headers,
                    json={
                        "model": cfg.model,
                        "messages": messages,
                        "temperature": 0.1,
                        "max_tokens": cfg.max_tokens,
                    },
                )
            if resp.status_code == 200:
                content = resp.json()["choices"][0]["message"]["content"]
                parsed = _LlmAssistOutput.model_validate(_extract_json_payload(content))
                if set(parsed.source_ids) <= allowed_chunk_ids:
                    merged_conditions = list(dict.fromkeys([
                        *det_conditions,
                        *(c for c in parsed.condition_ids if c in ALLOWED_SELECTABLE_CONDITIONS),
                    ]))
                    merged_allergens = list(dict.fromkeys([
                        *det_allergens,
                        *(a for a in parsed.allergen_ids if a in ALLOWED_ALLERGENS),
                    ]))
                    cited = [
                        CitationRef(source_id=c["source_id"], scope=c["scope"], text=c["text"])
                        for c in chunks
                        if c["source_id"] in set(parsed.source_ids)
                    ]
                    return ProfileAssistResponse(
                        mode="ai_rag",
                        suggested_conditions=merged_conditions,
                        suggested_allergens=merged_allergens,
                        suggested_context=det_ctx,
                        advice_summary_vi=parsed.advice_summary_vi.strip(),
                        citations=cited,
                    )
        except (httpx.HTTPError, KeyError, IndexError, TypeError, ValueError, ValidationError):
            pass

    fallback_citations = [
        CitationRef(source_id=c["source_id"], scope=c["scope"], text=c["text"])
        for c in chunks[:3]
    ]
    return ProfileAssistResponse(
        mode="local_rules_fallback",
        suggested_conditions=det_conditions,
        suggested_allergens=det_allergens,
        suggested_context=det_ctx,
        advice_summary_vi=_build_local_summary(det_conditions, det_allergens, chunks),
        citations=fallback_citations,
    )
