"""
Configuration loader for qn-api.
Reads /opt/quantnet/etc/quantnet.cfg or $QUANTNET_HOME/etc/quantnet.cfg
with environment variable overrides for AuthN/AuthZ, MQTT TLS, and MongoDB.
"""

import logging
import os
import secrets

try:
    import ConfigParser
except ImportError:
    import configparser as ConfigParser

log = logging.getLogger(__name__)

_DEV_JWT_SECRET = secrets.token_hex(32)
_WARNED_EPHEMERAL_SECRET = False


def _safe_env_defaults() -> dict:
    """Return case-insensitively deduplicated env vars with % escaped for ConfigParser."""
    seen = set()
    defaults = {}
    for k, v in os.environ.items():
        lk = k.lower()
        if lk in seen:
            continue
        seen.add(lk)
        defaults[k] = v.replace("%", "%%")
    return defaults


def _parse_bool(val, default=False) -> bool:
    if isinstance(val, bool):
        return val
    if val is None or val == "":
        return default
    return str(val).strip().lower() in ("1", "true", "yes", "on")


def config_get(section, option, raise_exception=True, default=None, check_config_table=True):
    """Return the string value for a given option in a section."""
    try:
        return __CONFIG.get(section, option)
    except (ConfigParser.NoOptionError, ConfigParser.NoSectionError) as err:
        if raise_exception and default is None and raise_exception is not False:
            raise err
        return default


def _opt_get(section, option, default=None):
    return config_get(section, option, raise_exception=False, default=default)


__CONFIG = ConfigParser.ConfigParser(_safe_env_defaults())

__CONFIGFILES = list()
if "QUANTNET_CONFIG" in os.environ:
    __CONFIGFILES.append(os.environ["QUANTNET_CONFIG"])
for i in ["QUANTNET_HOME", "VIRTUAL_ENV"]:
    if i in os.environ:
        __CONFIGFILES.append(f"{os.environ[i]}/etc/quantnet.cfg")
        __CONFIGFILES.append(f"{os.environ[i]}/conf/quantnet.cfg")
        __CONFIGFILES.append(f"{os.environ[i]}/config/quantnet.cfg")
__CONFIGFILES.append("/opt/quantnet/etc/quantnet.cfg")

__HAS_CONFIG = False
_LOADED_CONFIG = None
for configfile in __CONFIGFILES:
    __HAS_CONFIG = __CONFIG.read(configfile) == [configfile]
    if __HAS_CONFIG:
        _LOADED_CONFIG = configfile
        break

if not __HAS_CONFIG:
    log.warning(
        "No configuration file found, continuing with defaults"
        "\n\tThe quant-net server looks in the following directories for a configuration file, in order:"
        "\n\t${QUANTNET_HOME}/etc/quantnet.cfg"
        "\n\t/opt/quantnet/etc/quantnet.cfg"
        "\n\t${VIRTUAL_ENV}/etc/quantnet.cfg"
    )


