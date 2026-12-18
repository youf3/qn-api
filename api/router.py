import logging
from typing import List, Optional, Union
from urllib.parse import urlparse
import uuid
from enum import Enum

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ValidationError
from pymongo import MongoClient

from api.auth import (
    authenticate_user,
    create_user,
    delete_user,
    get_user_db,
    get_users,
    issue_qncp_jwt,
    upsert_fabric_user,
)
from api.deps import format_caller, require_admin, require_user
from api.fabric_jwt import verify_fabric_token
from api.ws_bridge import register_experiment_owner
from common import constants as CONSTANT
from common.config import Config
from .core.linkstate import get_link_states
from .core.mq.qnrpc import QuantNetClient

logger = logging.getLogger(__name__)

client = QuantNetClient(Config())
router = APIRouter()


# ── Pydantic models ─────────────────────────────────────────────────────

class Time(BaseModel):
    ts: float
    date: str


class Device(BaseModel):
    name: str
    value: float
    is_active: Union[bool, None] = None


class LightSignal(Enum):
    H = "H"
    D = "D"


class Simulation(Enum):
    simple = "simple_link"
    quantnet = "quantnet"


class SimulationParams(BaseModel):
    distance: float
    numQubits: int


class Status(BaseModel):
    code: int
    value: str
    message: Optional[str] = None


class LongLivedScheduleParams(BaseModel):
    duration_sec: float
    interval_sec: float
    max_iterations: Optional[int] = None
    on_out_of_spec: Optional[str] = "pause"
    execution_mode: Optional[str] = None
    pause_extends_duration: Optional[bool] = True
    yield_nodes_on_pause: Optional[bool] = False
    tick_ttl_sec: Optional[int] = None
    micro_interval_us: Optional[float] = None
    micro_pulses: Optional[int] = None
    on_link_calibration: Optional[str] = None


class LongLivedSubmitBody(BaseModel):
    duration_sec: Optional[float] = None
    interval_sec: Optional[float] = None
    max_iterations: Optional[int] = None
    on_out_of_spec: Optional[str] = "pause"
    execution_mode: Optional[str] = None
    pause_extends_duration: Optional[bool] = True
    yield_nodes_on_pause: Optional[bool] = False
    tick_ttl_sec: Optional[int] = None
    micro_interval_us: Optional[float] = None
    micro_pulses: Optional[int] = None
    on_link_calibration: Optional[str] = None
    nodes: Optional[Union[List[str], str]] = None
    src: Optional[str] = None
    dst: Optional[str] = None
    exp_type: Optional[str] = None
    owner: Optional[str] = None
    pairs: Optional[int] = None
    bell_state: Optional[str] = None
    fidelity: Optional[float] = None
    rate: Optional[float] = None
    sequence_duration_sec: Optional[float] = None
    schedule: Optional[LongLivedScheduleParams] = None


class Experiment(BaseModel):
    id: str
    type: str
    status: Status
    result: Union[dict, None] = None
    created_at: float
    updated_at: float
    phase: Optional[str] = None
    agentIds: Optional[List[str]] = None
    expName: Union[str, None] = None
    is_local: bool = False
    parameters: Union[dict, None] = None
    error: Union[str, None] = None
    long_lived_state: Optional[dict] = None
    owner: Optional[str] = None


class FabricAuthRequest(BaseModel):
    id_token: str


class PingPongBody(BaseModel):
    remotes: Optional[List[str]] = None
    iterations: int = 5


class EgpBody(BaseModel):
    src: Optional[str] = None
    dst: Optional[str] = None
    pairs: int = 10
    bellState: str = "psi+"
    fidelity: float = 0.9
    owner: Optional[str] = None


class SpgBsmBody(BaseModel):
    src: Optional[List[str]] = None
    rate: float = 10.0
    duration: float = 120.0
    owner: Optional[str] = None


class CalibrateBody(BaseModel):
    type: Optional[int] = None
    src: Optional[str] = None
    dst: Optional[str] = None
    power: float = 0.1
    light: str = "H"


class CreateUserRequest(BaseModel):
    username: str
    email: str
    password: str
    role: str = "user"


# ── Ownership & error helpers ────────────────────────────────────────────

