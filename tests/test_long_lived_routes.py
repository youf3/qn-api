import asyncio
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api import router as api_router
from api.deps import require_admin, require_user
from api.router import LongLivedScheduleParams


def test_long_lived_plugin_routes_and_control_endpoints():
    async def _run():
        sched = LongLivedScheduleParams(
            duration_sec=3600,
            interval_sec=60,
            tick_ttl_sec=600,
            micro_interval_us=50.0,
            micro_pulses=200,
            on_link_calibration="reject",
        )

        with patch.object(api_router.client, "longLivedExperiment", new_callable=AsyncMock) as mock_ll, \
             patch.object(api_router.client, "queryLongLivedExperiment", new_callable=AsyncMock) as mock_llq:
            mock_ll.return_value = {"status": {"code": 8, "value": "RUNNING"}, "rid": "ll-1"}
            res = await api_router.longlived_submit(
                nodes=["LBNL-Q", "UCB-Q"],
                exp_type="entanglement",
                schedule=sched,
                owner=None,
                pairs=None,
                bell_state=None,
                fidelity=None,
                rate=None,
                sequence_duration_sec=None,
                user={"username": "admin", "role": "admin"},
            )
            assert res["status"]["value"] == "RUNNING"
            mock_ll.assert_awaited_once()
            assert mock_ll.call_args.kwargs["schedule"]["tick_ttl_sec"] == 600
            assert mock_ll.call_args.kwargs["schedule"]["pause_extends_duration"] is True
            assert mock_ll.call_args.kwargs["schedule"]["micro_interval_us"] == 50.0
            assert mock_ll.call_args.kwargs["schedule"]["micro_pulses"] == 200
            assert mock_ll.call_args.kwargs["schedule"]["on_link_calibration"] == "reject"

            mock_llq.return_value = {"status": {"code": 8, "value": "RUNNING"}, "rid": "ll-1", "total": 2}
            qres = await api_router.longlived_query(
                "ll-1", action="ticks", limit=50, offset=0, since_seq=None, yield_nodes=None,
                user={"username": "admin", "role": "admin"},
            )
            assert qres["total"] == 2
            mock_llq.assert_awaited_once_with(
                rid="ll-1", action="ticks", limit=50, offset=0, since_seq=None, yield_nodes=None
            )

        with patch.object(api_router.client, "pauseExperiment", new_callable=AsyncMock) as mock_pause, \
             patch.object(api_router.client, "resumeExperiment", new_callable=AsyncMock) as mock_resume, \
             patch.object(api_router.client, "cancelExperiment", new_callable=AsyncMock) as mock_cancel, \
             patch.object(api_router.client, "getExperimentTicks", new_callable=AsyncMock) as mock_ticks:

            mock_pause.return_value = {"status": {"code": 9, "value": "PAUSED"}, "exp_id": "exp-1"}
            mock_resume.return_value = {"status": {"code": 8, "value": "RUNNING"}, "exp_id": "exp-1"}
            mock_cancel.return_value = {"status": {"code": 1, "value": "CANCELLED"}, "exp_id": "exp-1"}
            mock_ticks.return_value = {"status": {"code": 0, "value": "OK"}, "ticks": [{"seq": 0}], "total": 1}

            p = await api_router.pause_experiment("exp-1", yield_nodes=True, user={"username": "admin", "role": "admin"})
            mock_pause.assert_awaited_once_with("exp-1", yield_nodes=True)
            r = await api_router.resume_experiment("exp-1", user={"username": "admin", "role": "admin"})
            c = await api_router.cancel_experiment("exp-1", user={"username": "admin", "role": "admin"})
            t = await api_router.get_experiment_ticks(
                "exp-1", limit=50, offset=0, since_seq=None,
                user={"username": "admin", "role": "admin"},
            )

            assert p["status"]["code"] == 9
            assert r["status"]["code"] == 8
            assert c["status"]["code"] == 1
            assert t["total"] == 1
            mock_ticks.assert_awaited_once_with("exp-1", limit=50, offset=0, since_seq=None)

    asyncio.run(_run())