class Config:
    def __init__(
        self,
        mq_broker_host: str = None,
        mq_broker_port: int = None,
        mq_mongo_host: str = None,
        mq_mongo_port: int = None,
    ):
        self.mq_broker_host = str(
            mq_broker_host
            or os.environ.get("QNCP_MQ_HOST")
            or config_get("mq", "host", default="127.0.0.1")
        )
        self.mq_broker_port = int(
            mq_broker_port
            or os.environ.get("QNCP_MQ_PORT")
            or config_get("mq", "port", default="1883")
        )
        self.mq_username = str(
            os.environ.get("QNCP_MQ_USERNAME")
            or config_get("mq", "username", default="")
            or ""
        )
        self.mq_password = str(
            os.environ.get("QNCP_MQ_PASSWORD")
            or config_get("mq", "password", default="")
            or ""
        )
        self.mq_tls = _parse_bool(
            os.environ.get("QNCP_MQ_TLS", config_get("mq", "tls", default="false")),
            default=False,
        )
        self.mq_ca_certs = (
            os.environ.get("QNCP_MQ_CA_CERTS")
            or _opt_get("mq", "ca_certs")
            or None
        )
        self.mq_certfile = (
            os.environ.get("QNCP_MQ_CERTFILE")
            or _opt_get("mq", "certfile")
            or None
        )
        self.mq_keyfile = (
            os.environ.get("QNCP_MQ_KEYFILE")
            or _opt_get("mq", "keyfile")
            or None
        )
        self.mq_tls_insecure = _parse_bool(
            os.environ.get("QNCP_MQ_TLS_INSECURE", config_get("mq", "tls_insecure", default="false")),
            default=False,
        )

        self.mq_mongo_host = str(mq_mongo_host or config_get("mq", "mongo_host", default="127.0.0.1"))
        self.mq_mongo_port = int(mq_mongo_port or config_get("mq", "mongo_port", default="27017"))

        try:
            self.rpc_server_topic = config_get("mq", "rpc_server_topic")
        except Exception:
            self.rpc_server_topic = None
        try:
            self.rpc_client_topic = config_get("mq", "rpc_client_topic")
        except Exception:
            self.rpc_client_topic = None
        try:
            self.path = config_get("mq", "path")
        except Exception:
            self.path = None

        self.mq_ws_host = config_get("mq", "ws_host", default="127.0.0.1")
        self.mq_ws_port = int(config_get("mq", "ws_port", default=8080))
        self.ws_path = os.environ.get("QNCP_WS_PATH") or config_get("mq", "ws_path", default="/api/ws")
        self.use_paho_mqtt = _parse_bool(
            os.environ.get("QNCP_USE_PAHO_MQTT", config_get("mq", "use_paho_mqtt", default="false")),
            default=False,
        )

        self.request_types = config_get(
            "main",
            "request_types",
            default=["spgRequest", "egpRequest", "bsmRequest", "dqcRequest", "longlivedRequest", "agentExperiment"],
        )
        try:
            self.schema_path = config_get("schemas", "path")
        except Exception:
            self.schema_path = None
        if self.schema_path and not os.path.isabs(self.schema_path) and not os.path.isdir(self.schema_path):
            if _LOADED_CONFIG:
                cfg_dir = os.path.dirname(os.path.abspath(_LOADED_CONFIG))
                for base in (cfg_dir, os.path.dirname(cfg_dir)):
                    cand = os.path.normpath(os.path.join(base, self.schema_path))
                    if os.path.isdir(cand):
                        self.schema_path = cand
                        break
        if not self.schema_path or not os.path.isdir(self.schema_path):
            sibling_schema = os.path.normpath(
                os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "qn-plugins", "plugins", "schema")
            )
            if os.path.isdir(sibling_schema):
                self.schema_path = sibling_schema

        # ── AuthN / AuthZ & FABRIC OIDC settings ─────────────────────────
        self.dev_mode = _parse_bool(
            os.environ.get("QNCP_DEV_MODE", config_get("auth", "dev_mode", default="true")),
            default=True,
        )
        self.require_secrets = _parse_bool(
            os.environ.get("QNCP_REQUIRE_SECRETS", "false"),
            default=False,
        )

        secret = os.environ.get("QNCP_JWT_SECRET") or _opt_get("auth", "jwt_secret")
        if not secret:
            if self.require_secrets or not self.dev_mode:
                raise RuntimeError("QNCP_JWT_SECRET must be set when QNCP_DEV_MODE=false or QNCP_REQUIRE_SECRETS=true")
            global _WARNED_EPHEMERAL_SECRET
            if not _WARNED_EPHEMERAL_SECRET:
                log.warning("QNCP_JWT_SECRET not set; using ephemeral development JWT signing key")
                _WARNED_EPHEMERAL_SECRET = True
            secret = _DEV_JWT_SECRET
        self.jwt_secret = secret

        self.token_ttl_minutes = int(
            os.environ.get("QNCP_TOKEN_TTL_MINUTES")
            or config_get("auth", "token_ttl_minutes", default="480")
        )
        self.cookie_secure = _parse_bool(
            os.environ.get(
                "QNCP_COOKIE_SECURE",
                config_get("auth", "cookie_secure", default=str(not self.dev_mode)),
            ),
            default=not self.dev_mode,
        )
        self.mongo_uri = (
            os.environ.get("QNCP_MONGO_URI")
            or _opt_get("database", "default")
            or f"mongodb://{self.mq_mongo_host}:{self.mq_mongo_port}/quantnet"
        )

        self.fabric_cm_certs_url = (
            os.environ.get("FABRIC_CM_CERTS_URL")
            or _opt_get("fabric", "cm_certs_url", default="https://cm.fabric-testbed.net/credmgr/certs")
        )
        self.check_fabric_token = _parse_bool(
            os.environ.get(
                "CHECK_FABRIC_TOKEN",
                os.environ.get("QNCP_CHECK_FABRIC_TOKEN", _opt_get("fabric", "check_token", default="true")),
            ),
            default=True,
        )
        self.fabric_uis_url = (
            os.environ.get("FABRIC_UIS_URL")
            or _opt_get("fabric", "uis_url", default="https://uis.fabric-testbed.net")
            or "https://uis.fabric-testbed.net"
        ).rstrip("/")
        self.fabric_required_scope = (
            os.environ.get("FABRIC_REQUIRED_SCOPE", _opt_get("fabric", "required_scope", default="service") or "")
        ).strip()
        self.fabric_auth_mode = (
            os.environ.get("FABRIC_AUTH_MODE")
            or _opt_get("fabric", "auth_mode", default="uis")
            or "uis"
        ).strip().lower()
        raw_projects = (
            os.environ.get("FABRIC_ALLOWED_PROJECT_IDS")
            or os.environ.get("FABRIC_ALLOWED_PROJECTS")
            or os.environ.get("FABRIC_PROJECT_ID")
            or _opt_get("fabric", "allowed_projects", default="")
            or ""
        )
        self.fabric_allowed_projects = [p.strip() for p in raw_projects.split(",") if p.strip()]
        raw_admins = (
            os.environ.get("FABRIC_ADMIN_EMAILS")
            or _opt_get("fabric", "admin_emails", default="")
            or ""
        )
        self.fabric_admin_emails = {e.strip().lower() for e in raw_admins.split(",") if e.strip()}

    def mq_connection_kwargs(self) -> dict:
        return {
            "host": self.mq_broker_host,
            "port": int(self.mq_broker_port),
            "username": self.mq_username,
            "password": self.mq_password,
            "tls": self.mq_tls,
            "ca_certs": self.mq_ca_certs,
            "certfile": self.mq_certfile,
            "keyfile": self.mq_keyfile,
            "tls_insecure": self.mq_tls_insecure,
        }

    def get(self, section, option, raise_exception=True, default=None, check_config_table=True):
        if section == "database" and option == "default":
            env_uri = os.environ.get("QNCP_MONGO_URI")
            if env_uri:
                return env_uri
        return config_get(
            section,
            option,
            raise_exception=raise_exception,
            default=default,
            check_config_table=check_config_table,
        )
