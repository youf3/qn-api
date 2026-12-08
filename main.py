import argparse
import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import time

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from fastapi.openapi.utils import get_openapi
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.security import OAuth2PasswordRequestForm
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from networkx import node_link_graph
from pyvis import network as net
import uvicorn

from api.auth import authenticate_user, get_user_db, issue_qncp_jwt, seed_admin_user
from api.core.linkstate import get_link_states
from api.deps import extract_request_token, resolve_user_from_token
from api.router import (
    _exp_owner,
    client,
    get_calibrations,
    get_experiments,
    get_nodes,
    get_owned_experiment_ids,
    get_topo,
    router as APIRouter,
)
from api.ws_bridge import ws_bridge
from common.config import Config
from quantnet_controller.common.constants import CalibrationType

# Resolve asset directories relative to this file so the app works
# both when run from the repo root and when installed as a package.
_BASE_DIR = Path(__file__).resolve().parent


@asynccontextmanager
async def lifespan(app):
    # Seed admin user on startup
    try:
        db = get_user_db(config)
        seed_admin_user(db, config=config)
    except Exception as e:
        print(
            f"Warning: MongoDB initialization failed: {e}. "
            "Continuing without auth database."
        )
    try:
        # Try to connect to MQTT with a 5-second timeout
        await asyncio.wait_for(client.openConnection(), timeout=5)
    except asyncio.TimeoutError:
        print("Warning: MQTT client connection timed out. Continuing without MQTT.")
    except Exception as e:
        print(f"Warning: MQTT client connection failed: {e}. Continuing without MQTT.")

    try:
        await asyncio.wait_for(ws_bridge.start(), timeout=5)
    except asyncio.TimeoutError:
        print("Warning: WebSocket MQTT bridge connection timed out.")
    except Exception as e:
        print(f"Warning: WebSocket MQTT bridge failed to start: {e}.")

    yield

    try:
        await ws_bridge.stop()
    except Exception:
        pass
    try:
        await client.closeConnection()
    except Exception:
        pass


config = Config()
app = FastAPI(lifespan=lifespan)

app.include_router(APIRouter, prefix="/api", tags=["api"])
app.mount("/static", StaticFiles(directory=_BASE_DIR / "static"), name="static")

templates = Jinja2Templates(directory=_BASE_DIR / "templates")


class NotAuthenticatedException(Exception):
    pass


def exc_handler(request, exc):
    return RedirectResponse(url="/login")


app.add_exception_handler(NotAuthenticatedException, exc_handler)


async def get_optional_html_user(request: Request):
    """Return authenticated user dict from cookie/Bearer token, or None."""
    token = extract_request_token(request)
    if not token:
        return None
    try:
        return resolve_user_from_token(token, config)
    except HTTPException:
        return None


async def require_html_user(request: Request) -> dict:
    """FastAPI dependency for Jinja HTML views: redirects to /login when unauthenticated."""
    user = await get_optional_html_user(request)
    if not user:
        raise NotAuthenticatedException()
    return user


def _apply_link_state_styling(edge, state):
    """
    Apply width, opacity, dashes, and color to an edge dict based on link state.
    Preserves the edge base color ('blue' for quantum, 'purple' for classical).
    """
    is_quantum = edge.get("channel_type") == "quantum"
    base_color = edge.get("base_color") or ("blue" if is_quantum else "purple")

    if state == "QUANTUM_UP":
        edge["width"] = 3
        edge["opacity"] = 1.0
        edge["dashes"] = False
        edge["color"] = base_color
    elif state == "CONTROL_UP":
        edge["width"] = 2
        edge["opacity"] = 1.0
        edge["dashes"] = False
        edge["color"] = base_color
    elif state == "INIT":
        edge["width"] = 1
        edge["opacity"] = 0.5
        edge["dashes"] = [5, 5]
        edge["color"] = base_color
    else:  # DOWN or unknown
        edge["width"] = 1
        edge["opacity"] = 0.3
        edge["dashes"] = [2, 4]
        edge["color"] = "#cccccc"


