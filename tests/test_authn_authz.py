"""Comprehensive AuthN, FABRIC id_token JWKS, RBAC, and /api/ws bridge tests for qn-api."""

import asyncio
import datetime
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from fastapi.testclient import TestClient
import jwt
import pytest
from starlette.websockets import WebSocketDisconnect

from api import auth as auth_mod
from api import deps as deps_mod
from api import fabric_jwt
from api import router as api_router
from api.ws_bridge import MqttWebSocketBridge
from common.config import Config
import main


class FakeUserCollection:
    """Minimal in-memory MongoDB User collection substitute."""

    def __init__(self):
        self._docs = {}

    def count_documents(self, query):
        return len(self._docs)

    def create_index(self, *args, **kwargs):
        return None

    def find_one(self, query, projection=None):
        uname = query.get("username")
        doc = self._docs.get(uname)
        if not doc:
            return None
        res = dict(doc)
        if projection:
            for k, v in projection.items():
                if v == 0:
                    res.pop(k, None)
        return res

    def find(self, query=None, projection=None):
        out = []
        for doc in self._docs.values():
            res = dict(doc)
            if projection:
                for k, v in projection.items():
                    if v == 0:
                        res.pop(k, None)
            out.append(res)
        return out

    def insert_one(self, doc):
        self._docs[doc["username"]] = dict(doc)

    def update_one(self, query, update, upsert=False):
        uname = query["username"]
        existing = self._docs.get(uname)
        if existing is None:
            if not upsert:
                return
            existing = {"username": uname}
            for k, v in (update.get("$setOnInsert") or {}).items():
                existing[k] = v
        for k, v in (update.get("$set") or {}).items():
            existing[k] = v
        self._docs[uname] = existing

    def delete_one(self, query):
        uname = query.get("username")
        existed = uname in self._docs
        self._docs.pop(uname, None)
        return SimpleNamespace(deleted_count=1 if existed else 0)


def _generate_rsa_cert_pair():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "cm.fabric-testbed.net")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=1))
        .sign(private_key, hashes.SHA256())
    )
    pem_cert = cert.public_bytes(serialization.Encoding.PEM).decode("utf-8")
    return private_key, cert.public_key(), pem_cert


@pytest.fixture
def auth_test_env(monkeypatch):
    monkeypatch.setenv("QNCP_JWT_SECRET", "unit-test-secret-0123456789abcdef0123456789")
    monkeypatch.setenv("QNCP_DEV_MODE", "true")
    monkeypatch.setenv("QNCP_COOKIE_SECURE", "false")
    monkeypatch.setenv("FABRIC_ALLOWED_PROJECT_IDS", "proj-allowed-uuid")
    monkeypatch.setenv("CHECK_FABRIC_TOKEN", "true")
    monkeypatch.setenv("FABRIC_REQUIRED_SCOPE", "service")
    monkeypatch.setenv("FABRIC_AUTH_MODE", "jwks")

    fake_db = FakeUserCollection()
    auth_mod.create_user(fake_db, "admin", "admin@es.net", "adminpass", "admin")
    auth_mod.create_user(fake_db, "alice", "alice@es.net", "alicepass", "user")
    auth_mod.create_user(fake_db, "bob", "bob@es.net", "bobpass", "user")

    fake_client = MagicMock()
    fake_client.openConnection = AsyncMock()
    fake_client.closeConnection = AsyncMock()
    fake_client.getInfo = AsyncMock(return_value=[{"nodes": [], "edges": []}])
    fake_client.getNode = AsyncMock(return_value={"value": [{"systemSettings": {"ID": "QPU-1"}}]})
    fake_client.getAgentTask = AsyncMock(return_value=[])
    fake_client.calibrate = AsyncMock(return_value={"status": {"code": 0}})
    fake_client.getCalibration = AsyncMock(return_value=[{"id": "cal-1"}])

    exp_samples = [
        {
            "id": "exp-alice-1",
            "type": "experiment",
            "status": {"code": 0, "value": "OK"},
            "created_at": 100.0,
            "updated_at": 101.0,
            "owner": "alice",
        },
        {
            "id": "exp-bob-1",
            "type": "experiment",
            "status": {"code": 0, "value": "OK"},
            "created_at": 102.0,
            "updated_at": 103.0,
            "owner": "bob",
        },
    ]

    async def _fake_get_exp(ID=None, last=False, request=False, agent_id=None):
        if ID:
            return [e for e in exp_samples if e["id"] == ID]
        return list(exp_samples)

    fake_client.getExperiment = AsyncMock(side_effect=_fake_get_exp)
    submitted_egp = []

    async def _fake_egp(**kwargs):
        submitted_egp.append(kwargs)
        return {"status": {"code": 0, "value": "OK"}, "rid": "exp-alice-new"}

    fake_client.entanglementGeneration = AsyncMock(side_effect=_fake_egp)

    # Swap Config instance on main for deterministic jwt_secret/dev settings
    orig_config = main.config
    main.config = Config()

    with patch.object(auth_mod, "get_user_db", return_value=fake_db), \
         patch.object(deps_mod, "get_user_db", return_value=fake_db), \
         patch.object(api_router, "get_user_db", return_value=fake_db), \
         patch.object(api_router, "client", fake_client), \
         patch.object(api_router, "get_link_states", AsyncMock(return_value=[])), \
         patch.object(api_router, "get_owned_experiment_ids", return_value=set()), \
         patch.object(main.ws_bridge, "start", AsyncMock()), \
         patch.object(main.ws_bridge, "stop", AsyncMock()):
        with TestClient(main.app) as client:
            yield {
                "client": client,
                "db": fake_db,
                "submitted_egp": submitted_egp,
            }

    main.config = orig_config


