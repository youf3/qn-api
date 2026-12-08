"""FABRIC token verification via FABRIC UIS (/whoami, /people) and Credential Manager JWKS."""

import base64
import hashlib
import json
import logging
import time
from typing import Callable, Optional
import urllib.error
import urllib.request

from cryptography import x509
from cryptography.hazmat.primitives import serialization
import jwt

from common.config import Config

logger = logging.getLogger(__name__)

_JWKS_CACHE: dict[str, tuple[float, list[tuple[Optional[str], object]]]] = {}
_JWKS_CACHE_TTL = 3600.0
_UIS_CACHE: dict[str, tuple[float, dict]] = {}
_UIS_CACHE_TTL = 300.0


def extract_token_scope(token: str) -> Optional[str]:
    """Read the unverified 'scope' claim from a JWT string (verified later against FABRIC)."""
    try:
        segment = token.split(".")[1]
        padded = segment + "=" * (-len(segment) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded))
        return payload.get("scope")
    except (IndexError, ValueError, TypeError, AttributeError):
        return None


def check_required_scope(token: str, required_scope: str) -> None:
    """Enforce that the caller uses a FABRIC 'service' token rather than a slice 'resource' token."""
    if required_scope and required_scope.lower() != "any":
        if extract_token_scope(token) != required_scope:
            raise ValueError(f"Please use a FABRIC {required_scope} token")


def _http_get_json(url: str, headers: dict[str, str], timeout: float = 10.0) -> tuple[int, dict]:
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status_code = getattr(resp, "status", 200)
            body = json.loads(resp.read().decode("utf-8"))
            return status_code, body
    except urllib.error.HTTPError as exc:
        return exc.code, {}


def _uis_profile_to_user(cached: dict, config: Config) -> dict:
    member_projects = set(cached.get("projects") or [])
    lead_projects = set(cached.get("lead_projects") or [])
    allowed = set(config.fabric_allowed_projects or [])
    if allowed and not (member_projects & allowed):
        raise PermissionError("Not a member of an allowed project")

    relevant_leads = (lead_projects & allowed) if allowed else lead_projects
    email = (cached.get("email") or "").strip()
    is_admin = bool(relevant_leads) or bool(email and email.lower() in config.fabric_admin_emails)
    role = "admin" if is_admin else "user"
    uuid_str = cached["uuid"]
    username = email.lower() if email else uuid_str
    return {
        "uuid": uuid_str,
        "fabric_uuid": uuid_str,
        "fabric_sub": uuid_str,
        "username": username,
        "email": email or f"{uuid_str}@fabric-testbed.net",
        "name": cached.get("name") or "",
        "role": role,
        "auth_provider": "fabric",
        "projects": sorted(member_projects),
        "verified": True,
    }


def verify_fabric_token_via_uis(
    token: str,
    config: Config,
    http_get: Optional[Callable[[str, dict[str, str], float], tuple[int, dict]]] = None,
) -> dict:
    """Verify a FABRIC service token via UIS /whoami + /people/{uuid}?as_self=false with 300s cache."""
    if not token or not isinstance(token, str):
        raise ValueError("Missing FABRIC token")

    check_required_scope(token, config.fabric_required_scope)

    cache_key = hashlib.sha256(token.encode("utf-8")).hexdigest()
    now = time.time()
    if http_get is None:
        hit = _UIS_CACHE.get(cache_key)
        if hit and hit[0] > now:
            return _uis_profile_to_user(hit[1], config)

    getter = http_get or _http_get_json
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    try:
        status_who, who_data = getter(f"{config.fabric_uis_url}/whoami", headers, 10.0)
        if status_who != 200:
            raise ValueError("Invalid or expired FABRIC token")
        me = (who_data.get("results") or [])[0]
        user_uuid = str(me["uuid"])
        status_ppl, ppl_data = getter(
            f"{config.fabric_uis_url}/people/{user_uuid}?as_self=false",
            headers,
            10.0,
        )
        if status_ppl != 200:
            raise ValueError("Unable to verify FABRIC project memberships")
        roles = (ppl_data.get("results") or [])[0].get("roles") or []
    except (urllib.error.URLError, KeyError, IndexError, ValueError, TypeError) as exc:
        if isinstance(exc, ValueError) and str(exc):
            raise
        raise ValueError("Invalid or expired FABRIC token") from exc

    member_projects: set[str] = set()
    lead_projects: set[str] = set()
    for role_entry in roles:
        if not isinstance(role_entry, dict):
            continue
        rname = role_entry.get("name") or ""
        if rname.endswith(("-pm", "-po", "-pl")):
            proj_id = rname[:-3]
            member_projects.add(proj_id)
            if rname.endswith(("-po", "-pl")):
                lead_projects.add(proj_id)

    cached_entry = {
        "uuid": user_uuid,
        "name": (me.get("name") or "").strip(),
        "email": (me.get("email") or "").strip(),
        "projects": sorted(member_projects),
        "lead_projects": sorted(lead_projects),
    }

    if http_get is None:
        if len(_UIS_CACHE) > 1024:
            expired = [k for k, (exp, _) in _UIS_CACHE.items() if exp <= now]
            for k in expired:
                _UIS_CACHE.pop(k, None)
        _UIS_CACHE[cache_key] = (now + _UIS_CACHE_TTL, cached_entry)

    return _uis_profile_to_user(cached_entry, config)


def _parse_pem_public_key(pem_str: str):
    pem_bytes = pem_str.encode("utf-8") if isinstance(pem_str, str) else pem_str
    if b"BEGIN CERTIFICATE" in pem_bytes:
        return x509.load_pem_x509_certificate(pem_bytes).public_key()
    return serialization.load_pem_public_key(pem_bytes)


