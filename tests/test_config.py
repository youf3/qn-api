"""Unit tests for qn-api Config discovery and schema path resolution."""
import importlib
import os
from pathlib import Path

import common.config as config_mod


def _reload_config():
    return importlib.reload(config_mod)


def test_config_quantnet_config_override_and_relative_schema(tmp_path, monkeypatch):
    schema_dir = tmp_path / "schemas"
    schema_dir.mkdir()
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    cfg_file = cfg_dir / "quantnet.cfg"
    cfg_file.write_text(
        "[mq]\n"
        "host=localhost\n"
        "port=1883\n"
        "ws_host=127.0.0.1\n"
        "ws_port=18080\n"
        "[schemas]\n"
        "path=../schemas\n",
        encoding="utf-8",
    )

    monkeypatch.setenv("QUANTNET_CONFIG", str(cfg_file))
    monkeypatch.delenv("QUANTNET_HOME", raising=False)
    monkeypatch.delenv("VIRTUAL_ENV", raising=False)
    try:
        mod = _reload_config()
        cfg = mod.Config()
        assert cfg.mq_ws_host == "127.0.0.1"
        assert cfg.mq_ws_port == 18080
        assert os.path.realpath(cfg.schema_path) == os.path.realpath(str(schema_dir))
        assert "longlivedRequest" in cfg.request_types
    finally:
        monkeypatch.undo()
        _reload_config()


def test_config_quantnet_home_config_subdir_and_sibling_schema_fallback(tmp_path, monkeypatch):
    cfg_dir = tmp_path / "config"
    cfg_dir.mkdir()
    cfg_file = cfg_dir / "quantnet.cfg"
    cfg_file.write_text(
        "[mq]\n"
        "host=10.0.0.5\n"
        "port=2883\n"
        "[schemas]\n"
        "path=/nonexistent/schema/path\n",
        encoding="utf-8",
    )

    monkeypatch.delenv("QUANTNET_CONFIG", raising=False)
    monkeypatch.setenv("QUANTNET_HOME", str(tmp_path))
    monkeypatch.delenv("VIRTUAL_ENV", raising=False)
    try:
        mod = _reload_config()
        cfg = mod.Config()
        assert cfg.mq_broker_host == "10.0.0.5"
        assert cfg.mq_broker_port == 2883
        assert "longlivedRequest" in cfg.request_types
        expected_sibling = os.path.normpath(
            os.path.join(os.path.dirname(os.path.abspath(mod.__file__)), "..", "..", "qn-plugins", "plugins", "schema")
        )
        if Path(expected_sibling).is_dir():
            assert os.path.realpath(cfg.schema_path) == os.path.realpath(expected_sibling)
    finally:
        monkeypatch.undo()
        _reload_config()