def test_unauthenticated_api_endpoints_return_401(auth_test_env):
    c = auth_test_env["client"]
    assert c.get("/api/topology").status_code == 401
    assert c.get("/api/node").status_code == 401
    assert c.get("/api/link_states").status_code == 401
    assert c.get("/api/experiments").status_code == 401
    assert c.get("/api/users").status_code == 401
    assert c.post("/api/users", json={"username": "x", "email": "x@e", "password": "p"}).status_code == 401
    assert c.post("/api/egp?src=Q1&dst=Q2&pairs=1&bellState=psi%2B&fidelity=0.9").status_code == 401
    assert c.post("/api/calibrate?type=1&src=Q1&dst=B1&power=0.1&light=H").status_code == 403 or \
           c.post("/api/calibrate?type=1&src=Q1&dst=B1&power=0.1&light=H").status_code == 401
    assert c.post("/api/calibrate?type=1&src=Q1&dst=B1&power=0.1&light=H").status_code == 401


def test_local_token_and_rbac_enforcement(auth_test_env):
    c = auth_test_env["client"]

    # Bad password -> 401
    bad = c.post("/api/auth/token", json={"username": "alice", "password": "wrong"})
    assert bad.status_code == 401

    # Valid JSON login -> JWT
    tok_resp = c.post("/api/auth/token", json={"username": "alice", "password": "alicepass"})
    assert tok_resp.status_code == 200
    alice_tok = tok_resp.json()["access_token"]
    alice_headers = {"Authorization": f"Bearer {alice_tok}"}

    # Also verify OAuth2 form login works
    form_resp = c.post("/api/auth/token", data={"username": "admin", "password": "adminpass"})
    assert form_resp.status_code == 200
    admin_tok = form_resp.json()["access_token"]
    admin_headers = {"Authorization": f"Bearer {admin_tok}"}

    assert c.get("/api/auth/me", headers=alice_headers).json()["username"] == "alice"

    # Non-admin can read shared topology/nodes/link_states
    assert c.get("/api/topology", headers=alice_headers).status_code == 200
    assert c.get("/api/node", headers=alice_headers).status_code == 200
    assert c.get("/api/link_states", headers=alice_headers).status_code == 200

    # Non-admin experiment submission overrides spoofed owner=admin -> alice
    egp_resp = c.post(
        "/api/egp?src=QPU-1&dst=QPU-2&pairs=1&bellState=psi%2B&fidelity=0.9&owner=admin",
        headers=alice_headers,
    )
    assert egp_resp.status_code == 200
    assert auth_test_env["submitted_egp"][-1]["owner"] == "alice"

    # Cross-user experiment isolation
    exps_alice = c.get("/api/experiments", headers=alice_headers).json()
    assert [e["id"] for e in exps_alice] == ["exp-alice-1"]
    assert c.get("/api/experiments/exp-alice-1", headers=alice_headers).status_code == 200
    assert c.get("/api/experiments/exp-bob-1", headers=alice_headers).status_code == 403

    # Admin sees both
    exps_admin = c.get("/api/experiments", headers=admin_headers).json()
    assert len(exps_admin) == 2

    # Non-admin blocked from calibrations and user management
    assert c.post("/api/calibrate?type=1&src=Q1&dst=B1&power=0.1&light=H", headers=alice_headers).status_code == 403
    assert c.get("/api/calibration", headers=alice_headers).status_code == 403
    assert c.get("/api/users", headers=alice_headers).status_code == 403
    assert c.post(
        "/api/users",
        json={"username": "eve", "email": "e@e", "password": "p"},
        headers=alice_headers,
    ).status_code == 403
    assert c.delete("/api/users/bob", headers=alice_headers).status_code == 403

    # Admin can access calibration and user management, but cannot self-delete
    assert c.get("/api/calibration", headers=admin_headers).status_code == 200
    assert c.get("/api/users", headers=admin_headers).status_code == 200
    assert c.delete("/api/users/admin", headers=admin_headers).status_code == 400
    assert c.delete("/api/users/bob", headers=admin_headers).status_code == 200


