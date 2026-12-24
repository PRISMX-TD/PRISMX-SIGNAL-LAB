"""路由和共用小函数 / router and shared helpers"""
from fastapi import APIRouter

from app.services.pagination import resolve_range_or_422


router = APIRouter(prefix="/admin", tags=["admin"])

# 分页常量与范围解析都搬去了 services/pagination.py（理由见那个模块的开头）。
# 这里保留同名别名，本文件几十处调用点不动——与下面 _log_change 的处理一致。
# Both moved to services/pagination.py (see its docstring); same-named aliases
# keep this file's call sites untouched, exactly like _log_change below.
_resolve_range_or_422 = resolve_range_or_422