def _exp_owner(exp_doc: dict) -> Optional[str]:
    if not isinstance(exp_doc, dict):
        return None
    return exp_doc.get("owner") or (exp_doc.get("parameters") or {}).get("owner")


def get_owned_experiment_ids(username: str, config: Optional[Config] = None) -> set[str]:
    """Return experiment/request IDs owned by *username* from the Request collection."""
    if not username:
        return set()
    cfg = config or Config()
    try:
        uri = cfg.mongo_uri
        db_name = urlparse(uri).path.lstrip("/") or "quantnet"
        mongo_cli = MongoClient(uri, serverSelectionTimeoutMS=2000)
        cursor = mongo_cli[db_name]["Request"].find({"owner": username}, {"id": 1, "_id": 0})
        return {str(doc["id"]) for doc in cursor if isinstance(doc, dict) and doc.get("id")}
    except Exception:
        return set()


def _track_submitted_owner(ret, owner: Optional[str]) -> None:
    if isinstance(ret, dict) and owner:
        rid = ret.get("rid") or ret.get("id")
        if rid:
            register_experiment_owner(str(rid), owner)


async def _assert_experiment_access(exp_id: str, user: Optional[dict]) -> None:
    """Verify caller is admin or owns exp_id."""
    if not isinstance(user, dict) or user.get("role") == "admin":
        return
    username = user.get("username")
    if exp_id in get_owned_experiment_ids(username):
        return
    ret = await _rpc_request(
        client.getExperiment(ID=exp_id, request=False),
        operation="Verify experiment ownership",
        context=f"expid={exp_id}",
    )
    if isinstance(ret, JSONResponse):
        return
    docs = ret if isinstance(ret, list) else ([ret] if isinstance(ret, dict) else [])
    if any(_exp_owner(doc) == username for doc in docs):
        return
    raise HTTPException(status_code=403, detail="Not authorized to access this experiment")


async def _rpc_request(coro, *, operation: str = "RPC request", context: str = ""):
    """Execute an RPC coroutine with unified error handling."""
    try:
        return await coro
    except TimeoutError:
        logger.error("Timeout: %s %s", operation, context)
        return JSONResponse(
            status_code=504,
            content={
                "error": "Request timed out",
                "detail": f"{operation} did not complete in time."
            }
        )
    except Exception as e:
        logger.exception("Error: %s %s", operation, context)
        return JSONResponse(
            status_code=502,
            content={
                "error": "Service unavailable",
                "detail": str(e)
            }
        )


# ── Auth Endpoints ───────────────────────────────────────────────────────

@router.post("/auth/token", summary="Issue Bearer JWT using local credentials", tags=["Auth"])
async def auth_token(request: Request):
    """Accepts JSON `{username, password}` or OAuth2 form data and returns a QNCP JWT."""
    username = None
    password = None
    content_type = (request.headers.get("content-type") or "").lower()
    if "application/json" in content_type:
        body = await request.json()
        if isinstance(body, dict):
            username = body.get("username")
            password = body.get("password")
    else:
        form = await request.form()
        username = form.get("username")
        password = form.get("password")

    if not username or not password:
        raise HTTPException(status_code=400, detail="Username and password are required")

    try:
        db = get_user_db()
        user = authenticate_user(db, str(username), str(password))
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Authentication database unavailable: {exc}") from exc

    if not user:
        raise HTTPException(status_code=401, detail="Invalid username or password")

    cfg = Config()
    token = issue_qncp_jwt(user, cfg)
    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": cfg.token_ttl_minutes * 60,
        "user": user,
    }


@router.post("/auth/fabric", summary="Authenticate with FABRIC service token or id_token", tags=["Auth"])
async def auth_fabric(body: FabricAuthRequest):
    """Verify a FABRIC service/CM token, provision user, set cookie, and return QNCP JWT."""
    cfg = Config()
    try:
        profile = verify_fabric_token(body.id_token, cfg)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc

    try:
        db = get_user_db(cfg)
        user = upsert_fabric_user(db, profile)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"User database unavailable: {exc}") from exc

    token = issue_qncp_jwt(user, cfg)
    resp = JSONResponse(
        content={
            "access_token": token,
            "token_type": "bearer",
            "expires_in": cfg.token_ttl_minutes * 60,
            "user": user,
        }
    )
    resp.set_cookie(
        key="access_token",
        value=token,
        httponly=True,
        samesite="lax",
        secure=cfg.cookie_secure,
        max_age=cfg.token_ttl_minutes * 60,
    )
    return resp


