"""Export admin routes OpenAPI schema for TypeScript client generation."""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.openapi.utils import get_openapi

from backend.admin import admin_router

schema = get_openapi(
    title="NutriGuard Admin",
    version="1",
    routes=[*admin_router.routes],
)
Path(__file__).with_name("openapi.json").write_text(
    json.dumps(schema, indent=2),
    encoding="utf8",
)
