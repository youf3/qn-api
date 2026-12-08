"""Authenticated WebSocket bridge replacing anonymous browser MQTT connections."""

import json
import logging
from typing import Optional
from urllib.parse import urlparse
import uuid

from fastapi import WebSocket
from pymongo import MongoClient
from quantnet_mq.msgserver import MsgServer

from common.config import Config

logger = logging.getLogger(__name__)

_SHARED_MONITOR_EVENTS = {
    "agentHeartbeat",
    "agentState",
    "linkStateUpdate",
    "agentTaskSchedulerPhase",
    "agentTaskSchedulerTask",
    "agentTaskResult",
}


class MqttWebSocketBridge:
    """Subscribes once to MQTT events via authenticated MsgServer and fans out per-user over /api/ws."""

    def __init__(self, config: Optional[Config] = None):
        self._config = config or Config()
        self._clients: dict[WebSocket, dict] = {}
        self._owner_cache: dict[str, str] = {}
        self._request_coll = None
        self._msgserver: Optional[MsgServer] = None
        self._started = False

    def register_owner(self, exp_id: str, owner: str) -> None:
        """Cache ownership mapping immediately upon experiment RPC submission."""
        if exp_id and owner:
            self._owner_cache[str(exp_id)] = str(owner)

    def _get_request_collection(self):
        if self._request_coll is not None:
            return self._request_coll
        try:
            uri = self._config.mongo_uri
            db_name = urlparse(uri).path.lstrip("/") or "quantnet"
            client = MongoClient(uri, serverSelectionTimeoutMS=2000)
            self._request_coll = client[db_name]["Request"]
        except Exception as exc:
            logger.debug("WS bridge unable to connect to Request collection: %s", exc)
            self._request_coll = None
        return self._request_coll

    def _resolve_owner(self, exp_id: str, data: Optional[dict] = None) -> Optional[str]:
        if not exp_id:
            return None
        exp_key = str(exp_id)
        if isinstance(data, dict):
            inline_owner = data.get("owner") or (data.get("parameters") or {}).get("owner")
            if inline_owner:
                self._owner_cache[exp_key] = str(inline_owner)
                return str(inline_owner)

        cached = self._owner_cache.get(exp_key)
        if cached:
            return cached

        coll = self._get_request_collection()
        if coll is not None:
            try:
                doc = coll.find_one({"id": exp_key}, {"owner": 1, "_id": 0})
                if doc and doc.get("owner"):
                    owner = str(doc["owner"])
                    self._owner_cache[exp_key] = owner
                    return owner
            except Exception as exc:
                logger.debug("Owner lookup failed for %s: %s", exp_key, exc)
        return None

    def can_deliver(self, user: dict, topic: str, data: dict) -> bool:
        """Return True if the authenticated WebSocket user is authorized to receive this MQTT event."""
        if user.get("role") == "admin":
            return True

        username = user.get("username")
        if not username:
            return False

        if topic.startswith("calibration-"):
            return False

        if topic.startswith("pong-"):
            return True

        if topic.startswith("experiment-"):
            exp_id = topic.removeprefix("experiment-")
            return self._resolve_owner(exp_id, data) == username

        if topic == "experiment_data":
            exp_id = str(data.get("expid") or data.get("rid") or "")
            return bool(exp_id) and self._resolve_owner(exp_id, data) == username

        if topic == "monitor":
            msg_field = str(data.get("message") or "").lower()
            if msg_field == "agentcalibrationresponse":
                return False

            event_type = data.get("eventType")
            if event_type in _SHARED_MONITOR_EVENTS:
                return True
            if event_type in ("experimentResult", "experimentTick"):
                val = data.get("value") if isinstance(data.get("value"), dict) else {}
                exp_id = str(data.get("rid") or val.get("exp_id") or "")
                return bool(exp_id) and self._resolve_owner(exp_id, data) == username
            if data.get("rtype"):
                exp_id = str(data.get("rid") or "")
                return bool(exp_id) and self._resolve_owner(exp_id, data) == username
            return False

        return False

    async def start(self) -> None:
        if self._started:
            return
        mq_kwargs = (
            self._config.mq_connection_kwargs()
            if hasattr(self._config, "mq_connection_kwargs")
            else {"host": self._config.mq_broker_host, "port": self._config.mq_broker_port}
        )
        self._msgserver = MsgServer(
            f"quant-net-api-ws-{uuid.uuid4().hex}",
            **mq_kwargs,
        )
        # Register single-level wildcard before start() so gmqtt subscribes on connect.
        self._msgserver.subscribe("+", self._on_mqtt_message)
        await self._msgserver.start()
        self._started = True

    async def stop(self) -> None:
        self._started = False
        for ws in list(self._clients.keys()):
            try:
                await ws.close()
            except Exception:
                pass
        self._clients.clear()
        if self._msgserver is not None:
            try:
                await self._msgserver.stop()
            except Exception:
                pass
            self._msgserver = None

    def register_client(self, ws: WebSocket, user: dict) -> None:
        self._clients[ws] = user

    def unregister_client(self, ws: WebSocket) -> None:
        self._clients.pop(ws, None)

    async def _on_mqtt_message(self, payload_str: str, topic: str = "monitor") -> None:
        if not self._clients:
            return
        try:
            data = json.loads(payload_str)
        except (TypeError, json.JSONDecodeError):
            return

        if not isinstance(data, dict):
            return

        frame = json.dumps({"topic": topic, "payload": payload_str})
        stale: list[WebSocket] = []
        for ws, user in list(self._clients.items()):
            try:
                if self.can_deliver(user, topic, data):
                    await ws.send_text(frame)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.unregister_client(ws)


ws_bridge = MqttWebSocketBridge()


def register_experiment_owner(exp_id: str, owner: str) -> None:
    """Record ownership for immediate WebSocket event authorization."""
    ws_bridge.register_owner(exp_id, owner)