@router.get("/auth/me", summary="Get current authenticated user", tags=["Auth"])
async def auth_me(user: dict = Depends(require_user)):
    return user


@router.get("/health", summary="Liveness check", tags=["Auth"])
async def api_health():
    """Unauthenticated health endpoint for FABRIC Service Marketplace."""
    return {"status": "ok"}


@router.get("/service_config", summary="FABRIC Service Marketplace status and caller info", tags=["Auth"])
async def service_config(user: dict = Depends(require_user)):
    """Return service status, verified FABRIC caller metadata, and live QNCP network summary."""
    node_ids: list[str] = []
    try:
        node_ret = await _rpc_request(client.getNode(None), operation="Fetch node info", context="service_config")
        if not isinstance(node_ret, JSONResponse) and isinstance(node_ret, dict):
            for node in node_ret.get("value") or []:
                nid = (node.get("systemSettings") or {}).get("ID") if isinstance(node, dict) else None
                if nid:
                    node_ids.append(str(nid))
    except Exception:
        pass

    link_states: list = []
    try:
        link_states = await get_link_states()
    except Exception:
        pass

    quantum_up = sum(1 for ls in link_states if isinstance(ls, dict) and ls.get("state") == "QUANTUM_UP")
    control_up = sum(1 for ls in link_states if isinstance(ls, dict) and ls.get("state") == "CONTROL_UP")
    return {
        "status": "ok",
        "service": "Quant-Net Control Plane (QNCP)",
        "caller": format_caller(user),
        "network": {
            "num_nodes": len(node_ids),
            "nodes": node_ids,
            "links_quantum_up": quantum_up,
            "links_control_up": control_up,
            "links_total": len(link_states),
        },
        "endpoints": {
            "health": "GET /health",
            "service_config": "GET /api/service_config",
            "topology": "GET /api/topology",
            "nodes": "GET /api/node",
            "link_states": "GET /api/link_states",
            "tasks": "GET /api/tasks",
            "pingpong": "POST /api/pingpong",
            "egp": "POST /api/egp",
            "spg": "POST /api/spg",
            "bsm": "POST /api/bsm",
            "experiments": "GET /api/experiments",
            "longlived": "POST /api/longlived",
            "longlived_query": "GET /api/longlived/{rid}",
            "experiment_ticks": "GET /api/experiments/{expid}/ticks",
            "experiment_pause": "POST /api/experiments/{expid}/pause",
            "experiment_resume": "POST /api/experiments/{expid}/resume",
            "experiment_cancel": "POST /api/experiments/{expid}/cancel",
        },
    }


# ── Node / Topology Endpoints ────────────────────────────────────────────

@router.get("/node", dependencies=[Depends(require_user)])
@router.get("/node/{ID}", summary="Get node information", tags=["Nodes"], dependencies=[Depends(require_user)])
async def get_nodes(ID: str = None):
    """Get the information of the given node (`ID` blank returns all nodes)."""
    ret = await _rpc_request(
        client.getNode(ID),
        operation="Fetch node info",
        context=f"ID={ID}"
    )
    if isinstance(ret, JSONResponse):
        return ret
    return ret.get("value", list())


@router.get("/topology", summary="Get topology", tags=["Nodes"], dependencies=[Depends(require_user)])
async def get_topo(full: bool = False):
    """Get the topology (shared read-only across authenticated users)."""
    return await _rpc_request(
        client.getInfo(info={"type": CONSTANT.InfoType.TOPO}, full=full),
        operation="Fetch topology"
    )


@router.get("/link_states", summary="Get all link states", tags=["Topology"], dependencies=[Depends(require_user)])
async def fetch_link_states():
    """Get current link states from LinkState DB collection."""
    return await get_link_states()