async def _get_topology():
    edge_style_map = {
        "quantum": {"color": "blue", "dashes": False},
        "classical": {"color": "purple", "dashes": False},
    }

    node_style_map = {
        "OpticalSwitch": {"mass": 10}
    }

    data = await get_topo()
    if isinstance(data, JSONResponse):
        raise RuntimeError("Topology request failed (controller unavailable)")
    data = data[0] if len(data) == 1 else data
    nxg = node_link_graph(data, edges="edges")
    g = net.Network(directed=True, cdn_resources="in_line")
    g.from_nx(nxg)
    for node in g.nodes:
        node.pop("group", None)
        node["physics"] = True
        node["color"] = "grey"
        node.update(node_style_map.get(node.get("type"), {}))
    for edge in g.edges:
        raw_type = str(edge.get("title", "")).lower()
        edge_type = "quantum" if raw_type == "quantum" else "classical"
        style = edge_style_map[edge_type]
        edge["channel_type"] = edge_type
        edge["base_color"] = style["color"]
        edge.update(style)
    g.set_edge_smooth("dynamic")

    # Fetch initial link states and annotate edges
    link_states = await get_link_states()
    link_state_map = {}
    for ls in link_states:
        src = ls.get("src_cid")
        dst = ls.get("dst_cid")
        is_q_val = ls.get("is_quantum")
        has_type_info = is_q_val is not None or bool(ls.get("channel_id"))
        is_quantum = (
            bool(is_q_val)
            if is_q_val is not None
            else (
                "quantum" in (ls.get("channel_id") or "").lower()
                or ls.get("state") == "QUANTUM_UP"
            )
        )
        key = (src, dst, is_quantum)
        state_rank = {"QUANTUM_UP": 4, "CONTROL_UP": 3, "INIT": 2, "DOWN": 1}
        existing = link_state_map.get(key)
        if not existing or state_rank.get(ls.get("state"), 0) >= state_rank.get(existing.get("state"), 0):
            link_state_map[key] = ls
        if not has_type_info:
            fallback_key = (src, dst)
            existing_fb = link_state_map.get(fallback_key)
            if not existing_fb or state_rank.get(ls.get("state"), 0) >= state_rank.get(existing_fb.get("state"), 0):
                link_state_map[fallback_key] = ls

    node_ids = {n.get("id") for n in g.nodes if n.get("id")}
    existing_edge_keys = {
        (e.get("from"), e.get("to"), e.get("channel_type", "classical"))
        for e in g.edges
    }
    existing_pairs = {(e.get("from"), e.get("to")) for e in g.edges}
    for key, ls in link_state_map.items():
        if len(key) != 3:
            continue
        src, dst, is_quantum = key
        if not src or not dst or src not in node_ids or dst not in node_ids:
            continue
        edge_type = "quantum" if is_quantum else "classical"
        if (src, dst, edge_type) in existing_edge_keys:
            continue
        if ls.get("is_quantum") is None and (src, dst) in existing_pairs:
            continue
        style = edge_style_map[edge_type]
        new_edge = {
            "from": src,
            "to": dst,
            "arrows": "to",
            "channel_type": edge_type,
            "base_color": style["color"],
            **style,
        }
        g.edges.append(new_edge)
        existing_edge_keys.add((src, dst, edge_type))
        existing_pairs.add((src, dst))

    for edge in g.edges:
        src = edge.get("from")
        dst = edge.get("to")
        edge_type = edge.get("channel_type", "classical")
        is_q_edge = edge_type == "quantum"
        ls = link_state_map.get((src, dst, is_q_edge)) or link_state_map.get((src, dst))
        state = ls.get("state", "DOWN") if ls else "DOWN"
        _apply_link_state_styling(edge, state)
        if ls and is_q_edge:
            probe_info = ls.get("last_probe_info") or {}
            tx = ls.get("probe_tx_count") or ls.get("probe_rx_count") or 0
            tof = probe_info.get("tof")
            vlink = probe_info.get("vlink")
            tip = f"quantum ({state})"
            if tx:
                tip += f" | Probes: {tx}"
            if tof is not None:
                tip += f" | ToF: {float(tof) * 1000:.2f}ms"
            if vlink:
                tip += f" | {vlink}"
            edge["title"] = tip
        else:
            edge["title"] = f"{edge_type} ({state})"

    g.repulsion()
    return {
        "nodes": g.nodes,
        "edges": g.edges,
        "num_nodes": data.get("num_nodes"),
        "num_qubits": data.get("num_qubits"),
        "num_channels": data.get("num_channels"),
    }


