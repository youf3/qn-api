import logging
import uuid
from fastapi import Body, Query, APIRouter, HTTPException
from fastapi.responses import JSONResponse
from typing import List, Optional, Union
from enum import Enum
from pydantic import BaseModel
from common.config import Config
from common import constants as CONSTANT
from .core.mq.qnrpc import QuantNetClient
from .core.linkstate import get_link_states
from api.auth import get_user_db, get_users, create_user, delete_user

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


# ── Centralised error handling ───────────────────────────────────────────

async def _rpc_request(coro, *, operation: str = "RPC request",
                       context: str = ""):
    """
    Execute an RPC coroutine with unified error handling.

    Parameters
    ----------
    coro : awaitable
        The already-constructed coroutine to await
        (e.g. ``client.getNode(ID)``).
    operation : str
        Human-readable name of the operation
        (used in error messages).
    context : str
        Additional context for log messages
        (e.g. parameter values).

    Returns
    -------
    The result of the coroutine on success, or a JSONResponse
    on failure.
    """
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


# ── Endpoints ────────────────────────────────────────────────────────────

@router.get("/node")
@router.get("/node/{ID}", summary="Get node information", tags=["Nodes"])
async def get_nodes(ID: str = None):
    """
    Get the information of the given node
    - **ID**: the node id, e.g. "LBNL-Q". If blank, return all nodes
    """
    ret = await _rpc_request(
        client.getNode(ID),
        operation="Fetch node info",
        context=f"ID={ID}"
    )
    if isinstance(ret, JSONResponse):
        return ret
    return ret.get("value", list())


@router.get("/topology", summary="Get topology", tags=["Nodes"])
async def get_topo(full: bool = False):
    """
    Get the topology
    """
    return await _rpc_request(
        client.getInfo(info={"type": CONSTANT.InfoType.TOPO}, full=full),
        operation="Fetch topology"
    )


@router.post(
    "/pingpong",
    summary="Send pings to a list of remotes",
    tags=["PingPong"]
)
async def pingpong(remotes: List[str] = Query(None),
                   iterations: int = 5):
    """
    Send pings to a list of remotes
    - **remotes**: the name list of remote nodes
    """
    request = {
        'type': 'ping',
        'destinations': remotes,
        'iterations': iterations,
        'token': uuid.uuid4().hex
    }
    return await _rpc_request(
        client.pingpong(request),
        operation="Ping",
        context=f"remotes={remotes}"
    )


@router.post(
    "/calibrate",
    summary="Run a calibration process",
    tags=["Calibrations"]
)
async def calibrate(type: int, src: str, dst: str,
                    power: float, light: str):
    """
    Run a calibration process with all the information
    - **src**: the name of source agent
    - **dst**: the name of destination agent
    - **power**: the power in W (watt), e.g. "0.1"
    - **light**: light signal, either "D" or "H"
    """
    return await _rpc_request(
        client.calibrate(
            type=type, src=src, dst=dst,
            power=power, light=light
        ),
        operation="Calibration",
        context=f"src={src} dst={dst}"
    )


@router.post("/calibration/periodic", summary="Start periodic link calibration", tags=["Calibrations"])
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
    "/calibration/periodic/{policy_id}", summary="Stop periodic link calibration", tags=["Calibrations"]
)
async def stop_periodic_calibration(policy_id: str):
    return await _rpc_request(
        client.stopPeriodicCalibration(policy_id),
        operation="Stop periodic link calibration",
        context=f"policy_id={policy_id}",
    )


@router.get("/calibration/periodic", summary="List active periodic link calibrations", tags=["Calibrations"])
async def list_periodic_calibrations(src: Optional[str] = Query(None), dst: Optional[str] = Query(None)):
    return await _rpc_request(
        client.listPeriodicCalibrations(src=src, dst=dst),
        operation="List periodic link calibrations",
        context=f"src={src} dst={dst}",
    )


@router.get("/calibration")
@router.get(
    "/calibration/{calid}",
    summary="Get calibration information",
    tags=["Calibrations"]
)
async def get_calibrations(calid: str = None,
                           last: bool = False):
    """
    Get the information of the given calibration,
    latest one or all calibrations
    - **calid**: the calibration id,
      e.g. "6cc93232d75f4f08b598a9d4f6f5bf10".
      If blank, return all calibrations
    - **last**: if true, get the latest calibration
    """
    return await _rpc_request(
        client.getCalibration(calid=calid, last=last),
        operation="Fetch calibration",
        context=f"calid={calid}"
    )


@router.get(
    "/experiments",
    response_model=List[Experiment],
    tags=["Experiments"]
)
@router.get(
    "/experiments/{expid}",
    response_model=List[Experiment],
    summary="Get experiment information",
    tags=["Experiments"]
)
async def get_experiments(
    expid: str = None,
    last: bool = False,
    request: bool = False,
    agent_id: str = None
):
    """
    Get the information of the given experiment,
    latest one or all experiments
    - **expid**: the experiment id. If blank,
      return all experiments
    - **last**: if true, get the latest experiment
    - **request**: if true, return the original
      request instead of the experiment
    - **agent_id**: the agent id to filter
      experiments by
    """
    return await _rpc_request(
        client.getExperiment(
            ID=expid, last=last, request=request,
            agent_id=agent_id
        ),
        operation="Fetch experiments",
        context=f"expid={expid}"
    )


