"""User authentication, JWT issuance/validation, and management backed by MongoDB."""

from datetime import datetime, timezone
import logging
import os
from typing import Callable, Optional
from urllib.parse import urlparse

import jwt
from passlib.hash import bcrypt
from pymongo import MongoClient
from pymongo.collection import Collection

from api.fabric_jwt import verify_fabric_token
from common.config import Config

logger = logging.getLogger(__name__)

_mongo_client: Optional[MongoClient] = None
_user_collection: Optional[Collection] = None
_cached_mongo_uri: Optional[str] = None


def _db_name_from_uri(uri: str, default: str = "quantnet") -> str:
    parsed_path = urlparse(uri).path.lstrip("/")
    return parsed_path or default


def get_user_db(config: Optional[Config] = None) -> Collection:
    """Return the MongoDB 'User' collection, creating the connection on first call."""
    global _mongo_client, _user_collection, _cached_mongo_uri
    cfg = config or Config()
    uri = cfg.mongo_uri
    if _user_collection is None or _cached_mongo_uri != uri:
        db_name = _db_name_from_uri(uri)
        _mongo_client = MongoClient(uri, serverSelectionTimeoutMS=3000)
        _user_collection = _mongo_client[db_name]["User"]
        _cached_mongo_uri = uri
        _user_collection.create_index("username", unique=True)
    return _user_collection


def hash_password(plain: str) -> str:
    """Hash a plaintext password with bcrypt."""
    return bcrypt.hash(plain)


def verify_password(plain: str, hashed: str) -> bool:
    """Verify a plaintext password against a bcrypt hash."""
    return bcrypt.verify(plain, hashed)


def seed_admin_user(db: Collection, config: Optional[Config] = None) -> None:
    """Create the initial admin account using QNCP_ADMIN_* env vars or dev-mode default."""
    cfg = config or Config()
    admin_user = os.environ.get("QNCP_ADMIN_USER", "admin")
    admin_pw = os.environ.get("QNCP_ADMIN_PASSWORD")
    admin_email = os.environ.get("QNCP_ADMIN_EMAIL", "quantnet@es.net")

    if db.count_documents({}) == 0:
        if not admin_pw:
            if cfg.dev_mode:
                admin_pw = "admin"
                logger.warning(
                    "Seeding default dev admin user because QNCP_DEV_MODE=true and QNCP_ADMIN_PASSWORD is unset"
                )
            else:
                logger.warning(
                    "Skipping default admin user seeding: QNCP_ADMIN_PASSWORD not set and QNCP_DEV_MODE=false"
                )
                return
        admin = {
            "username": admin_user,
            "email": admin_email,
            "password_hash": hash_password(admin_pw),
            "role": "admin",
            "auth_provider": "local",
            "created_at": datetime.now(timezone.utc).timestamp(),
        }
        db.insert_one(admin)
        logger.info("Seeded initial admin user '%s'", admin_user)
    elif admin_pw and os.environ.get("QNCP_SYNC_ADMIN_PASSWORD", "").lower() in ("1", "true", "yes"):
        db.update_one(
            {"username": admin_user},
            {"$set": {"password_hash": hash_password(admin_pw), "email": admin_email, "role": "admin"}},
            upsert=True,
        )


def authenticate_user(db: Collection, username: str, password: str) -> Optional[dict]:
    """Authenticate a local user. Returns user dict (without password_hash) or None."""
    user = db.find_one({"username": username}, {"_id": 0})
    pw_hash = user.get("password_hash") if user else None
    if user and pw_hash and verify_password(password, pw_hash):
        return {k: v for k, v in user.items() if k != "password_hash"}
    return None


