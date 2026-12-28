"""Live OpenFoodFacts fallback adapter when barcode is absent from local curated catalog."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from hashlib import sha256
import os
import re

import httpx

from backend.catalog.models import Allergen, Basis, Candidate, Evidence, Field, Lookup, Product, Section

OFF_PRODUCT_API = "https://world.openfoodfacts.org/api/v2/product/{code}.json"
OFF_PRODUCT_URL = "https://world.openfoodfacts.org/product/{code}"
OFF_FIELDS = (
    "code,product_name,product_name_vi,product_name_en,generic_name,brands,"
    "quantity,product_quantity,product_quantity_unit,serving_size,"
    "serving_quantity,serving_quantity_unit,ingredients_text,"
    "ingredients_text_vi,ingredients_text_en,allergens,"
    "allergens_from_ingredients,allergens_tags,traces,traces_tags,"
    "additives_tags,nutriments,nutrition_data_per,"
    "image_front_small_url,image_front_url"
)

OFF_TAG_TO_ALLERGEN: dict[str, tuple[str, str]] = {
    "milk": ("milk", "sữa"),
    "lait": ("milk", "sữa"),
    "eggs": ("egg", "trứng"),
    "egg": ("egg", "trứng"),
    "oeufs": ("egg", "trứng"),
    "fish": ("fish", "cá"),
    "poissons": ("fish", "cá"),
    "crustaceans": ("crustacean", "giáp xác"),
    "crustacean": ("crustacean", "giáp xác"),
    "crustaces": ("crustacean", "giáp xác"),
    "nuts": ("tree_nut", "hạt cây"),
    "tree-nuts": ("tree_nut", "hạt cây"),
    "tree_nut": ("tree_nut", "hạt cây"),
    "fruits-a-coque": ("tree_nut", "hạt cây"),
    "wheat": ("wheat", "lúa mì"),
    "ble": ("wheat", "lúa mì"),
    "gluten": ("wheat", "lúa mì"),
    "peanuts": ("peanut", "đậu phộng"),
    "peanut": ("peanut", "đậu phộng"),
    "arachides": ("peanut", "đậu phộng"),
    "soybeans": ("soy", "đậu nành"),
    "soy": ("soy", "đậu nành"),
    "soya": ("soy", "đậu nành"),
    "soja": ("soy", "đậu nành"),
    "sesame-seeds": ("sesame", "mè"),
    "sesame": ("sesame", "mè"),
    "graines-de-sesame": ("sesame", "mè"),
    "coconut": ("coconut", "dừa"),
    "molluscs": ("mollusk", "nhuyễn thể"),
    "mollusks": ("mollusk", "nhuyễn thể"),
    "mollusques": ("mollusk", "nhuyễn thể"),
    "mustard": ("mustard", "mù tạt"),
    "moutarde": ("mustard", "mù tạt"),
    "celery": ("celery", "cần tây"),
    "celeri": ("celery", "cần tây"),
    "sulphur-dioxide-and-sulphites": ("sulfite", "sulfite"),
    "sulfites": ("sulfite", "sulfite"),
    "anhydride-sulfureux-et-sulfites": ("sulfite", "sulfite"),
    "oats": ("oats", "yến mạch"),
    "avoine": ("oats", "yến mạch"),
    "barley": ("barley", "đại mạch"),
    "orge": ("barley", "đại mạch"),
    "rye": ("rye", "lúa mạch đen"),
    "seigle": ("rye", "lúa mạch đen"),
    "buckwheat": ("buckwheat", "kiều mạch"),
    "sarrasin": ("buckwheat", "kiều mạch"),
    "lupin": ("lupin", "đậu lupin"),
    "almonds": ("almond", "hạnh nhân"),
    "walnuts": ("walnut", "hạt óc chó"),
    "cashews": ("cashew", "hạt điều"),
    "pecan-nuts": ("pecan", "hạt pecan"),
    "pistachios": ("pistachio", "hạt dẻ cười"),
    "hazelnuts": ("hazelnut", "hạt phỉ"),
    "brazil-nuts": ("brazil_nut", "hạt Brazil"),
    "macadamia-nuts": ("macadamia", "hạt mắc ca"),
    "pine-nuts": ("pine_nut", "hạt thông"),
}

_TEXT_ALLERGEN_HINTS: tuple[tuple[str, str, str], ...] = (
    ("gluten", "wheat", "lúa mì"),
    ("wheat", "wheat", "lúa mì"),
    ("weizen", "wheat", "lúa mì"),
    ("lua mi", "wheat", "lúa mì"),
    ("soy", "soy", "đậu nành"),
    ("soya", "soy", "đậu nành"),
    ("soja", "soy", "đậu nành"),
    ("dau nanh", "soy", "đậu nành"),
    ("milk", "milk", "sữa"),
    ("dairy", "milk", "sữa"),
    ("sua", "milk", "sữa"),
    ("egg", "egg", "trứng"),
    ("trung", "egg", "trứng"),
    ("fish", "fish", "cá"),
    ("fisch", "fish", "cá"),
    ("ca", "fish", "cá"),
    ("crustacean", "crustacean", "giáp xác"),
    ("shrimp", "crustacean", "giáp xác"),
    ("garnelen", "crustacean", "giáp xác"),
    ("prawn", "crustacean", "giáp xác"),
    ("tom", "crustacean", "giáp xác"),
    ("cua", "crustacean", "giáp xác"),
    ("peanut", "peanut", "đậu phộng"),
    ("dau phong", "peanut", "đậu phộng"),
    ("sesame", "sesame", "mè"),
    ("mollusc", "mollusk", "nhuyễn thể"),
    ("mollusk", "mollusk", "nhuyễn thể"),
    ("sulfite", "sulfite", "sulfite"),
    ("sulphite", "sulfite", "sulfite"),
)


def is_off_live_enabled() -> bool:
    return os.environ.get("CATALOG_OFF_LIVE_FALLBACK", "0").strip() == "1"


def _fmt_decimal(value: Decimal) -> str:
    quantized = value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    s = format(quantized, "f")
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return s or "0"


def _read_nonneg_decimal(raw: object) -> Decimal | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        d = Decimal(str(raw).strip().replace(",", "."))
    except (InvalidOperation, ValueError):
        return None
    if not d.is_finite() or d < 0:
        return None
    return d


def _append_allergen(
    out: list[Allergen],
    seen: set[tuple[str, str]],
    alg_id: str,
    label_vi: str,
    decl_type: str,
) -> None:
    key = (alg_id, decl_type)
    if key in seen:
        return
    seen.add(key)
    prefix = "Có chứa" if decl_type == "contains" else "Có thể chứa"
    out.append(Allergen(id=alg_id, type=decl_type, text=f"{prefix} {label_vi}."))


def _parse_off_allergen_sources(
    tags: list[str] | None,
    raw_texts: list[object],
    decl_type: str,
) -> list[Allergen]:
    out: list[Allergen] = []
    seen: set[tuple[str, str]] = set()
    for raw_tag in tags or []:
        if not isinstance(raw_tag, str):
            continue
        slug = raw_tag.split(":", 1)[-1].strip().lower()
        mapped = OFF_TAG_TO_ALLERGEN.get(slug)
        if mapped:
            _append_allergen(out, seen, mapped[0], mapped[1], decl_type)

    for raw_text in raw_texts:
        if not isinstance(raw_text, str) or not raw_text.strip():
            continue
        for token in re.split(r"[,;/]+", raw_text):
            cleaned = token.strip().lower()
            if not cleaned:
                continue
            slug = cleaned.split(":", 1)[-1].strip()
            mapped = OFF_TAG_TO_ALLERGEN.get(slug)
            if mapped:
                _append_allergen(out, seen, mapped[0], mapped[1], decl_type)
                continue
            for needle, alg_id, label_vi in _TEXT_ALLERGEN_HINTS:
                if re.search(rf"(?<![a-z0-9]){re.escape(needle)}(?![a-z0-9])", cleaned):
                    _append_allergen(out, seen, alg_id, label_vi, decl_type)
    return out


def _extract_e_codes_from_tags(additives_tags: object) -> list[str]:
    if not isinstance(additives_tags, list):
        return []
    codes: list[str] = []
    seen: set[str] = set()
    for raw in additives_tags:
        if not isinstance(raw, str):
            continue
        slug = raw.split(":", 1)[-1].strip().lower()
        m = re.match(r"^e(\d{3,4}[a-z]?)$", slug)
        if not m:
            continue
        code = f"E{m.group(1)}"
        if code not in seen:
            seen.add(code)
            codes.append(code)
    return codes


def _read_nutrient_per100(
    nutriments: dict[str, object],
    off_stem: str,
    serving_qty: Decimal | None,
) -> Decimal | None:
    direct = _read_nonneg_decimal(nutriments.get(f"{off_stem}_100g"))
    if direct is not None:
        return direct
    if serving_qty is not None and serving_qty > 0:
        per_serving = _read_nonneg_decimal(nutriments.get(f"{off_stem}_serving"))
        if per_serving is not None:
            return (per_serving * Decimal("100")) / serving_qty
    return None


def _within_bound(
    val: Decimal | None,
    *,
    max_val: Decimal,
    allow_zero: bool = True,
) -> Decimal | None:
    if val is None or not val.is_finite() or val < 0 or val > max_val:
        return None
    if not allow_zero and val == 0:
        return None
    return val


def _extract_energy_kcal(
    nutriments: dict[str, object],
    serving_qty: Decimal | None,
) -> Decimal | None:
    kcal = _within_bound(
        _read_nutrient_per100(nutriments, "energy-kcal", serving_qty),
        max_val=Decimal("950"),
    )
    if kcal is not None:
        return kcal

    kj = _read_nutrient_per100(nutriments, "energy-kj", serving_qty)
    if kj is None and str(nutriments.get("energy_unit") or "").strip().lower() == "kj":
        kj = _read_nutrient_per100(nutriments, "energy", serving_qty)
    if kj is not None:
        converted = kj / Decimal("4.184")
        return _within_bound(converted, max_val=Decimal("950"))
    return None


def _scaled_nutrient(
    nutriments: dict[str, object],
    off_stem: str,
    mult: Decimal,
    max_val: Decimal,
    serving_qty: Decimal | None,
    *,
    allow_zero: bool = True,
) -> Decimal | None:
    raw_val = _read_nutrient_per100(nutriments, off_stem, serving_qty)
    if raw_val is None:
        return None
    return _within_bound(raw_val * mult, max_val=max_val, allow_zero=allow_zero)


def _extract_sodium_mg(
    nutriments: dict[str, object],
    serving_qty: Decimal | None,
) -> Decimal | None:
    sodium_g = _read_nutrient_per100(nutriments, "sodium", serving_qty)
    if sodium_g is not None:
        sodium_mg = _within_bound(sodium_g * Decimal("1000"), max_val=Decimal("40000"))
        if sodium_mg is not None:
            return sodium_mg
    # Only convert from salt_100g / salt_serving when sodium is absent or invalid.
    salt_g = _read_nutrient_per100(nutriments, "salt", serving_qty)
    if salt_g is not None:
        return _within_bound(salt_g * Decimal("400"), max_val=Decimal("40000"))
    return None


def lookup_openfoodfacts_live(
    gtin14: str,
    market: str = "VN",
    *,
    transport: httpx.BaseTransport | None = None,
    force_enable: bool = False,
) -> Lookup | None:
    """Query OpenFoodFacts v2 as a safe `needs_verification` fallback when DB returns not_found."""
    if not force_enable and not is_off_live_enabled():
        return None

    code = gtin14[1:] if len(gtin14) == 14 and gtin14.startswith("0") else gtin14
    url = OFF_PRODUCT_API.format(code=code)
    timeout = httpx.Timeout(connect=2.0, read=3.0, write=2.0, pool=2.0)

    try:
        with httpx.Client(
            timeout=timeout,
            transport=transport,
            follow_redirects=True,
            headers={"User-Agent": "NutriGuardAI/0.1 (SmartFood-RAG)"},
        ) as client:
            resp = client.get(url, params={"fields": OFF_FIELDS})
        if resp.status_code != 200:
            return None
        payload = resp.json()
    except (httpx.HTTPError, ValueError):
        return None

    if not isinstance(payload, dict) or payload.get("status") != 1:
        return None
    raw_prod = payload.get("product")
    if not isinstance(raw_prod, dict):
        return None

    name = str(
        raw_prod.get("product_name_vi")
        or raw_prod.get("product_name")
        or raw_prod.get("product_name_en")
        or raw_prod.get("generic_name")
        or ""
    ).strip()
    if not name:
        name = f"Sản phẩm mã {code}"
    brand = str(raw_prod.get("brands") or "Nguồn cộng đồng OpenFoodFacts").split(",")[0].strip()

    pack = str(raw_prod.get("quantity") or "").strip()
    if not pack and raw_prod.get("product_quantity"):
        pq_unit = str(raw_prod.get("product_quantity_unit") or "g").strip()
        pack = f"{raw_prod.get('product_quantity')} {pq_unit}".strip()
    if not pack and raw_prod.get("serving_size"):
        pack = str(raw_prod.get("serving_size")).strip()
    if not pack:
        pack = "Chưa ghi quy cách"

    ingredients = str(
        raw_prod.get("ingredients_text_vi")
        or raw_prod.get("ingredients_text")
        or raw_prod.get("ingredients_text_en")
        or ""
    ).strip()
    additive_codes = _extract_e_codes_from_tags(raw_prod.get("additives_tags"))
    if additive_codes:
        ing_lower = ingredients.lower()
        missing_codes = [c for c in additive_codes if c.lower() not in ing_lower]
        if missing_codes:
            addon_str = f"Phụ gia ghi nhận: {', '.join(missing_codes)}"
            ingredients = f"{ingredients}; {addon_str}".strip("; ") if ingredients else addon_str

    sq = _read_nonneg_decimal(raw_prod.get("serving_quantity"))
    sq_unit = str(raw_prod.get("serving_quantity_unit") or "").strip()
    serving_size_str = str(raw_prod.get("serving_size") or "").strip()
    if (sq is None or not sq_unit) and serving_size_str:
        m_srv = re.search(r"(\d+(?:[.,]\d+)?)\s*(ml|l|g|kg)\b", serving_size_str, re.IGNORECASE)
        if m_srv:
            parsed_srv = _read_nonneg_decimal(m_srv.group(1))
            parsed_u = m_srv.group(2).lower()
            if parsed_srv is not None and parsed_srv > 0:
                if parsed_u == "l":
                    parsed_srv *= Decimal("1000")
                    parsed_u = "ml"
                elif parsed_u == "kg":
                    parsed_srv *= Decimal("1000")
                    parsed_u = "g"
                sq = parsed_srv
                sq_unit = "mL" if parsed_u == "ml" else "g"

    portion: Basis | None = None
    if sq is not None and sq > 0 and sq_unit.lower() in {"g", "ml"}:
        portion = Basis(amount=_fmt_decimal(sq), unit="mL" if sq_unit.lower() == "ml" else "g")

    per = str(raw_prod.get("nutrition_data_per") or "").strip().lower()
    is_liquid = per == "100ml" or bool(
        re.search(r"\b\d+(?:[.,]\d+)?\s*(?:ml|l)\b", f"{pack} {name}".lower())
    )
    basis_unit = "mL" if is_liquid else "g"
    basis = Basis(
        amount="100",
        unit=basis_unit,
        display="per_100_ml" if is_liquid else "per_100_g",
    )

    nutriments = raw_prod.get("nutriments")
    if not isinstance(nutriments, dict):
        nutriments = {}

    extracted_values: dict[str, tuple[Decimal | None, str]] = {
        "energy_kcal": (_extract_energy_kcal(nutriments, sq), "kcal"),
        "sodium_mg": (_extract_sodium_mg(nutriments, sq), "mg"),
        "carbohydrate_g": (_scaled_nutrient(nutriments, "carbohydrates", Decimal("1"), Decimal("100"), sq), "g"),
        "total_sugars_g": (_scaled_nutrient(nutriments, "sugars", Decimal("1"), Decimal("100"), sq), "g"),
        "protein_g": (_scaled_nutrient(nutriments, "proteins", Decimal("1"), Decimal("100"), sq), "g"),
        "fat_g": (_scaled_nutrient(nutriments, "fat", Decimal("1"), Decimal("100"), sq), "g"),
        "saturated_fat_g": (_scaled_nutrient(nutriments, "saturated-fat", Decimal("1"), Decimal("100"), sq), "g"),
        "fiber_mg": (_scaled_nutrient(nutriments, "fiber", Decimal("1000"), Decimal("100000"), sq), "mg"),
        "cholesterol_mg": (_scaled_nutrient(nutriments, "cholesterol", Decimal("1000"), Decimal("3500"), sq), "mg"),
        # Optional trace minerals: reject obvious community g-vs-mg errors and unmeasured 0 placeholders
        "potassium_mg": (_scaled_nutrient(nutriments, "potassium", Decimal("1000"), Decimal("5000"), sq, allow_zero=False), "mg"),
        "phosphorus_mg": (_scaled_nutrient(nutriments, "phosphorus", Decimal("1000"), Decimal("5000"), sq, allow_zero=False), "mg"),
        "calcium_mg": (_scaled_nutrient(nutriments, "calcium", Decimal("1000"), Decimal("5000"), sq, allow_zero=False), "mg"),
        "magnesium_mg": (_scaled_nutrient(nutriments, "magnesium", Decimal("1000"), Decimal("2000"), sq, allow_zero=False), "mg"),
        "zinc_mcg": (_scaled_nutrient(nutriments, "zinc", Decimal("1000000"), Decimal("100000"), sq, allow_zero=False), "mcg"),
    }

    page_url = OFF_PRODUCT_URL.format(code=code)
    nutrients_map: dict[str, str | None] = {}
    fields: list[Field] = []
    evidence_list: list[Evidence] = []
    missing_fields: list[str] = []

    for field_key, (val, unit) in extracted_values.items():
        if val is None:
            nutrients_map[field_key] = None
            if field_key in {"sodium_mg", "carbohydrate_g", "total_sugars_g", "protein_g"}:
                missing_fields.append(field_key)
            continue
        scaled = _fmt_decimal(val)
        nutrients_map[field_key] = scaled
        ev = Evidence(
            source="openfoodfacts-live",
            revision=1,
            field_scope=field_key,
            locator=f"off:{code}",
            url=page_url,
        )
        evidence_list.append(ev)
        fields.append(
            Field(
                field_key=field_key,
                kind="nutrient",
                raw_text=f"{scaled} {unit}",
                value=scaled,
                unit=unit,
                basis=basis,
                status="needs_verification",
                evidence=[ev],
            )
        )

    declared_allergens = [
        *_parse_off_allergen_sources(
            raw_prod.get("allergens_tags"),
            [raw_prod.get("allergens"), raw_prod.get("allergens_from_ingredients")],
            "contains",
        ),
        *_parse_off_allergen_sources(
            raw_prod.get("traces_tags"),
            [raw_prod.get("traces")],
            "may_contain",
        ),
    ]
    if ingredients:
        ing_ev = Evidence(
            source="openfoodfacts-live",
            revision=1,
            field_scope="ingredients_text",
            locator=f"off:{code}",
            url=page_url,
        )
        evidence_list.append(ing_ev)
        fields.append(
            Field(
                field_key="ingredients_text",
                kind="ingredient",
                raw_text=ingredients,
                value=ingredients,
                unit=None,
                basis=None,
                status="needs_verification",
                evidence=[ing_ev],
            )
        )
    else:
        missing_fields.append("ingredients_text")

    img_url = str(raw_prod.get("image_front_small_url") or raw_prod.get("image_front_url") or "").strip()
    if img_url.startswith("https://") or img_url.startswith("http://"):
        evidence_list.append(
            Evidence(
                source="openfoodfacts-live",
                revision=1,
                field_scope="image_url",
                locator=f"off:{code}",
                url=img_url,
            )
        )

    if not evidence_list:
        evidence_list.append(
            Evidence(
                source="openfoodfacts-live",
                revision=1,
                field_scope="product",
                locator=f"off:{code}",
                url=page_url,
            )
        )

    product = Product(
        id=f"off-{code}",
        name=name,
        brand=brand or "OpenFoodFacts",
        variant="",
        pack=pack,
        market=market,
        gtin14=gtin14,
        status="needs_verification",
        revision=1,
        gtin13=gtin14[1:] if len(gtin14) == 14 and gtin14.startswith("0") else code,
        ingredients=ingredients,
        declared_allergens=declared_allergens,
        measure_basis=basis,
        nutrients=nutrients_map,
        portion=portion,
        provenance="openfoodfacts-live",
    )

    candidate = Candidate(
        id=product.id,
        name=product.name,
        brand=product.brand,
        variant=product.variant,
        pack=product.pack,
        market=market,
        gtin14=gtin14,
        status="needs_verification",
        revision=1,
    )

    until = (datetime.now(timezone.utc) + timedelta(hours=24)).isoformat().replace("+00:00", "Z")
    result = Lookup(
        status="needs_verification",
        market=market,
        gtin14=gtin14,
        label_version=1,
        product=product,
        candidates=[candidate],
        missing_fields=missing_fields,
        evidence=evidence_list,
        fields=fields,
        sections=[
            Section(kind="nutrition", coverage="partial" if missing_fields else "full"),
            Section(kind="ingredients", coverage="full" if ingredients else "unobserved"),
            Section(kind="allergens", coverage="partial" if declared_allergens else "unobserved"),
        ],
        etag="",
        verify_until=until,
        source_mode="api",
    )
    digest = sha256((f"off-{code}:1:" + result.model_dump_json()).encode("utf-8")).hexdigest()
    result.etag = f'W/"{digest}"'
    return result