@router.get("/tasks", summary="Get agent task results", tags=["Tasks"])
async def get_tasks(agent_id: str = None):
    """
    Get the local task results (calibrations)
    - **agent_id**: the agent id to filter tasks by
    """
    return await _rpc_request(
        client.getAgentTask(agent_id=agent_id),
        operation="Fetch tasks",
        context=f"agent_id={agent_id}"
    )


@router.post("/bsm")
async def bsm(src: List[str] = Query(None), rate: float = 10,
              duration: float = 120, owner: str = None):
    return await _rpc_request(
        client.bsmExperiment(
            nodes=src, rate=rate,
            duration=duration, owner=owner
        ),
        operation="BSM experiment",
        context=f"src={src}"
    )


@router.post("/spg")
async def spg(src: List[str] = Query(None), rate: float = 10,
              duration: float = 120, owner: str = None):
    return await _rpc_request(
        client.singlePhotonGeneration(
            nodes=src, rate=rate,
            duration=duration, owner=owner
        ),
        operation="Single photon generation",
        context=f"src={src}"
    )


@router.post("/egp")
async def egp(src: str, dst: str, pairs: int,
              bellState: str, fidelity: float,
              owner: str = None):
    return await _rpc_request(
        client.entanglementGeneration(
            src=src, dst=dst, pairs=pairs,
            bellState=bellState, fidelity=fidelity,
            owner=owner
        ),
        operation="Entanglement generation",
        context=f"src={src} dst={dst}"
    )


@router.post("/longlived", summary="Submit a long-lived experiment", tags=["Experiments"])
async def longlived_submit(
    nodes: List[str] = Query(...),
    exp_type: str = Query("entanglement"),
    schedule: LongLivedScheduleParams = Body(...),
    owner: Optional[str] = Query(None),
    pairs: Optional[int] = Query(None),
    bell_state: Optional[str] = Query(None),
    fidelity: Optional[float] = Query(None),
    rate: Optional[float] = Query(None),
    sequence_duration_sec: Optional[float] = Query(None),
):
    return await _rpc_request(
        client.longLivedExperiment(
            nodes=nodes,
            exp_type=exp_type,
            schedule=schedule.model_dump(exclude_none=True),
            owner=owner,
            pairs=pairs,
            bell_state=bell_state,
            fidelity=fidelity,
            rate=rate,
            sequence_duration_sec=sequence_duration_sec,
        ),
        operation="Long-lived experiment",
        context=f"exp_type={exp_type} nodes={nodes}",
    )


@router.get("/longlived/{rid}", summary="Query a long-lived experiment", tags=["Experiments"])
async def longlived_query(
    rid: str,
    action: str = Query("status"),
    limit: Optional[int] = Query(None),
    offset: Optional[int] = Query(None),
    since_seq: Optional[int] = Query(None),
    yield_nodes: Optional[bool] = Query(None),
):
    return await _rpc_request(
        client.queryLongLivedExperiment(
            rid=rid, action=action, limit=limit, offset=offset, since_seq=since_seq, yield_nodes=yield_nodes
        ),
        operation="Query long-lived experiment",
        context=f"rid={rid} action={action}",
    )


@router.post("/experiments/{expid}/pause", summary="Pause a long-lived experiment", tags=["Experiments"])
async def pause_experiment(expid: str, yield_nodes: Optional[bool] = Query(None)):
    return await _rpc_request(
        client.pauseExperiment(expid, yield_nodes=yield_nodes),
        operation="Pause experiment",
        context=f"expid={expid}",
    )


@router.post("/experiments/{expid}/resume", summary="Resume a paused long-lived experiment", tags=["Experiments"])
async def resume_experiment(expid: str):
    return await _rpc_request(
        client.resumeExperiment(expid),
        operation="Resume experiment",
        context=f"expid={expid}",
    )


@router.post("/experiments/{expid}/cancel", summary="Cancel a long-lived experiment", tags=["Experiments"])
async def cancel_experiment(expid: str):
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
):
    return await _rpc_request(
        client.getExperimentTicks(expid, limit=limit, offset=offset, since_seq=since_seq),
        operation="Fetch experiment ticks",
        context=f"expid={expid}",
    )


# ── User Management ──────────────────────────────────────────────────────

class CreateUserRequest(BaseModel):
    username: str
    email: str
    password: str
    role: str = "user"


@router.get("/users", summary="List all users", tags=["Users"])
async def list_users():
    """List all users (admin only — enforced at the route level in main.py)."""
    db = get_user_db()
    return get_users(db)


@router.post("/users", summary="Create a user", tags=["Users"])
async def add_user(body: CreateUserRequest):
    """Create a new user (admin only).

    Enforced at the route level in main.py.
    """
    db = get_user_db()
    try:
        return create_user(db, body.username, body.email,
                           body.password, body.role)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/users/{username}", summary="Delete a user",
               tags=["Users"])
async def remove_user(username: str):
    """Delete a user (admin only).

    Enforced at the route level in main.py.
    """
    db = get_user_db()
    if not delete_user(db, username):
        raise HTTPException(
            status_code=404,
            detail=f"User '{username}' not found"
        )
    return {"detail": f"User '{username}' deleted"}


@router.get("/link_states", summary="Get all link states", tags=["Topology"])
async def fetch_link_states():
    """Get current link states from LinkState DB collection."""
    states = await get_link_states()
    return states