def test_fastapi_serialization_preserves_status_message_and_long_lived_state():
    app = FastAPI()
    app.include_router(api_router.router)
    app.dependency_overrides[require_user] = lambda: {"username": "alice", "role": "user"}
    client = TestClient(app)

    rejection = {
        "status": {
            "code": 5,
            "value": "INVALID_ARGUMENT",
            "message": "sequence_duration 2.5s exceeds inter-tick gap 1.90s",
        },
        "rid": "ll-rej-1",
    }
    exp_doc = {
        "id": "ll-run-1",
        "type": "longlivedRequest",
        "status": {"code": 9, "value": "PAUSED", "message": "manual pause"},
        "created_at": 1700000000.0,
        "updated_at": 1700000005.0,
        "long_lived_state": {"execution_mode": "periodic_burst", "seq_dur_sec": 0.4, "paused": True},
        "parameters": {"exp_name": "Long-Lived Entanglement", "path": ["LBNL-Q", "UCB-Q"], "owner": "alice"},
        "owner": "alice",
        "result": {"summary": {"ticks_completed": 3}},
    }

    with patch.object(api_router.client, "longLivedExperiment", new_callable=AsyncMock, return_value=rejection), \
         patch.object(api_router.client, "getExperiment", new_callable=AsyncMock, return_value=[exp_doc]):
        post_resp = client.post(
            "/longlived",
            params={"nodes": ["LBNL-Q", "UCB-Q"], "exp_type": "entanglement"},
            json={"duration_sec": 30, "interval_sec": 2.0},
        )
        assert post_resp.status_code == 200
        assert post_resp.json()["status"]["message"] == rejection["status"]["message"]

        get_resp = client.get("/experiments")
        assert get_resp.status_code == 200
        body = get_resp.json()
        assert len(body) == 1
        assert body[0]["status"]["message"] == "manual pause"
        assert body[0]["long_lived_state"]["seq_dur_sec"] == 0.4
        assert "longlivedRequest" in api_router.Config().request_types


def test_periodic_link_calibration_routes():
    app = FastAPI()
    app.include_router(api_router.router)
    app.dependency_overrides[require_user] = lambda: {"username": "admin", "role": "admin"}
    app.dependency_overrides[require_admin] = lambda: {"username": "admin", "role": "admin"}
    client = TestClient(app)

    with patch.object(
        api_router.client, "startPeriodicCalibration", new_callable=AsyncMock,
        return_value={"status": {"code": 0, "value": "OK"}, "calibrations": [{"id": "lcal-1"}]},
    ) as mock_start, patch.object(
        api_router.client, "listPeriodicCalibrations", new_callable=AsyncMock,
        return_value=[{"id": "lcal-1", "src": "LBNL-Q", "dst": "LBNL-BSM", "state": "IN_SPEC"}],
    ) as mock_list, patch.object(
        api_router.client, "stopPeriodicCalibration", new_callable=AsyncMock,
        return_value={"status": {"code": 0, "value": "OK"}, "calibrations": [{"id": "lcal-1", "active": False}]},
    ) as mock_stop:
        r_start = client.post(
            "/calibration/periodic",
            params={"src": "LBNL-Q", "dst": "LBNL-BSM", "periodicity_sec": 30.0, "in_band": "false"},
        )
        assert r_start.status_code == 200
        assert mock_start.await_args.kwargs["in_band"] is False

        r_list = client.get("/calibration/periodic", params={"src": "LBNL-Q"})
        assert r_list.status_code == 200
        mock_list.assert_awaited_once_with(src="LBNL-Q", dst=None)

        r_stop = client.delete("/calibration/periodic/lcal-1")
        assert r_stop.status_code == 200
        mock_stop.assert_awaited_once_with("lcal-1")