async def _dashboard(request: Request, user: dict):
    role = user.get("role", "user")
    payload = {
        "login": True,
        "user": user.get("email"),
        "username": user.get("username"),
        "role": role,
        "data": dict(),
    }

    topo = {
        "nodes": [],
        "edges": [],
        "num_nodes": 0,
        "num_qubits": 0,
        "num_channels": 0,
    }
    nodes = []
    experiments = []
    calibrations = []
    link_states = []
    alert = None

    try:
        topo = await _get_topology()
        link_states = await get_link_states()
        result = await get_nodes()
        nodes = result if not isinstance(result, JSONResponse) else nodes
        state_color_map = {
            "IN_SPEC": "#32CD32",
            "OUT_OF_SPEC": "orange",
            "PARTIAL_OUT_OF_SPEC": "orange",
            "UNKNOWN": "grey",
        }
        now_ts = time.time()
        unknown_nodes = set()
        for n in nodes:
            if not isinstance(n, dict):
                continue
            nid = n.get("systemSettings", {}).get("ID")
            raw_state = (n.get("state") or {}).get("value") if isinstance(n.get("state"), dict) else None
            if "last_seen" in n:
                try:
                    ls_val = float(n.get("last_seen") or 0)
                except (TypeError, ValueError):
                    ls_val = 0.0
                if ls_val <= 0 or (now_ts - ls_val) > 20.0:
                    raw_state = "UNKNOWN"
            norm_state = (
                raw_state
                if raw_state in ("IN_SPEC", "OUT_OF_SPEC", "PARTIAL_OUT_OF_SPEC")
                else "UNKNOWN"
            )
            state_obj = dict(n.get("state")) if isinstance(n.get("state"), dict) else {}
            state_obj["value"] = norm_state
            n["state"] = state_obj
            if nid and norm_state == "UNKNOWN":
                unknown_nodes.add(nid)

        node_state_colors = {
            n.get("systemSettings", {}).get("ID"): state_color_map.get(
                n.get("state", {}).get("value"), "grey"
            )
            for n in nodes
            if isinstance(n, dict) and n.get("systemSettings", {}).get("ID")
        }
        for topo_node in topo.get("nodes", []):
            nid = topo_node.get("id")
            if nid in node_state_colors:
                topo_node["color"] = node_state_colors[nid]

        if unknown_nodes:
            for ls in link_states:
                if isinstance(ls, dict) and (
                    ls.get("src_cid") in unknown_nodes or ls.get("dst_cid") in unknown_nodes
                ):
                    ls["state"] = "DOWN"
            for edge in topo.get("edges", []):
                if edge.get("from") in unknown_nodes or edge.get("to") in unknown_nodes:
                    _apply_link_state_styling(edge, "DOWN")
                    edge_type = edge.get("channel_type", "classical")
                    edge["title"] = f"{edge_type} (DOWN)"

        result = await get_experiments(request=True, user=user)
        experiments = result if not isinstance(result, JSONResponse) else experiments

        if role == "admin":
            result = await get_calibrations()
            calibrations = result if not isinstance(result, JSONResponse) else calibrations
        else:
            calibrations = []
            username = user.get("username")
            owned_ids = get_owned_experiment_ids(username, config)
            experiments = [
                e for e in experiments
                if _exp_owner(e) == username or (isinstance(e, dict) and e.get("id") in owned_ids)
            ]
    except Exception:
        import traceback
        traceback.print_exc()
        alert = "Controller not responding"

    payload.update({
        "data": {
            "topology": topo,
            "experiments": experiments,
            "nodes": nodes,
            "calibrations": calibrations,
            "link_states": link_states,
            "cal_type_map": {m.value: m.label for m in CalibrationType},
            "request_types": config.request_types,
            "ws_host": config.mq_ws_host,
            "ws_port": config.mq_ws_port,
            "ws_path": config.ws_path,
            "use_paho_mqtt": config.use_paho_mqtt,
        }
    })

    if alert:
        payload.update({"alert": alert})
    return templates.TemplateResponse(request=request, name="main.html", context=payload)