def test_fabric_id_token_jwks_verification(auth_test_env):
    c = auth_test_env["client"]
    priv_key, _, pem_cert = _generate_rsa_cert_pair()
    other_key, _, _ = _generate_rsa_cert_pair()
    now = int(time.time())

    lead_token = jwt.encode(
        {
            "sub": "fab-lead-sub",
            "email": "lead@es.net",
            "name": "Project Lead",
            "scope": "service",
            "exp": now + 3600,
            "projects": [{
                "uuid": "proj-allowed-uuid",
                "memberships": {"is_project_lead": True, "is_project_member": True},
            }],
        },
        priv_key,
        algorithm="RS256",
        headers={"kid": "cm-key-1"},
    )
    member_token = jwt.encode(
        {
            "sub": "fab-member-sub",
            "email": "member@es.net",
            "name": "Member User",
            "scope": "service",
            "exp": now + 3600,
            "projects": [{
                "uuid": "proj-allowed-uuid",
                "memberships": {"is_project_owner": False, "is_project_lead": False, "is_project_member": True},
            }],
        },
        priv_key,
        algorithm="RS256",
        headers={"kid": "cm-key-1"},
    )
    wrong_proj_token = jwt.encode(
        {
            "sub": "fab-other-sub",
            "email": "other@es.net",
            "scope": "service",
            "exp": now + 3600,
            "projects": [{"uuid": "other-project", "memberships": {"is_project_lead": True}}],
        },
        priv_key,
        algorithm="RS256",
        headers={"kid": "cm-key-1"},
    )
    expired_token = jwt.encode(
        {
            "sub": "fab-exp-sub",
            "email": "lead@es.net",
            "scope": "service",
            "exp": now - 60,
            "projects": [{"uuid": "proj-allowed-uuid", "memberships": {"is_project_member": True}}],
        },
        priv_key,
        algorithm="RS256",
        headers={"kid": "cm-key-1"},
    )
    bad_sig_token = jwt.encode(
        {
            "sub": "fab-bad-sub",
            "email": "lead@es.net",
            "scope": "service",
            "exp": now + 3600,
            "projects": [{"uuid": "proj-allowed-uuid", "memberships": {"is_project_member": True}}],
        },
        other_key,
        algorithm="RS256",
        headers={"kid": "cm-key-1"},
    )

    fake_cm_keys = fabric_jwt.parse_fabric_certs_payload({
        "status": 200,
        "data": [{"kid": "cm-key-1", "public_key": pem_cert}],
    })

    with patch.object(fabric_jwt, "fetch_fabric_public_keys", return_value=fake_cm_keys):
        # 1. Exchange project-lead FABRIC id_token -> role=admin + cookie
        resp_lead = c.post("/api/auth/fabric", json={"id_token": lead_token})
        assert resp_lead.status_code == 200
        assert resp_lead.json()["user"]["role"] == "admin"
        assert "access_token" in resp_lead.cookies

        # 2. Raw FABRIC id_token also accepted directly via Authorization Bearer on REST routes
        assert c.get("/api/calibration", headers={"Authorization": f"Bearer {lead_token}"}).status_code == 200

        # 3. Project member receives role=user and is denied admin endpoints
        resp_member = c.post("/api/auth/fabric", json={"id_token": member_token})
        assert resp_member.status_code == 200
        assert resp_member.json()["user"]["role"] == "user"
        assert c.get("/api/users", headers={"Authorization": f"Bearer {member_token}"}).status_code == 403
        assert c.get("/api/topology", headers={"Authorization": f"Bearer {member_token}"}).status_code == 200

        # 4. Wrong project -> 403; expired / invalid signature -> 401
        assert c.post("/api/auth/fabric", json={"id_token": wrong_proj_token}).status_code == 403
        assert c.post("/api/auth/fabric", json={"id_token": expired_token}).status_code == 401
        assert c.post("/api/auth/fabric", json={"id_token": bad_sig_token}).status_code == 401