@router.get("/tasks", summary="Get agent task results", tags=["Tasks"], dependencies=[Depends(require_user)])
async def get_tasks(agent_id: str = None):
    """Get the local task results (calibrations)."""
    return await _rpc_request(
        client.getAgentTask(agent_id=agent_id),
        operation="Fetch tasks",
        context=f"agent_id={agent_id}"
    )


# ── Experiment Endpoints ─────────────────────────────────────────────────

@router.post(
    "/pingpong",
    summary="Send pings to a list of remotes",
    tags=["PingPong"],
    dependencies=[Depends(require_user)],
)
async def pingpong(
    remotes: List[str] = Query(None),
    iterations: Optional[int] = Query(None),
    body: Optional[PingPongBody] = Body(default=None),
):
    """Send pings to a list of remotes (accepts query params or JSON body)."""
    eff_remotes = remotes if remotes is not None else (body.remotes if body else None)
    eff_iterations = iterations if iterations is not None else (body.iterations if body else 5)
    request = {
        "type": "ping",
        "destinations": eff_remotes,
        "iterations": eff_iterations,
        "token": uuid.uuid4().hex,
    }
    return await _rpc_request(
        client.pingpong(request),
        operation="Ping",
        context=f"remotes={eff_remotes}"
    )


@router.get("/experiments", response_model=List[Experiment], tags=["Experiments"])
@router.get(
    "/experiments/{expid}",
    response_model=List[Experiment],
    summary="Get experiment information",
    tags=["Experiments"],
)
async def get_experiments(
    expid: str = None,
    last: bool = False,
    request: bool = False,
    agent_id: str = None,
    user: Optional[dict] = Depends(require_user),
):
    """Get experiments (admins see all; users see only their own)."""
    ret = await _rpc_request(
        client.getExperiment(
            ID=expid,
            last=last,
            request=request,
            agent_id=agent_id,
        ),
        operation="Fetch experiments",
        context=f"expid={expid}",
    )
    if isinstance(ret, JSONResponse) or not isinstance(user, dict) or user.get("role") == "admin":
        return ret

    username = user.get("username")
    owned_ids = get_owned_experiment_ids(username)
    filtered = [
        exp for exp in (ret or [])
        if _exp_owner(exp) == username or (isinstance(exp, dict) and exp.get("id") in owned_ids)
    ]
    if expid is not None and ret and not filtered:
        raise HTTPException(status_code=403, detail="Not authorized to access this experiment")
    return filtered


@router.post("/bsm")
async def bsm(
    src: List[str] = Query(None),
    rate: Optional[float] = Query(None),
    duration: Optional[float] = Query(None),
    owner: str = None,
    body: Optional[SpgBsmBody] = Body(default=None),
    user: Optional[dict] = Depends(require_user),
):
    eff_src = src if src is not None else (body.src if body else None)
    eff_rate = rate if rate is not None else (body.rate if body else 10.0)
    eff_duration = duration if duration is not None else (body.duration if body else 120.0)
    req_owner = owner if owner is not None else (body.owner if body else None)
    effective_owner = (
        req_owner
        if (isinstance(user, dict) and user.get("role") == "admin" and req_owner)
        else (user.get("username") if isinstance(user, dict) else req_owner)
    )
    ret = await _rpc_request(
        client.bsmExperiment(nodes=eff_src, rate=eff_rate, duration=eff_duration, owner=effective_owner),
        operation="BSM experiment",
        context=f"src={eff_src}",
    )
    _track_submitted_owner(ret, effective_owner)
    return ret


@router.post("/spg")
async def spg(
    src: List[str] = Query(None),
    rate: Optional[float] = Query(None),
    duration: Optional[float] = Query(None),
    owner: str = None,
    body: Optional[SpgBsmBody] = Body(default=None),
    user: Optional[dict] = Depends(require_user),
):
    eff_src = src if src is not None else (body.src if body else None)
    eff_rate = rate if rate is not None else (body.rate if body else 10.0)
    eff_duration = duration if duration is not None else (body.duration if body else 120.0)
    req_owner = owner if owner is not None else (body.owner if body else None)
    effective_owner = (
        req_owner
        if (isinstance(user, dict) and user.get("role") == "admin" and req_owner)
        else (user.get("username") if isinstance(user, dict) else req_owner)
    )
    ret = await _rpc_request(
        client.singlePhotonGeneration(nodes=eff_src, rate=eff_rate, duration=eff_duration, owner=effective_owner),
        operation="Single photon generation",
        context=f"src={eff_src}",
    )
    _track_submitted_owner(ret, effective_owner)
    return ret


