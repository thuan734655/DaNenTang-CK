"""Public read-only catalog endpoints."""
import re
from contextlib import closing, contextmanager
from typing import Annotated, ContextManager

import psycopg2
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from psycopg2.extras import RealDictCursor

from . import service
from .adapters import normalize_text
from .models import Lookup, Search

router = APIRouter(prefix="/v1/catalog", tags=["Catalog"])
Market = Annotated[str, Query(pattern="^[A-Z]{2}$")]
Conditional = Annotated[str | None, Header(alias="If-None-Match")]


@contextmanager
def open_cursor(dsn):
    if not dsn:
        raise HTTPException(503, "Catalog database not configured")
    try:
        with closing(psycopg2.connect(dsn, connect_timeout=5)) as conn:
            conn.set_session(readonly=True, isolation_level="REPEATABLE READ")
            with conn.cursor(cursor_factory=RealDictCursor) as cur:
                yield cur
    except psycopg2.OperationalError as exc:
        raise HTTPException(503, "Catalog database unavailable") from exc


def database(request: Request):
    return open_cursor(request.app.state.identity_settings.database_dsn)


Cursor = Annotated[ContextManager[RealDictCursor], Depends(database)]


def respond(result, response, condition):
    if not result.etag:
        response.headers["Cache-Control"] = "no-store"
        return result
    headers = {"ETag": result.etag, "X-Verify-Until": result.verify_until,
               "Cache-Control": "no-cache"}
    tags = {t.strip().removeprefix("W/") for t in (condition or "").split(",")}
    if "*" in tags or result.etag.removeprefix("W/") in tags:
        return Response(status_code=304, headers=headers)
    response.headers.update(headers)
    return result


@router.get("/products/by-code/{gtin14}", response_model=Lookup, responses={304: {}})
def by_code(gtin14: str, response: Response, cur: Cursor, market: Market = "VN",
            if_none_match: Conditional = None):
    if not re.fullmatch("[0-9]{14}", gtin14) or sum(
        int(n) * (1 if i % 2 else 3) for i, n in enumerate(gtin14)
    ) % 10:
        return JSONResponse(status_code=422, content={"code": "INVALID_CODE_422",
                            "message": "GTIN-14 sai định dạng hoặc chữ số kiểm tra."})
    with cur as cursor:
        return respond(service.lookup(cursor, market, code=gtin14), response, if_none_match)


@router.get("/products/{product_id}", response_model=Lookup, responses={304: {}})
def by_id(product_id: str, response: Response, cur: Cursor, market: Market = "VN",
          if_none_match: Conditional = None, revision: Annotated[int | None, Query(ge=1)] = None):
    with cur as cursor:
        result = service.lookup(cursor, market, sku=product_id)
    if revision is not None and result.label_version not in (None, revision):
        return JSONResponse(
            status_code=409, headers={"Cache-Control": "no-store"},
            content={"code": "VERSION_CONFLICT",
                     "message": "Phiên bản nhãn đã thay đổi. Vui lòng tải lại."})
    return respond(result, response, if_none_match)


@router.get("/search", response_model=Search)
def search(cur: Cursor, q: Annotated[str, Query(min_length=1, max_length=160)],
           market: Market = "VN", limit: Annotated[int, Query(ge=1, le=50)] = 5):
    term = normalize_text(q.strip())
    with cur as cursor:
        return service.search(cursor, term, market, limit) if term else Search(candidates=[])
