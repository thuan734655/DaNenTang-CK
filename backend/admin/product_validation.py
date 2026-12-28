"""Vietnamese validation responses scoped to the product routes."""
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute

LABELS = {
    "basis_amount": "lượng cơ sở dinh dưỡng", "basis_unit": "đơn vị cơ sở",
    "basis_kind": "loại cơ sở dinh dưỡng", "display": "mô tả khẩu phần",
    "gtin": "mã GTIN", "market": "thị trường", "product_id": "mã SKU",
    "name": "tên sản phẩm", "brand": "thương hiệu", "variant": "biến thể",
    "pack": "bao gói", "manufacturer_revision": "mã nhãn hãng",
    "reason": "lý do", "expected_revision": "phiên bản dự kiến",
    "fingerprint": "SHA-256 của nhãn", "expected_publication_id": "lần công bố dự kiến",
    "verdict": "quyết định duyệt", "verify_until": "hạn xác minh", "label_id": "mã nhãn",
    "source_url": "đường dẫn PDF", "issuer": "đơn vị phát hành",
    "page": "trang PDF", "area": "vùng trên trang", "sha256": "mã SHA-256",
    "nutrients": "chất dinh dưỡng", "allergens": "dị nguyên", "ingredients": "thành phần",
    "amount": "giá trị", "status": "trạng thái", "unit": "đơn vị",
    "observation": "khai báo", "key": "mã", "text": "nội dung nhãn",
    "limit": "số dòng", "cursor": "vị trí trang", "q": "từ khóa",
}


def localize(error):
    loc = error["loc"]
    name = LABELS.get(loc[-1], "thông tin nhãn")
    prefix = ""
    if len(loc) >= 3 and isinstance(loc[2], int):
        prefix = f"{LABELS.get(loc[1], 'mục').capitalize()} dòng {loc[2]+1} · "
    kind = error["type"]
    if kind in ("missing", "string_too_short", "too_short"):
        msg = f"Vui lòng nhập {name}."
    elif kind == "value_error" and error["msg"].startswith("Value error, "):
        msg = error["msg"].removeprefix("Value error, ")
        if msg.startswith(("Invalid", "Port ", "unknown")):
            msg = f"{name.capitalize()} không hợp lệ."
    elif kind == "extra_forbidden":
        msg = "Không được gửi trường này."
    elif loc[-1] == "gtin":
        msg = "GTIN phải gồm 8, 12, 13 hoặc 14 chữ số."
    else:
        msg = name[0].upper() + name[1:] + " không hợp lệ."
    return {"loc": loc, "msg": prefix + msg, "type": kind}


class ProductRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def localized(request):
            try:
                return await handle(request)
            except RequestValidationError as exc:
                return JSONResponse(status_code=422, content={
                    "detail": [localize(error) for error in exc.errors()]
                })

        return localized
