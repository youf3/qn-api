import asyncio
from unittest.mock import AsyncMock, patch

from api import router as api_router
from api.router import LongLivedScheduleParams


def test_long_lived_schedule_forwarding_and_control_routes():
    async def _run():
        sched = LongLivedScheduleParams(duration_sec=3600, interval_sec=60, tick_ttl_sec=600)

        with patch.object(api_router.client, "entanglementGeneration", new_callable=AsyncMock) as mock_egp:
            mock_egp.return_value = {"status": {"code": 8, "value": "RUNNING"}, "rid": "exp-1"}
            res = await api_router.egp(
                src="LBNL-Q", dst="UCB-Q", pairs=10, bellState="psi+", fidelity=0.9, schedule=sched
            )
            assert res["status"]["value"] == "RUNNING"
            mock_egp.assert_awaited_once()
            assert mock_egp.call_args.kwargs["schedule"]["tick_ttl_sec"] == 600

        with patch.object(api_router.client, "pauseExperiment", new_callable=AsyncMock) as mock_pause, \
             patch.object(api_router.client, "resumeExperiment", new_callable=AsyncMock) as mock_resume, \
             patch.object(api_router.client, "cancelExperiment", new_callable=AsyncMock) as mock_cancel, \
             patch.object(api_router.client, "getExperimentTicks", new_callable=AsyncMock) as mock_ticks:

            mock_pause.return_value = {"status": {"code": 9, "value": "PAUSED"}, "exp_id": "exp-1"}
            mock_resume.return_value = {"status": {"code": 8, "value": "RUNNING"}, "exp_id": "exp-1"}
            mock_cancel.return_value = {"status": {"code": 1, "value": "CANCELLED"}, "exp_id": "exp-1"}
            mock_ticks.return_value = {"status": {"code": 0, "value": "OK"}, "ticks": [{"seq": 0}], "total": 1}

            p = await api_router.pause_experiment("exp-1")
            r = await api_router.resume_experiment("exp-1")
            c = await api_router.cancel_experiment("exp-1")
            t = await api_router.get_experiment_ticks("exp-1", limit=50, offset=0, since_seq=None)

            assert p["status"]["code"] == 9
            assert r["status"]["code"] == 8
            assert c["status"]["code"] == 1
            assert t["total"] == 1
            mock_ticks.assert_awaited_once_with("exp-1", limit=50, offset=0, since_seq=None)

    asyncio.run(_run())
