"""Public catalog v1, shared with mobile/src/app/contracts.ts."""
from typing import Literal

from pydantic import BaseModel


class Candidate(BaseModel):
    id: str
    name: str
    brand: str
    variant: str
    pack: str
    market: str
    gtin14: str
    status: Literal["published", "needs_verification"]
    revision: int


class Search(BaseModel):
    candidates: list[Candidate]


class Basis(BaseModel):
    amount: str
    unit: str
    display: str | None = None


class Allergen(BaseModel):
    id: str
    type: Literal["contains", "may_contain"]
    text: str


class Product(Candidate):
    gtin13: str
    ingredients: str
    declared_allergens: list[Allergen]
    measure_basis: Basis
    nutrients: dict[str, str | None]
    density: str | None = None
    missing_knowledge: list[str] = []
    portion: Basis | None = None
    provenance: str


class Evidence(BaseModel):
    source: str
    revision: int
    field_scope: str
    locator: str
    page: int | None = None
    url: str | None = None


class Field(BaseModel):
    field_key: str
    kind: Literal["nutrient", "ingredient", "allergen", "meta"]
    raw_text: str | None
    value: str | None
    unit: str | None
    basis: Basis | None
    status: Literal["verified_catalog", "verified_label", "reconciled",
                    "needs_verification", "conflicting", "missing"]
    evidence: list[Evidence]


class Section(BaseModel):
    kind: str
    coverage: Literal["full", "partial", "unobserved"]


class Lookup(BaseModel):
    status: Literal["found", "ambiguous", "needs_verification", "not_found"]
    market: str
    gtin14: str
    label_version: int | None = None
    product: Product | None = None
    candidates: list[Candidate] = []
    missing_fields: list[str] = []
    evidence: list[Evidence] = []
    fields: list[Field] = []
    sections: list[Section] = []
    etag: str = ""
    verify_until: str
    source_mode: Literal["api"] = "api"