def parse_fabric_certs_payload(payload) -> list[tuple[Optional[str], object]]:
    """Parse FABRIC Credential Manager `/credmgr/certs` or standard JWKS payloads."""
    keys: list[tuple[Optional[str], object]] = []
    if isinstance(payload, str):
        keys.append((None, _parse_pem_public_key(payload)))
        return keys

    if isinstance(payload, dict):
        if isinstance(payload.get("keys"), list):
            for jwk in payload["keys"]:
                if not isinstance(jwk, dict):
                    continue
                keys.append((jwk.get("kid"), jwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(jwk))))
        if isinstance(payload.get("data"), list):
            for entry in payload["data"]:
                if isinstance(entry, dict) and entry.get("public_key"):
                    keys.append((entry.get("kid"), _parse_pem_public_key(entry["public_key"])))
                elif isinstance(entry, dict) and entry.get("kty"):
                    keys.append((entry.get("kid"), jwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(entry))))
        if isinstance(payload.get("signing"), str):
            keys.append((payload.get("kid"), _parse_pem_public_key(payload["signing"])))
    elif isinstance(payload, list):
        for entry in payload:
            keys.extend(parse_fabric_certs_payload(entry))

    return keys


def fetch_fabric_public_keys(
    certs_url: str,
    timeout: float = 5.0,
    force_refresh: bool = False,
) -> list[tuple[Optional[str], object]]:
    """Fetch and TTL-cache FABRIC Credential Manager RS256 public keys."""
    now = time.monotonic()
    cached = _JWKS_CACHE.get(certs_url)
    if not force_refresh and cached is not None and (now - cached[0]) < _JWKS_CACHE_TTL:
        return cached[1]

    req = urllib.request.Request(certs_url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        payload = raw

    keys = parse_fabric_certs_payload(payload)
    if not keys:
        raise ValueError(f"No RS256 signing keys found at {certs_url}")
    _JWKS_CACHE[certs_url] = (now, keys)
    return keys


def verify_fabric_claims_and_role(claims: dict, config: Config) -> dict:
    """Validate FABRIC project claims and map project memberships to QNCP RBAC role."""
    sub = claims.get("sub")
    if not sub:
        raise ValueError("FABRIC token missing required 'sub' claim")

    email = (claims.get("email") or "").strip()
    name = (claims.get("name") or "").strip()
    user_uuid = str(claims.get("uuid") or sub)
    projects = claims.get("projects") or []
    allowed_projects = config.fabric_allowed_projects or []

    if allowed_projects:
        matching = [
            proj for proj in projects
            if isinstance(proj, dict) and proj.get("uuid") in allowed_projects
        ]
        if not matching:
            raise PermissionError("FABRIC user is not a member of an authorized project for this deployment")
    else:
        matching = [proj for proj in projects if isinstance(proj, dict)]

    is_admin = bool(email and email.lower() in config.fabric_admin_emails)
    if not is_admin:
        for proj in matching:
            memberships = proj.get("memberships") or {}
            if memberships.get("is_project_owner") is True or memberships.get("is_project_lead") is True:
                is_admin = True
                break

    role = "admin" if is_admin else "user"
    username = email.lower() if email else f"fabric:{sub}"
    return {
        "uuid": user_uuid,
        "fabric_uuid": user_uuid,
        "username": username,
        "email": email or f"{sub}@fabric-testbed.net",
        "name": name,
        "role": role,
        "auth_provider": "fabric",
        "fabric_sub": str(sub),
        "verified": True,
    }


def verify_fabric_id_token(
    id_token: str,
    config: Config,
    key_fetcher: Optional[Callable[[str], list[tuple[Optional[str], object]]]] = None,
) -> dict:
    """Verify a FABRIC Credential Manager RS256 id_token and return normalized user profile."""
    if not id_token or not isinstance(id_token, str):
        raise ValueError("Missing FABRIC id_token")

    check_required_scope(id_token, config.fabric_required_scope)

    try:
        header = jwt.get_unverified_header(id_token)
    except jwt.PyJWTError as exc:
        raise ValueError(f"Malformed JWT header: {exc}") from exc

    alg = header.get("alg")
    if alg != "RS256":
        raise ValueError(f"Unsupported FABRIC token algorithm '{alg}' (expected RS256)")

    kid = header.get("kid")
    fetcher = key_fetcher or fetch_fabric_public_keys
    candidates = fetcher(config.fabric_cm_certs_url)
    if kid:
        prioritized = [c for c in candidates if c[0] == kid] + [c for c in candidates if c[0] != kid]
    else:
        prioritized = candidates

    last_err: Optional[Exception] = None
    claims: Optional[dict] = None
    for _, pub_key in prioritized:
        try:
            claims = jwt.decode(
                id_token,
                key=pub_key,
                algorithms=["RS256"],
                options={"verify_aud": False, "require": ["exp", "sub"]},
            )
            break
        except jwt.PyJWTError as exc:
            last_err = exc

    if claims is None:
        raise ValueError(f"Invalid FABRIC id_token: {last_err}")

    return verify_fabric_claims_and_role(claims, config)


def verify_fabric_token(
    token: str,
    config: Config,
    key_fetcher: Optional[Callable[[str], list[tuple[Optional[str], object]]]] = None,
    http_get: Optional[Callable[[str, dict[str, str], float], tuple[int, dict]]] = None,
) -> dict:
    """Verify a FABRIC service token via UIS (/whoami + /people) or CredMgr RS256 JWKS."""
    if key_fetcher is not None or config.fabric_auth_mode == "jwks":
        return verify_fabric_id_token(token, config, key_fetcher=key_fetcher)
    return verify_fabric_token_via_uis(token, config, http_get=http_get)
