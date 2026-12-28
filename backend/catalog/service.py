"""Queries run in a single read-only snapshot per request."""
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
import re

from .models import Basis, Candidate, Evidence, Field, Lookup, Product, Search, Section

COLUMNS = """
    l.product_id AS id, l.name, l.brand, l.variant, l.pack_text AS pack,
    c.market, c.gtin AS gtin14, l.revision, l.label_id, l.details,
    l.publication_id, l.verify_until, v.basis_display,
    (l.verify_until <= now() OR l.state='needs_verification') AS stale_label,
    CASE WHEN l.verify_until <= now() OR v.pending_fields
         THEN 'needs_verification' ELSE l.state END AS status
"""
VISIBLE = """
    FROM catalog.current_label l JOIN catalog.current_code c USING (label_id,product_id)
    JOIN catalog.current_verification v USING (label_id)
"""
STATUS = {"catalog_verified": "verified_catalog", "label_verified": "verified_label",
          "reconciled": "reconciled", "unverified": "needs_verification",
          "conflict": "conflicting", "missing": "missing"}


def search(cur, query, market, limit):
    # Use the same tokens for "750ml" and "750 ml", without splitting brand names.
    query = re.sub(r"\b(\d+(?:[.,]\d+)?)(ml|l|kg|mg|g)\b", r"\1 \2", query)
    # Select one code per SKU before applying the top-k limit.
    cur.execute(rf"""
        WITH q AS (SELECT %s::text AS term, plainto_tsquery('simple',%s) AS ts),
        matches AS (
            SELECT DISTINCT ON (l.product_id) {COLUMNS},
                   CASE WHEN q.term IN (n.name,n.brand,n.variant) THEN 3
                        WHEN n.prefix THEN 2
                        WHEN l.search_vector @@ q.ts THEN 1 ELSE 0 END AS priority,
                   strpos(' '||q.term||' ', ' '||regexp_replace(catalog.fold_vi(l.pack_text),
                       '(\d)\s*(ml|l|kg|mg|g)\M', '\1 \2', 'g')||' ') > 0 AS exact_pack,
                   ts_rank_cd(l.search_vector,q.ts) AS rank,
                   word_similarity(q.term,l.search_text) AS fuzzy
            {VISIBLE} CROSS JOIN q
            CROSS JOIN LATERAL (
                SELECT catalog.fold_vi(l.name) AS name, catalog.fold_vi(l.brand) AS brand,
                       catalog.fold_vi(l.variant) AS variant,
                       starts_with(catalog.fold_vi(l.name),q.term)
                       OR starts_with(catalog.fold_vi(l.brand),q.term)
                       OR starts_with(catalog.fold_vi(l.variant),q.term) AS prefix
            ) n
            WHERE c.market=%s AND (n.prefix OR l.search_vector @@ q.ts OR q.term <%% l.search_text
                                  OR similarity(q.term,l.search_text) >= 0.25)
            ORDER BY l.product_id,c.gtin
        )
        SELECT * FROM matches ORDER BY priority DESC, exact_pack DESC NULLS LAST,
            rank DESC, fuzzy DESC, id LIMIT %s
    """, (query, query, market, limit))
    return Search(candidates=[Candidate(**r) for r in cur])


def read_fields(cur, label):
    cur.execute("""SELECT * FROM catalog.current_field WHERE label_id=%s
                   ORDER BY field_id,external_id,locator""", (label["label_id"],))
    fields = {}
    for r in cur:
        key = r["field_key"]
        kind = r["kind"]
        if kind == "nutrient" and r["unit"]:
            key += "_" + r["unit"].lower()
        if r["field_id"] not in fields:
            status = STATUS[r["status"]]
            if label["stale_label"] and status in VERIFIED:
                status = "needs_verification"
            fields[r["field_id"]] = Field(
                field_key=key, kind=kind if kind in ("ingredient", "allergen", "nutrient") else "meta",
                raw_text=r["raw_text"], unit=r["unit"], status=status, evidence=[],
                value=r["amount"] if kind == "nutrient" else r["observation"] or r["raw_text"],
                basis=Basis(amount=r["basis_amount"], unit=r["basis_unit"]) if r["basis_unit"] else None)
        if r["external_id"]:
            loc = r["locator"]
            page = loc.removeprefix("pdf_page=")
            fields[r["field_id"]].evidence.append(Evidence(
                source=r["external_id"], revision=label["revision"], field_scope=key,
                locator=loc, page=int(page) if loc.startswith("pdf_page=") and page.isdecimal() else None,
                url=r["uri"] if r["uri"].startswith(("https://", "http://")) else None))
    return list(fields.values())


