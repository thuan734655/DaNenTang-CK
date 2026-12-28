"""Validated snapshots for the CAT-04 authoring API."""
from datetime import datetime, timezone
from decimal import Decimal
from pydantic import AwareDatetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]
Key = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_-]{0,63}$")]
Amount = Annotated[str, StringConstraints(pattern=r"^[0-9]{1,10}(\.[0-9]{1,8})?$")]
Status = Literal["draft", "discarded", "published", "needs_verification", "withdrawn", "replaced"]
UNITS = {
    "energy": "kcal", "protein": "g", "fat": "g", "saturated_fat": "g",
    "cholesterol": "mg", "carbohydrate": "g", "total_sugars": "g", "fiber": "mg",
    "sodium": "mg", "calcium": "mg", "zinc": "mcg", "magnesium": "mg",
    "vitamin_a": "IU", "vitamin_d3": "IU", "vitamin_b6": "mcg", "vitamin_b9": "mcg",
    "vitamin_b12": "mcg", "potassium": "mg", "phosphorus": "mg",
}


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Nutrient(Payload):
    key: Key
    amount: Amount | None
    unit: str
    status: Literal["catalog_verified", "reconciled", "label_verified", "unverified", "conflict", "missing"]

    @model_validator(mode="after")
    def valid(self):
        if UNITS.get(self.key) != self.unit:
            raise ValueError("Chất dinh dưỡng hoặc đơn vị không hợp lệ.")
        if (self.amount is None) != (self.status == "missing"):
            raise ValueError("Chỉ trường thiếu được để trống giá trị.")
        return self


class Declaration(Payload):
    key: Key
    observation: Literal["contains", "may_contain", "no_label_evidence"]
    text: Text


class Reason(Payload):
    reason: Text
    expected_revision: int = Field(strict=True, ge=1)


class Draft(Payload):
    reason: Text
    expected_revision: int = Field(strict=True, ge=0)
    gtin: str = Field(pattern=r"^([0-9]{8}|[0-9]{12,14})$")
    name: Text
    brand: Text
    variant: Text
    pack: Text
    manufacturer_revision: Text | None = None
    basis_amount: Amount
    basis_unit: Literal["g", "mL"]
    basis_kind: Literal["per_100_g", "per_100_ml", "per_package", "per_serving"]
    display: Text | None = None
    source_url: str = Field(max_length=2048)
    issuer: Text
    page: int = Field(strict=True, ge=1, le=100000)
    area: Text
    sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    confirm_same_document: bool = Field(default=False, strict=True)
    nutrients: list[Nutrient] = Field(min_length=1, max_length=50)
    ingredients: list[Text] = Field(max_length=200)
    allergens: list[Declaration] = Field(max_length=100)

    @field_validator("gtin")
    @classmethod
    def checksum(cls, code):
        if not int(code) or sum(int(n)*(3 if i%2==0 else 1) for i,n in enumerate(code.zfill(14)))%10:
            raise ValueError("Mã GTIN sai chữ số kiểm tra.")
        return code

    @field_validator("source_url")
    @classmethod
    def source(cls, url):
        if any(c.isspace() or not c.isprintable() for c in url):
            raise ValueError("Đường dẫn PDF không hợp lệ.")
        try:
            parsed = urlsplit(url)
            _ = parsed.port
        except ValueError:
            raise ValueError("Đường dẫn PDF không hợp lệ.") from None
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Cần đường dẫn HTTPS tới tài liệu nguồn.")
        return url

    @model_validator(mode="after")
    def validate_basis(self):
        unit = {"per_100_g": "g", "per_100_ml": "mL"}.get(self.basis_kind)
        if Decimal(self.basis_amount) <= 0 or (unit and (
                self.basis_unit != unit or Decimal(self.basis_amount) != 100)):
            raise ValueError("Lượng và đơn vị phải khớp cơ sở dinh dưỡng.")
        for rows in (self.nutrients, self.allergens):
            if len({r.key for r in rows}) != len(rows):
                raise ValueError("Không nhập trùng chất dinh dưỡng hoặc dị nguyên.")
        return self


class NewProduct(Draft):
    product_id: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$")
    market: str = Field(pattern=r"^[A-Z]{2}$")
    expected_revision: Literal[0]

    @field_validator("expected_revision", mode="before")
    @classmethod
    def strict_initial_revision(cls, value):
        if type(value) is not int:
            raise ValueError("Phiên bản ban đầu phải là số nguyên 0.")
        return value


class Summary(BaseModel):
    product_id: str
    market: str
    label_id: int
    revision: int
    status: Status
    name: str
    brand: str
    variant: str
    pack: str
    gtin: str
    gtin14: str


class Page(BaseModel):
    items: list[Summary]
    next_cursor: str | None


class FieldSource(BaseModel):
    source: str
    url: str
    locator: str
    details: dict


class LabelField(BaseModel):
    kind: str
    key: str
    amount: str | None
    unit: str | None
    status: str
    text: str | None
    observation: str | None
    basis_amount: str | None
    basis_unit: str | None
    evidence: list[FieldSource] | None


DatabaseId = Annotated[int, Field(strict=True, gt=0, le=2**63-1)]


class Decision(Reason):
    fingerprint: str = Field(pattern="^[0-9a-f]{64}$")
    expected_publication_id: DatabaseId | None

    @field_validator("reason")
    @classmethod
    def validate_reason(cls, value: str) -> str:
        if "\x00" in value:
            raise ValueError("Lý do không được chứa ký tự NUL.")
        return value


class Review(Decision):
    verdict: Literal["approved", "needs_verification"]
    verify_until: AwareDatetime | None = None

    @field_validator("verify_until", mode="before")
    @classmethod
    def require_iso_deadline(cls, value: object) -> object:
        # AwareDatetime also accepts Unix seconds and milliseconds by default.
        if value is not None and (not isinstance(value, str) or "T" not in value.upper()):
            raise ValueError("Hạn xác minh phải là chuỗi ISO 8601 có múi giờ.")
        return value

    @field_validator("verify_until")
    @classmethod
    def validate_utc_range(cls, value: datetime | None) -> datetime | None:
        if value is not None:
            try:
                value.astimezone(timezone.utc)
            except (OverflowError, ValueError) as exc:
                raise ValueError("Hạn xác minh vượt phạm vi ngày giờ hợp lệ khi đổi sang UTC.") from exc
        # Preserve the submitted offset for existing idempotency receipts.
        return value


class Withdrawal(Decision):
    expected_publication_id: DatabaseId
    label_id: DatabaseId


class Publication(BaseModel):
    publication_id: int
    label_id: int
    state: Literal["published", "needs_verification", "withdrawn"]
    fingerprint: str
    request_id: str | None


class DecisionRecord(Publication):
    changed_at: datetime
    verify_until: datetime
    actor: str
    reason: str


class Snapshot(Summary):
    fingerprint: str
    decisions: list[DecisionRecord]
    discard_reason: str | None
    source_id: str
    source_url: str
    issuer: str
    sha256: str | None
    manufacturer_revision: str | None
    details: dict
    fields: list[LabelField]


class History(BaseModel):
    publication_id: int | None
    versions: list[Snapshot]


class Saved(BaseModel):
    product_id: str
    label_id: int
    revision: int
    status: Literal["draft", "discarded"]
    created_by: str