def upsert_fabric_user(db: Collection, profile: dict) -> dict:
    """Create or update a FABRIC-authenticated user record and return sanitized dict."""
    now = datetime.now(timezone.utc).timestamp()
    username = profile["username"]
    user_uuid = profile.get("uuid") or profile.get("fabric_uuid") or profile.get("fabric_sub") or ""
    update_fields = {
        "uuid": user_uuid,
        "fabric_uuid": user_uuid,
        "email": profile.get("email", ""),
        "name": profile.get("name", ""),
        "role": profile.get("role", "user"),
        "auth_provider": "fabric",
        "fabric_sub": profile.get("fabric_sub", user_uuid),
        "last_login_at": now,
    }
    db.update_one(
        {"username": username},
        {"$set": update_fields, "$setOnInsert": {"created_at": now, "password_hash": None}},
        upsert=True,
    )
    user = db.find_one({"username": username}, {"_id": 0, "password_hash": 0})
    out = dict(user) if user else {"username": username, **update_fields}
    out["verified"] = profile.get("verified", True)
    return out


def issue_qncp_jwt(user: dict, config: Optional[Config] = None) -> str:
    """Issue an HS256 signed QNCP Bearer/session JWT for authenticated user."""
    cfg = config or Config()
    now = int(datetime.now(timezone.utc).timestamp())
    exp = now + int(cfg.token_ttl_minutes) * 60
    payload = {
        "sub": user["username"],
        "uuid": user.get("uuid") or user.get("fabric_uuid") or user["username"],
        "name": user.get("name", ""),
        "role": user.get("role", "user"),
        "email": user.get("email", ""),
        "auth_provider": user.get("auth_provider", "local"),
        "iss": "qncp-api",
        "iat": now,
        "exp": exp,
    }
    return jwt.encode(payload, cfg.jwt_secret, algorithm="HS256")


def verify_qncp_or_fabric_token(
    token: str,
    config: Optional[Config] = None,
    db: Optional[Collection] = None,
    key_fetcher: Optional[Callable] = None,
    http_get: Optional[Callable] = None,
) -> dict:
    """Validate either a QNCP HS256 JWT or a FABRIC Marketplace/CM token."""
    if not token:
        raise ValueError("Empty authentication token")

    cfg = config or Config()
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise ValueError(f"Malformed token: {exc}") from exc

    alg = header.get("alg")
    unverified_iss = None
    if alg == "HS256":
        try:
            unverified_iss = jwt.decode(
                token,
                options={"verify_signature": False},
            ).get("iss")
        except jwt.PyJWTError:
            unverified_iss = None

    if alg == "HS256" and unverified_iss == "qncp-api":
        claims = jwt.decode(
            token,
            cfg.jwt_secret,
            algorithms=["HS256"],
            issuer="qncp-api",
            options={"require": ["exp", "sub"]},
        )
        username = claims["sub"]
        if db is not None:
            user = db.find_one({"username": username}, {"_id": 0, "password_hash": 0})
            if not user:
                raise ValueError(f"User '{username}' not found")
            out = dict(user)
            out.setdefault("uuid", claims.get("uuid") or username)
            out["verified"] = True
            return out
        return {
            "username": username,
            "uuid": claims.get("uuid") or username,
            "name": claims.get("name", ""),
            "email": claims.get("email", ""),
            "role": claims.get("role", "user"),
            "auth_provider": claims.get("auth_provider", "local"),
            "verified": True,
        }

    profile = verify_fabric_token(token, cfg, key_fetcher=key_fetcher, http_get=http_get)
    if db is not None:
        return upsert_fabric_user(db, profile)
    return profile


def get_users(db: Collection) -> list:
    """Return all users without password hashes."""
    return list(db.find({}, {"_id": 0, "password_hash": 0}))


def create_user(db: Collection, username: str, email: str, password: str, role: str = "user") -> dict:
    """Create a new user. Raises ValueError if username exists."""
    if db.find_one({"username": username}):
        raise ValueError(f"User '{username}' already exists")
    if role not in ("admin", "user"):
        raise ValueError(f"Invalid role '{role}'. Must be 'admin' or 'user'")
    user = {
        "username": username,
        "email": email,
        "password_hash": hash_password(password),
        "role": role,
        "auth_provider": "local",
        "created_at": datetime.now(timezone.utc).timestamp(),
    }
    db.insert_one(user)
    return {k: v for k, v in user.items() if k not in ("password_hash", "_id")}


def delete_user(db: Collection, username: str) -> bool:
    """Delete a user by username. Returns True if deleted."""
    result = db.delete_one({"username": username})
    return result.deleted_count > 0