def test_long_lived_and_periodic_calibration_rbac():
    app = FastAPI()
    app.include_router(api_router.router)
    client = TestClient(app)

    # Non-admin user cannot call periodic calibration endpoints
    app.dependency_overrides[require_user] = lambda: {"username": "alice", "role": "user"}
    assert client.post(
        "/calibration/periodic",
        params={"src": "LBNL-Q", "dst": "LBNL-BSM", "periodicity_sec": 30.0},
    ).status_code == 403
    assert client.get("/calibration/periodic").status_code == 403
    assert client.delete("/calibration/periodic/lcal-1").status_code == 403

    # User cannot pause/resume/cancel or read ticks for another user's experiment
    bob_exp = [{"id": "exp-bob", "owner": "bob", "parameters": {"owner": "bob"}}]
    with patch.object(api_router, "get_owned_experiment_ids", return_value=set()), \
         patch.object(api_router.client, "getExperiment", new_callable=AsyncMock, return_value=bob_exp):
        assert client.post("/experiments/exp-bob/pause").status_code == 403
        assert client.get("/experiments/exp-bob/ticks").status_code == 403
        assert client.get("/longlived/exp-bob").status_code == 403

    # Non-admin cannot spoof owner on /longlived submission
    with patch.object(api_router.client, "longLivedExperiment", new_callable=AsyncMock, return_value={"rid": "ll-alice"}) as mock_ll:
        resp = client.post(
            "/longlived",
            params={"nodes": ["LBNL-Q", "UCB-Q"], "owner": "bob"},
            json={"duration_sec": 30, "interval_sec": 2.0},
        )
        assert resp.status_code == 200
        assert mock_ll.await_args.kwargs["owner"] == "alice"


def test_long_lived_marketplace_flat_body_and_service_config():
    app = FastAPI()
    app.include_router(api_router.router)
    app.dependency_overrides[require_user] = lambda: {"username": "alice", "role": "user", "uuid": "u-1"}
    client = TestClient(app)

    with patch.object(
        api_router.client, "longLivedExperiment", new_callable=AsyncMock, return_value={"rid": "ll-flat"}
    ) as mock_ll:
        # 1. Flat Marketplace JSON body with list nodes
        r1 = client.post(
            "/longlived",
            json={
                "nodes": ["QPU-1", "QPU-2"],
                "exp_type": "entanglement",
                "duration_sec": 30,
                "interval_sec": 2.0,
                "pairs": 1,
                "fidelity": 0.9,
            },
        )
        assert r1.status_code == 200
        assert mock_ll.await_args.kwargs["nodes"] == ["QPU-1", "QPU-2"]
        assert mock_ll.await_args.kwargs["pairs"] == 1
        assert mock_ll.await_args.kwargs["fidelity"] == 0.9
        assert mock_ll.await_args.kwargs["owner"] == "alice"
        assert mock_ll.await_args.kwargs["schedule"]["duration_sec"] == 30.0
        assert mock_ll.await_args.kwargs["schedule"]["interval_sec"] == 2.0

        # 2. Comma-separated nodes string
        r2 = client.post(
            "/longlived",
            json={"nodes": "QPU-1, QPU-2", "duration_sec": 20, "interval_sec": 2.0},
        )
        assert r2.status_code == 200
        assert mock_ll.await_args.kwargs["nodes"] == ["QPU-1", "QPU-2"]

        # 3. src / dst fields
        r3 = client.post(
            "/longlived",
            json={"src": "QPU-1", "dst": "QPU-2", "duration_sec": 20, "interval_sec": 2.0},
        )
        assert r3.status_code == 200
        assert mock_ll.await_args.kwargs["nodes"] == ["QPU-1", "QPU-2"]

        # 4. Validation failures -> 422
        assert client.post("/longlived", json={"duration_sec": 20, "interval_sec": 2.0}).status_code == 422
        assert client.post("/longlived", json={"nodes": ["QPU-1", "QPU-2"]}).status_code == 422

    with patch.object(api_router.client, "getNode", new_callable=AsyncMock, return_value={"value": []}), \
         patch.object(api_router, "get_link_states", new_callable=AsyncMock, return_value=[]):
        cfg_resp = client.get("/service_config")
        assert cfg_resp.status_code == 200
        endpoints = cfg_resp.json()["endpoints"]
        for key in (
            "tasks",
            "longlived",
            "longlived_query",
            "experiment_ticks",
            "experiment_pause",
            "experiment_resume",
            "experiment_cancel",
        ):
            assert key in endpoints