VERIFIED = {"verified_label", "verified_catalog", "reconciled"}


def same_basis(left, right):
    return (left is not None and left.unit == right.unit
            and Decimal(left.amount) == Decimal(right.amount))


def populate(result, label, fields):
    result.fields = fields
    result.evidence = [e for f in fields for e in f.evidence]
    missing = {f.field_key: None for f in fields if f.status not in VERIFIED}
    result.label_version = label["revision"]
    raw = label["details"].get("basis", {})
    # A pending field cannot override the basis declared on the label.
    basis = Basis(amount=raw["value"], unit=raw["unit"]) if raw else next(
        (f.basis for f in fields if f.kind == "nutrient" and f.basis and f.status in VERIFIED), None)
    if not basis:
        result.status = "needs_verification"
        result.missing_fields = [*missing, "measure_basis"]
        result.candidates = [Candidate(**label).model_copy(update={"status": "needs_verification"})]
        return
    basis = basis.model_copy(update={"display": label.get("basis_display") or raw.get("kind")})
    nutrients = {}
    pending = any(f.status in ("needs_verification", "conflicting") for f in fields)
    for field in fields:
        if field.kind != "nutrient":
            continue
        key = field.field_key
        compatible = same_basis(field.basis, basis)
        if not compatible or field.value is None or field.status not in VERIFIED:
            missing[key] = None
            if field.status in VERIFIED:
                pending = True
        nutrients[key] = None if key in missing else field.value
    result.missing_fields = list(missing)
    candidate = Candidate(**label)
    if pending:
        result.status = candidate.status = "needs_verification"
    result.product = Product(
        **candidate.model_dump(),
        gtin13=label["gtin14"][1:] if label["gtin14"].startswith("0") else "",
        measure_basis=basis, portion=label["details"].get("portion"),
        density=label["details"].get("density"),
        missing_knowledge=label["details"].get("missing_knowledge", []),
        ingredients=", ".join(f.raw_text for f in fields
                              if f.kind == "ingredient" and f.status in VERIFIED and f.raw_text),
        nutrients=nutrients,
        declared_allergens=[dict(id=f.field_key, type=f.value, text=f.raw_text or "")
                            for f in fields if f.kind == "allergen" and f.status in VERIFIED
                            and f.value in ("contains", "may_contain")],
        provenance=result.evidence[0].source if result.evidence else "")


def lookup(cur, market, *, code=None, sku=None):
    predicate = "c.gtin=%s" if code else "l.product_id=%s"
    cur.execute(f"""SELECT {COLUMNS} {VISIBLE} WHERE c.market=%s AND {predicate}
                    ORDER BY l.product_id,c.gtin""", (market, code or sku))
    rows = cur.fetchall()
    if sku:
        rows = rows[:1]
    until = min((r["verify_until"] for r in rows), default=datetime.now(timezone.utc))
    result = Lookup(market=market, gtin14=code or (rows[0]["gtin14"] if rows else ""),
                    status="not_found", verify_until=until.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"))
    if len(rows) > 1:
        result.status = "ambiguous"
        result.candidates = [Candidate(**r) for r in rows]
    elif rows:
        label = rows[0]
        cur.execute("SELECT kind,coverage FROM catalog.current_section WHERE label_id=%s ORDER BY kind",
                    (label["label_id"],))
        result.sections = [Section(**r) for r in cur]
        result.status = "found" if label["status"] == "published" else "needs_verification"
        populate(result, label, read_fields(cur, label))
    if rows:
        versions = ",".join(str(r["publication_id"]) for r in rows)
        digest = sha256((versions + result.model_dump_json()).encode()).hexdigest()
        result.etag = f'W/"{digest}"'
    return result
