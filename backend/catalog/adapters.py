"""Normalize the two catalog formats without losing their original source rows."""
from collections import Counter
from decimal import Decimal
from unicodedata import normalize, combining

DEMO_UNITS = {
    "sodium_mg": ("sodium", "mg"), "carbohydrate_g": ("carbohydrate", "g"),
    "protein_g": ("protein", "g"), "potassium_mg": ("potassium", "mg"),
}


def normalize_text(text):
    folded = normalize("NFD", text.lower().replace("đ", "d"))
    return " ".join("".join(c for c in folded if not combining(c)).split())


def search_text(p):
    return normalize_text(" ".join(p[k] for k in ("brand", "name", "variant")))


def verified(p, units):
    n = p["nutrition"]
    evidence = p["label_evidence"]
    net = p["net_content"]
    return dict(
        sku=f"{p['market']}-{p['gtin']}", code=p["gtin"], revision=1,
        manufacturer=evidence["label_revision"], pack=f"{net['value']} {net['unit']}",
        net=net, basis=n["basis"], state="draft",
        locator=f"pdf_page={evidence['pdf_page']}", source=evidence["source_id"],
        nutrients=[(k, units[k], v) for k, v in n["values"].items()] +
                  [(k, units[k], None) for k in n["unlisted_for_mvp"]],
        ingredients=p["ingredients_summary_vi"],
        allergens=None if p.get("allergen_observations") is None else [
                   (a["id"], a["status"], a["evidence_vi"], a)
                   for a in p["allergen_observations"]],
    )


def demo(p, index):
    basis = p["measure_basis"]
    if p["gtin14"] != p["gtin13"].zfill(14):
        raise ValueError("GTIN mismatch")
    return dict(
        sku=p["id"], code=p["gtin13"], revision=p["revision"], manufacturer=None,
        pack=p["pack"], net={}, state=p["status"], source=p["provenance"],
        locator=f"/products/{index}",
        basis={"value": basis["amount"], "unit": basis["unit"],
               **({"display": basis["display"]} if "display" in basis else {}),
               "kind": "per_serving" if "display" in basis else
                       ("per_100_ml" if basis["unit"] == "mL" else "per_100_g")},
        nutrients=[(*DEMO_UNITS[k], v) for k, v in p["nutrients"].items()],
        ingredients=[p["ingredients"]] if p.get("ingredients") else [],
        allergens=None if p.get("declared_allergens") is None else [
            (a["id"], a["type"], a["text"], a) for a in p["declared_allergens"]],
    )


def insert_id(cur, sql, *args):
    cur.execute(sql, args)
    return cur.fetchone()[0]


def write_label(cur, row_id, source_id, p, item, *, new_product=True):
    from psycopg2.extras import Json

    sku, code, basis = item["sku"], item["code"], item["basis"]
    if new_product:
        cur.execute("INSERT INTO catalog.product(product_id,market) VALUES (%s,%s)", (sku, p["market"]))
    label = insert_id(cur, """
        INSERT INTO catalog.label(product_id,revision,manufacturer_revision,brand,name,variant,
            pack_text,net_amount,net_unit,search_text,origin_row,details)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING label_id""",
        sku, item["revision"], item["manufacturer"], p["brand"], p["name"], p["variant"],
        item["pack"], item["net"].get("value"), item["net"].get("unit"), search_text(p),
        row_id, Json({"basis": basis, "status": item["state"], "portion": p.get("portion"),
                      "category": p.get("category"), "label_evidence": p.get("label_evidence"),
                      **item.get("extra", {}),
                      **{k: p[k] for k in ("density", "missing_knowledge", "precautionary_statement",
                                           "market_listing_url") if k in p}}))
    cur.execute("""INSERT INTO catalog.code(product_id,gtin,raw_code,symbology,source_id,label_id)
                   VALUES (%s,%s,%s,%s,%s,%s)""", (sku, code.zfill(14), code,
                   {8:"EAN-8",12:"UPC-A",13:"EAN-13",14:"GTIN-14"}[len(code)], source_id, label))

    def section(kind, coverage):
        return insert_id(cur, """INSERT INTO catalog.section(label_id,kind,coverage)
            VALUES (%s,%s,%s) RETURNING section_id""", label, kind, coverage)

    def field(kind, key, raw, unit=None, observation=None, occurrence=1, details=None):
        nutrient = kind == "nutrient"
        status = "label_verified" if item["manufacturer"] else "catalog_verified"
        if nutrient:
            status = item.get("statuses", {}).get(key, status)
        fid = insert_id(cur, """
            INSERT INTO catalog.field(section_id,field_key,kind,raw_text,amount,unit,basis_amount,
                basis_unit,observation,occurrence,status)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING field_id""",
            sid, key, kind, raw, Decimal(raw) if nutrient and raw is not None else None,
            unit, basis["value"] if nutrient else None, basis["unit"] if nutrient else None,
            observation, occurrence, "missing" if raw is None else status)
        cur.execute("""INSERT INTO catalog.field_evidence(field_id,source_id,locator,details)
                       VALUES (%s,%s,%s,%s)""",
                    (fid, source_id, item["locator"], Json({**(details or {"key": key}),
                                                           **item.get("location", {})})))

    missing = any(v is None for _, _, v in item["nutrients"])
    sid = section("nutrition", "partial" if missing else "full")
    for key, unit, value in item["nutrients"]:
        field("nutrient", key, value, unit)
    sid = section("ingredients", "partial" if item["ingredients"] else "unobserved")
    for i, ingredient in enumerate(item["ingredients"], 1):
        field("ingredient", "ingredient", ingredient, occurrence=i)
    allergens = item["allergens"]
    # An observed label cannot establish absence of undeclared allergens.
    sid = section("allergens", "unobserved" if allergens is None else "partial")
    occurrences = Counter()
    for key, obs, text, details in allergens or ():
        occurrences[key] += 1
        field("allergen", key, text, observation=obs, occurrence=occurrences[key], details=details)
    return label
