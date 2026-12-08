"""FastAPI authentication and authorization dependencies for qn-api."""

from typing import Optional
import jwt
from fastapi import Depends, HTTPException, Request

from api.auth import get_user_db, verify_qncp_or_fabric_token
from common.config import Config


def extract_request_token(request: Request) -> Optional[str]:
    """Extract Bearer token from Authorization header or 'access_token' cookie."""
    auth_header = request.headers.get("Authorization") or request.headers.get("authorization")
    if auth_header:
        parts = auth_header.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            tok = parts[1].strip()
            if tok:
                return tok

    cookie_tok = request.cookies.get("access_token")
    if cookie_tok:
        tok = cookie_tok.strip()
        if tok.lower().startswith("bearer "):
            tok = tok.split(None, 1)[1].strip()
        if tok:
            return tok
    return None


def resolve_user_from_token(token: str, config: Optional[Config] = None) -> dict:
    """Validate token against local QNCP JWT or FABRIC id_token and return user dict."""
    cfg = config or Config()
    try:
        db = get_user_db(cfg)
    except Exception:
        db = None

    try:
        return verify_qncp_or_fabric_token(token, config=cfg, db=db)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except (jwt.PyJWTError, ValueError) as exc:
        raise HTTPException(
            status_code=401,
            detail=str(exc),
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc


async def require_user(request: Request) -> dict:
    """Dependency enforcing authenticated user (or portal X-Fabric-User-* headers if CHECK_FABRIC_TOKEN=false)."""
    token = extract_request_token(request)
    if token:
        return resolve_user_from_token(token)

    cfg = Config()
    if not cfg.check_fabric_token:
        uid = request.headers.get("X-Fabric-User-Uuid") or "anonymous-fabric"
        uname = request.headers.get("X-Fabric-User-Name") or uid
        return {
            "username": uid,
            "uuid": uid,
            "name": uname,
            "email": "",
            "role": "user",
            "auth_provider": "fabric_portal_headers",
            "verified": False,
        }

    raise HTTPException(
        status_code=401,
        detail="Not authenticated",
        headers={"WWW-Authenticate": "Bearer"},
    )


def format_caller(user: dict) -> dict:
    """Return normalized caller identity matching FABRIC Marketplace caller() schema."""
    uid = user.get("uuid") or user.get("fabric_uuid") or user.get("username")
    return {
        "uuid": uid,
        "username": user.get("username"),
        "name": user.get("name") or user.get("username"),
        "role": user.get("role", "user"),
        "verified": bool(user.get("verified", True)),
    }


async def require_admin(user: dict = Depends(require_user)) -> dict:
    """Dependency enforcing admin role."""
    if user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


def assert_owner_or_admin(exp_doc: dict, user: dict) -> None:
    """Raise 403 unless user is admin or owns exp_doc."""
    if user.get("role") == "admin":
        return
    owner = exp_doc.get("owner") or (exp_doc.get("parameters") or {}).get("owner")
    if owner != user.get("username"):
        raise HTTPException(status_code=403, detail="Not authorized to access this experiment")
