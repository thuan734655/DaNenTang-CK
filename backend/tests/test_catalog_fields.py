"""CAT-02 response invariants, also run without PostgreSQL."""
import pytest

from backend.catalog.models import Basis, Field, Lookup
from backend.catalog.service import populate


@pytest.mark.parametrize("status,amount,unit,expected", [
    ("verified_catalog", "100.0", "g", "120"),
    ("verified_label", "100", "mL", None),
    ("reconciled", "25", "g", None),
    ("needs_verification", "100", "g", None),
    ("conflicting", "100", "g", None),
    ("missing", "100", "g", None),
])
def test_nutrient_projection(status, amount, unit, expected):
    label = dict(id="test", status="published", brand="test", name="sample", variant="v",
                 market="VN", gtin14="02000000000015", revision=1, pack="100 g",
                 details={"basis": {"value": "100", "unit": "g"}})
    result = Lookup(status="found", gtin14=label["gtin14"], market="VN", verify_until="2026-12-01T00:00:00Z")
    value = None if status == "missing" else "120"
    sodium = Field(field_key="sodium_mg", kind="nutrient", raw_text=value, value=value,
                   basis=Basis(amount=amount, unit=unit), unit="mg", status=status, evidence=[])
    protein = Field(field_key="protein_g", kind="nutrient", raw_text="0", value="0",
                    basis=Basis(amount="100", unit="g"), unit="g", status="verified_label", evidence=[])
    populate(result, label, [sodium, protein])
    assert result.product.nutrients == {"sodium_mg": expected, "protein_g": "0"}
    assert result.missing_fields == (["sodium_mg"] if expected is None else [])
    pending = status != "missing" and expected is None
    assert result.status == ("needs_verification" if pending else "found")
    assert result.product.status == ("needs_verification" if pending else "published")
    assert result.fields[0].value == value


@pytest.mark.parametrize("status", ["needs_verification", "conflicting"])
def test_pending_declarations_stay_in_fields_only(status):
    label = dict(id="test", status="published", brand="test", name="sample", variant="v",
                 market="VN", gtin14="02000000000015", revision=1, pack="100 mL",
                 details={"basis": {"value": "100", "unit": "mL"}, "density": "1.05"})
    result = Lookup(status="found", gtin14=label["gtin14"], market="VN", verify_until="2026-12-01T00:00:00Z")
    fields = [Field(field_key=key, kind=kind, raw_text=key, value=value, status=state,
                    unit=None, basis=None, evidence=[])
              for kind, key, value, state in [
                  ("ingredient", "oats", "oats", "verified_label"),
                  ("ingredient", "sugar", "sugar", status),
                  ("allergen", "milk", "contains", "verified_catalog"),
                  ("allergen", "soy", "may_contain", status)]]
    populate(result, label, fields)
    assert result.status == "needs_verification"
    assert result.product.density == "1.05"
    assert result.product.ingredients == "oats"
    assert [a.id for a in result.product.declared_allergens] == ["milk"]
    assert result.fields == fields
    assert result.missing_fields == ["sugar", "soy"]