@router.post("/egp")
async def egp(
    src: Optional[str] = Query(None),
    dst: Optional[str] = Query(None),
    pairs: Optional[int] = Query(None),
    bellState: Optional[str] = Query(None),
    fidelity: Optional[float] = Query(None),
    owner: str = None,
    body: Optional[EgpBody] = Body(default=None),
    user: Optional[dict] = Depends(require_user),
):
    eff_src = src if src is not None else (body.src if body else None)
    eff_dst = dst if dst is not None else (body.dst if body else None)
    if not eff_src or not eff_dst:
        raise HTTPException(status_code=422, detail="'src' and 'dst' are required for EGP request")
    eff_pairs = pairs if pairs is not None else (body.pairs if body else 10)
    eff_bell = bellState if bellState is not None else (body.bellState if body else "psi+")
    eff_fid = fidelity if fidelity is not None else (body.fidelity if body else 0.9)
    req_owner = owner if owner is not None else (body.owner if body else None)
    effective_owner = (
        req_owner
        if (isinstance(user, dict) and user.get("role") == "admin" and req_owner)
        else (user.get("username") if isinstance(user, dict) else req_owner)
    )
    ret = await _rpc_request(
        client.entanglementGeneration(
            src=eff_src,
            dst=eff_dst,
            pairs=eff_pairs,
            bellState=eff_bell,
            fidelity=eff_fid,
            owner=effective_owner,
        ),
        operation="Entanglement generation",
        context=f"src={eff_src} dst={eff_dst}",
    )
    _track_submitted_owner(ret, effective_owner)
    return ret


# ── Admin-Only Calibrations ──────────────────────────────────────────────

@router.post(
    "/calibrate",
    summary="Run a calibration process",
    tags=["Calibrations"],
    dependencies=[Depends(require_admin)],
)
async def calibrate(
    type: Optional[int] = Query(None),
    src: Optional[str] = Query(None),
    dst: Optional[str] = Query(None),
    power: Optional[float] = Query(None),
    light: Optional[str] = Query(None),
    body: Optional[CalibrateBody] = Body(default=None),
):
    """Run a calibration process (admin only; accepts query params or JSON body)."""
    eff_type = type if type is not None else (body.type if body else None)
    eff_src = src if src is not None else (body.src if body else None)
    eff_dst = dst if dst is not None else (body.dst if body else None)
    if eff_type is None or not eff_src or not eff_dst:
        raise HTTPException(status_code=422, detail="'type', 'src', and 'dst' are required for calibration")
    eff_power = power if power is not None else (body.power if body else 0.1)
    eff_light = light if light is not None else (body.light if body else "H")
    return await _rpc_request(
        client.calibrate(type=eff_type, src=eff_src, dst=eff_dst, power=eff_power, light=eff_light),
        operation="Calibration",
        context=f"src={eff_src} dst={eff_dst}",
    )