def test_websocket_bridge_auth_and_rbac_filtering(auth_test_env):
    c = auth_test_env["client"]

    # Unauthenticated WebSocket rejected (close code 1008)
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with c.websocket_connect("/api/ws"):
            pass
    assert exc_info.value.code == 1008

    # Authenticated WebSocket accepted
    alice_tok = c.post("/api/auth/token", json={"username": "alice", "password": "alicepass"}).json()["access_token"]
    with c.websocket_connect(f"/api/ws?token={alice_tok}") as ws:
        assert ws is not None

    # Unit-test RBAC delivery filtering logic in MqttWebSocketBridge
    bridge = MqttWebSocketBridge(Config())
    bridge.register_owner("exp-alice", "alice")
    bridge.register_owner("exp-bob", "bob")

    alice = {"username": "alice", "role": "user"}
    admin = {"username": "admin", "role": "admin"}

    # Shared events allowed for user & admin
    assert bridge.can_deliver(alice, "monitor", {"eventType": "agentHeartbeat", "rid": "QPU-1"}) is True
    assert bridge.can_deliver(alice, "monitor", {"eventType": "linkStateUpdate", "value": {"src_cid": "QPU-1"}}) is True
    assert bridge.can_deliver(alice, "pong-1234", {"rtt": 1.2}) is True

    # User receives only own experiment updates, never another user's or calibrations
    assert bridge.can_deliver(alice, "experiment-exp-alice", {"rid": "exp-alice"}) is True
    assert bridge.can_deliver(alice, "experiment-exp-bob", {"rid": "exp-bob"}) is False
    assert bridge.can_deliver(alice, "experiment_data", {"expid": "exp-bob", "data": {}}) is False
    assert bridge.can_deliver(alice, "calibration-cal1", {"id": "cal1"}) is False
    assert bridge.can_deliver(alice, "monitor", {"message": "agentCalibrationResponse"}) is False

    # Admin receives all events
    assert bridge.can_deliver(admin, "experiment-exp-bob", {"rid": "exp-bob"}) is True
    assert bridge.can_deliver(admin, "calibration-cal1", {"id": "cal1"}) is True

    # Verify broadcast sends frames only to authorized sockets
    sent_alice = []
    sent_admin = []

    class _FakeWS:
        def __init__(self, sink):
            self.sink = sink

        async def send_text(self, text):
            self.sink.append(json.loads(text))

    bridge.register_client(_FakeWS(sent_alice), alice)
    bridge.register_client(_FakeWS(sent_admin), admin)

    async def _dispatch():
        await bridge._on_mqtt_message(json.dumps({"eventType": "agentHeartbeat", "rid": "QPU-1"}), "monitor")
        await bridge._on_mqtt_message(
            json.dumps({"rid": "exp-bob", "status": {"value": "OK"}}),
            "experiment-exp-bob",
        )
        await bridge._on_mqtt_message(
            json.dumps({"rid": "exp-alice", "status": {"value": "OK"}}),
            "experiment-exp-alice",
        )

    asyncio.run(_dispatch())
    assert [f["topic"] for f in sent_alice] == ["monitor", "experiment-exp-alice"]
    assert [f["topic"] for f in sent_admin] == ["monitor", "experiment-exp-bob", "experiment-exp-alice"]