@app.get("/health")
async def health():
    """Unauthenticated fast liveness endpoint for FABRIC Service Marketplace and load balancers."""
    return {"status": "ok"}


@app.websocket("/api/ws")
async def websocket_events(websocket: WebSocket):
    """Authenticated WebSocket stream delivering RBAC-filtered real-time MQTT events."""
    token = websocket.query_params.get("token") or websocket.cookies.get("access_token")
    if not token:
        await websocket.close(code=1008)
        return
    try:
        user = resolve_user_from_token(token, config)
    except HTTPException:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    ws_bridge.register_client(websocket, user)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        ws_bridge.unregister_client(websocket)


@app.get("/")
async def root(request: Request):
    user = await get_optional_html_user(request)
    if user:
        return RedirectResponse(url="/dashboard")
    return RedirectResponse(url="/login")


@app.get("/login")
async def login_page(request: Request, error: int = 0):
    user = await get_optional_html_user(request)
    if user:
        return RedirectResponse(url="/dashboard")
    return templates.TemplateResponse(request=request, name="login.html", context={"error": error})


@app.post("/login")
async def login(data: OAuth2PasswordRequestForm = Depends()):
    username = data.username
    password = data.password

    try:
        db = get_user_db(config)
        user = authenticate_user(db, username, password)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Authentication database unavailable: {exc}") from exc

    if not user:
        return RedirectResponse(url="/login?error=1", status_code=status.HTTP_302_FOUND)

    access_token = issue_qncp_jwt(user, config)
    resp = RedirectResponse(url="/dashboard", status_code=status.HTTP_302_FOUND)
    resp.set_cookie(
        key="access_token",
        value=access_token,
        httponly=True,
        samesite="lax",
        secure=config.cookie_secure,
        max_age=config.token_ttl_minutes * 60,
    )
    return resp


@app.get("/dashboard")
async def dashboard(request: Request, user: dict = Depends(require_html_user)):
    return await _dashboard(request, user)


@app.get("/dashboard/{page}")
async def dashboard_subpage(page: str, user: dict = Depends(require_html_user)):
    allowed = {"topology", "links", "experiments", "debug"}
    target = page.lower() if page.lower() in allowed else "topology"
    return RedirectResponse(url=f"/dashboard#{target}")


@app.get("/admin/users")
async def admin_users_page(request: Request, user: dict = Depends(require_html_user)):
    if user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return templates.TemplateResponse(
        request=request,
        name="admin_users.html",
        context={"login": True, "user": user.get("email"), "role": "admin"},
    )


@app.get("/logout")
async def logout(request: Request):
    response = RedirectResponse(url="/login")
    response.delete_cookie("access_token")
    return response


@app.get("/login_sso")
async def login_sso(request: Request):
    return RedirectResponse(url="/login")


def custom_openapi():
    if app.openapi_schema:
        return app.openapi_schema
    openapi_schema = get_openapi(
        title="Quant-Net API",
        version="0.1.0",
        description="The web API that interfaces **Quant-Net Controller**.",
        routes=app.routes,
    )
    openapi_schema["info"]["x-logo"] = {
        "url": "https://fastapi.tiangolo.com/img/logo-margin/logo-teal.png"
    }
    app.openapi_schema = openapi_schema
    return app.openapi_schema


app.openapi = custom_openapi


def cli():
    """CLI entry point for the qn-api command."""
    parser = argparse.ArgumentParser(description="Run the Quant-Net API")
    parser.add_argument("--host", default="0.0.0.0", help="Host to bind")
    parser.add_argument("--port", type=int, default=8081, help="Port to bind")
    parser.add_argument(
        "--reload",
        action="store_true",
        default=False,
        help="Enable auto-reload on file changes (development only)",
    )
    args = parser.parse_args()
    uvicorn.run("main:app", host=args.host, port=args.port, reload=args.reload)


if __name__ == "__main__":
    cli()