@router.post(
    "/longlived",
    summary="Submit a long-lived experiment",
    tags=["Experiments"],
)
async def longlived_submit(
    nodes: Optional[List[str]] = Query(None),
    exp_type: Optional[str] = Query(None),
    schedule: Union[LongLivedSubmitBody, LongLivedScheduleParams] = Body(...),
    owner: Optional[str] = Query(None),
    pairs: Optional[int] = Query(None),
    bell_state: Optional[str] = Query(None),
    fidelity: Optional[float] = Query(None),
    rate: Optional[float] = Query(None),
    sequence_duration_sec: Optional[float] = Query(None),
    user: Optional[dict] = Depends(require_user),
):
    body_obj = schedule if isinstance(schedule, LongLivedSubmitBody) else None
    eff_nodes: List[str] = []
    if nodes:
        eff_nodes = [n.strip() for n in nodes if isinstance(n, str) and n.strip()]
    elif body_obj is not None:
        if isinstance(body_obj.nodes, list):
            eff_nodes = [str(n).strip() for n in body_obj.nodes if str(n).strip()]
        elif isinstance(body_obj.nodes, str):
            eff_nodes = [n.strip() for n in body_obj.nodes.split(",") if n.strip()]
        elif body_obj.src and body_obj.dst:
            eff_nodes = [body_obj.src.strip(), body_obj.dst.strip()]
    if not eff_nodes:
        raise HTTPException(status_code=422, detail="'nodes' (or 'src' and 'dst') are required for long-lived experiment")

    eff_exp_type = exp_type or (body_obj.exp_type if body_obj and body_obj.exp_type else "entanglement")
    req_owner = owner if owner is not None else (body_obj.owner if body_obj else None)
    effective_owner = (
        req_owner
        if (isinstance(user, dict) and user.get("role") == "admin" and req_owner)
        else (user.get("username") if isinstance(user, dict) else req_owner)
    )
    eff_pairs = pairs if pairs is not None else (body_obj.pairs if body_obj else None)
    eff_bell_state = bell_state if bell_state is not None else (body_obj.bell_state if body_obj else None)
    eff_fidelity = fidelity if fidelity is not None else (body_obj.fidelity if body_obj else None)
    eff_rate = rate if rate is not None else (body_obj.rate if body_obj else None)
    eff_seq_dur = (
        sequence_duration_sec
        if sequence_duration_sec is not None
        else (body_obj.sequence_duration_sec if body_obj else None)
    )

    if isinstance(schedule, LongLivedScheduleParams):
        sched_dict = schedule.model_dump(exclude_none=True)
    elif body_obj is not None and body_obj.schedule is not None:
        sched_dict = body_obj.schedule.model_dump(exclude_none=True)
    else:
        try:
            validated_sched = LongLivedScheduleParams(
                **{k: getattr(schedule, k) for k in LongLivedScheduleParams.model_fields}
            )
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        sched_dict = validated_sched.model_dump(exclude_none=True)

    ret = await _rpc_request(
        client.longLivedExperiment(
            nodes=eff_nodes,
            exp_type=eff_exp_type,
            schedule=sched_dict,
            owner=effective_owner,
            pairs=eff_pairs,
            bell_state=eff_bell_state,
            fidelity=eff_fidelity,
            rate=eff_rate,
            sequence_duration_sec=eff_seq_dur,
        ),
        operation="Long-lived experiment",
        context=f"exp_type={eff_exp_type} nodes={eff_nodes}",
    )
    _track_submitted_owner(ret, effective_owner)
    return ret


@router.get("/longlived/{rid}", summary="Query a long-lived experiment", tags=["Experiments"])
async def longlived_query(
    rid: str,
    action: str = Query("status"),
    limit: Optional[int] = Query(None),
    offset: Optional[int] = Query(None),
    since_seq: Optional[int] = Query(None),
    yield_nodes: Optional[bool] = Query(None),
    user: Optional[dict] = Depends(require_user),
):
    await _assert_experiment_access(rid, user)
    return await _rpc_request(
        client.queryLongLivedExperiment(
            rid=rid, action=action, limit=limit, offset=offset, since_seq=since_seq, yield_nodes=yield_nodes
        ),
        operation="Query long-lived experiment",
        context=f"rid={rid} action={action}",
    )


@router.post("/experiments/{expid}/pause", summary="Pause a long-lived experiment", tags=["Experiments"])
async def pause_experiment(
    expid: str,
    yield_nodes: Optional[bool] = Query(None),
    user: Optional[dict] = Depends(require_user),
):
    await _assert_experiment_access(expid, user)
    return await _rpc_request(
        client.pauseExperiment(expid, yield_nodes=yield_nodes),
        operation="Pause experiment",
        context=f"expid={expid}",
    )


@router.post("/experiments/{expid}/resume", summary="Resume a paused long-lived experiment", tags=["Experiments"])
async def resume_experiment(expid: str, user: Optional[dict] = Depends(require_user)):
    await _assert_experiment_access(expid, user)
    return await _rpc_request(
        client.resumeExperiment(expid),
        operation="Resume experiment",
        context=f"expid={expid}",
    )