def test_fabric_marketplace_uis_service_token_and_health(auth_test_env, monkeypatch):
    c = auth_test_env["client"]
    monkeypatch.setenv("FABRIC_AUTH_MODE", "uis")
    fabric_jwt._UIS_CACHE.clear()

    # 1. Health endpoints require zero authentication
    assert c.get("/health").json() == {"status": "ok"}
    assert c.get("/api/health").json() == {"status": "ok"}

    now = int(time.time())
    resource_tok = jwt.encode({"sub": "u1", "scope": "all", "exp": now + 3600}, "unused", algorithm="HS256")
    service_tok_lead = jwt.encode({"sub": "u-lead", "scope": "service", "exp": now + 3600}, "u", algorithm="HS256")
    service_tok_member = jwt.encode({"sub": "u-mem", "scope": "service", "exp": now + 3600}, "u", algorithm="HS256")
    service_tok_other = jwt.encode({"sub": "u-oth", "scope": "service", "exp": now + 3600}, "u", algorithm="HS256")

    # 2. Slice resource token (scope != 'service') is rejected with 401
    r_res = c.get("/api/service_config", headers={"Authorization": f"Bearer {resource_tok}"})
    assert r_res.status_code == 401
    assert "service token" in r_res.json()["detail"].lower()

    # 3. UIS /whoami + /people/{uuid}?as_self=false verification + 300s cache
    uis_calls = []

    def _fake_uis_get(url, headers, timeout):
        uis_calls.append(url)
        tok = headers["Authorization"].split(" ", 1)[1]
        if tok == service_tok_lead:
            if url.endswith("/whoami"):
                return 200, {"results": [{"uuid": "uuid-lead-1", "name": "Alice Lead", "email": "alice@es.net"}]}
            return 200, {"results": [{"roles": [{"name": "proj-allowed-uuid-po"}]}]}
        if tok == service_tok_member:
            if url.endswith("/whoami"):
                return 200, {"results": [{"uuid": "uuid-mem-2", "name": "Bob Member"}]}
            return 200, {"results": [{"roles": [{"name": "proj-allowed-uuid-pm"}]}]}
        if tok == service_tok_other:
            if url.endswith("/whoami"):
                return 200, {"results": [{"uuid": "uuid-oth-3", "name": "Eve Other"}]}
            return 200, {"results": [{"roles": [{"name": "other-project-uuid-po"}]}]}
        return 401, {}

    with patch.object(fabric_jwt, "_http_get_json", side_effect=_fake_uis_get):
        cfg_resp = c.get("/api/service_config", headers={"Authorization": f"Bearer {service_tok_lead}"})
        assert cfg_resp.status_code == 200
        cfg_body = cfg_resp.json()
        assert cfg_body["status"] == "ok"
        assert cfg_body["caller"]["uuid"] == "uuid-lead-1"
        assert cfg_body["caller"]["role"] == "admin"
        assert cfg_body["caller"]["verified"] is True
        assert cfg_body["network"]["num_nodes"] == 1
        assert cfg_body["network"]["nodes"] == ["QPU-1"]
        assert len(uis_calls) == 2

        # Second call with same token hits 300s UIS cache (no extra HTTP calls)
        assert c.get("/api/service_config", headers={"Authorization": f"Bearer {service_tok_lead}"}).status_code == 200
        assert len(uis_calls) == 2

        # Member can inspect service_config and submit EGP via JSON body
        mem_cfg = c.get("/api/service_config", headers={"Authorization": f"Bearer {service_tok_member}"})
        assert mem_cfg.status_code == 200
        assert mem_cfg.json()["caller"]["role"] == "user"
        assert mem_cfg.json()["caller"]["uuid"] == "uuid-mem-2"

        json_egp = c.post(
            "/api/egp",
            json={"src": "QPU-1", "dst": "QPU-2", "pairs": 5, "owner": "admin"},
            headers={"Authorization": f"Bearer {service_tok_member}"},
        )
        assert json_egp.status_code == 200
        assert auth_test_env["submitted_egp"][-1]["src"] == "QPU-1"
        assert auth_test_env["submitted_egp"][-1]["pairs"] == 5
        assert auth_test_env["submitted_egp"][-1]["owner"] == "uuid-mem-2"

        # Non-member of allowed project gets 403
        other_resp = c.get("/api/service_config", headers={"Authorization": f"Bearer {service_tok_other}"})
        assert other_resp.status_code == 403

    # 4. CHECK_FABRIC_TOKEN=false trusts X-Fabric-User-* headers with verified=False
    monkeypatch.setenv("CHECK_FABRIC_TOKEN", "false")
    hdr_resp = c.get(
        "/api/service_config",
        headers={"X-Fabric-User-Uuid": "portal-uuid-99", "X-Fabric-User-Name": "Portal User"},
    )
    assert hdr_resp.status_code == 200
    assert hdr_resp.json()["caller"]["uuid"] == "portal-uuid-99"
    assert hdr_resp.json()["caller"]["name"] == "Portal User"
    assert hdr_resp.json()["caller"]["verified"] is False


def test_login_uses_root_relative_urls_behind_proxy(auth_test_env):
    c = auth_test_env["client"]
    resp = c.get("/login", headers={"Host": "127.0.0.1:8443"})
    assert resp.status_code == 200
    assert 'href="/static/css/bootstrap.min.css"' in resp.text
    assert 'action="/login"' in resp.text
    assert "127.0.0.1:8443" not in resp.text