@router.post("/experiments/{expid}/cancel", summary="Cancel a long-lived experiment", tags=["Experiments"])
async def cancel_experiment(expid: str, user: Optional[dict] = Depends(require_user)):
    await _assert_experiment_access(expid, user)
    return await _rpc_request(
        client.cancelExperiment(expid),
        operation="Cancel experiment",
        context=f"expid={expid}",
    )


@router.get("/experiments/{expid}/ticks", summary="Get long-lived experiment ticks", tags=["Experiments"])
async def get_experiment_ticks(
    expid: str,
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    since_seq: Optional[int] = Query(None),
    user: Optional[dict] = Depends(require_user),
):
    await _assert_experiment_access(expid, user)
    return await _rpc_request(
        client.getExperimentTicks(expid, limit=limit, offset=offset, since_seq=since_seq),
        operation="Fetch experiment ticks",
        context=f"expid={expid}",
    )


@router.post(
    "/calibration/periodic",
    summary="Start periodic link calibration",
    tags=["Calibrations"],
    dependencies=[Depends(require_admin)],
)
async def start_periodic_calibration(
    src: str = Query(...),
    dst: str = Query(...),
    periodicity_sec: float = Query(..., gt=0),
    type: int = Query(1),
    power: float = Query(0.1),
    light: str = Query("H"),
    early_shift_sec: Optional[float] = Query(None),
    max_delay_sec: Optional[float] = Query(None),
    duration_sec: Optional[float] = Query(None),
    in_band: bool = Query(True),
):
    return await _rpc_request(
        client.startPeriodicCalibration(
            src=src,
            dst=dst,
            periodicity_sec=periodicity_sec,
            type=type,
            power=power,
            light=light,
            early_shift_sec=early_shift_sec,
            max_delay_sec=max_delay_sec,
            duration_sec=duration_sec,
            in_band=in_band,
        ),
        operation="Start periodic link calibration",
        context=f"src={src} dst={dst}",
    )


@router.delete(
    "/calibration/periodic/{policy_id}",
    summary="Stop periodic link calibration",
    tags=["Calibrations"],
    dependencies=[Depends(require_admin)],
)
async def stop_periodic_calibration(policy_id: str):
    return await _rpc_request(
        client.stopPeriodicCalibration(policy_id),
        operation="Stop periodic link calibration",
        context=f"policy_id={policy_id}",
    )


@router.get(
    "/calibration/periodic",
    summary="List active periodic link calibrations",
    tags=["Calibrations"],
    dependencies=[Depends(require_admin)],
)
async def list_periodic_calibrations(src: Optional[str] = Query(None), dst: Optional[str] = Query(None)):
    return await _rpc_request(
        client.listPeriodicCalibrations(src=src, dst=dst),
        operation="List periodic link calibrations",
        context=f"src={src} dst={dst}",
    )


@router.get("/calibration", dependencies=[Depends(require_admin)])
@router.get(
    "/calibration/{calid}",
    summary="Get calibration information",
    tags=["Calibrations"],
    dependencies=[Depends(require_admin)],
)
async def get_calibrations(calid: str = None, last: bool = False):
    """Get calibration records (admin only)."""
    return await _rpc_request(
        client.getCalibration(calid=calid, last=last),
        operation="Fetch calibration",
        context=f"calid={calid}",
    )


# ── Admin-Only User Management ───────────────────────────────────────────

@router.get("/users", summary="List all users", tags=["Users"], dependencies=[Depends(require_admin)])
async def list_users():
    """List all users (admin only)."""
    db = get_user_db()
    return get_users(db)


@router.post("/users", summary="Create a user", tags=["Users"], dependencies=[Depends(require_admin)])
async def add_user(body: CreateUserRequest):
    """Create a new user (admin only)."""
    db = get_user_db()
    try:
        return create_user(db, body.username, body.email, body.password, body.role)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/users/{username}", summary="Delete a user", tags=["Users"])
async def remove_user(username: str, user: Optional[dict] = Depends(require_admin)):
    """Delete a user (admin only)."""
    if isinstance(user, dict) and username == user.get("username"):
        raise HTTPException(status_code=400, detail="Cannot delete your own active admin account")
    db = get_user_db()
    if not delete_user(db, username):
        raise HTTPException(status_code=404, detail=f"User '{username}' not found")
    return {"detail": f"User '{username}' deleted"}
