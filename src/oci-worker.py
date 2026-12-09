"""Native Oracle Net framing for a single socket owned by the Node server."""

import base64
import datetime
import json
import math
import re
import socket
import sys
from dataclasses import replace
from decimal import Decimal

from seerdb.common.exceptions import InterfaceError
from seerdb.common.sqltext import placeholder_count
from seerdb.common.tns import ColumnMeta, decode_auth_oci, decode_auth_head, is_version_call_oci
from seerdb.common.types import DbZoneDatetime
from seerdb.common.tns_consts import FIELD_VERSION_21_1, TTI_FUN, TTI_VERSION
from seerdb.server.backend import BackendError, BindVar, Capability, CursorResult, LtzValue, Result, SessionInfo
from seerdb.server.framing import PacketStream
from seerdb.server.identity import IDENTITY_21
from seerdb.server import session as wire_session

from oci_cursors import DescribedCursors
from oci_lobs import OciLobReads
from oci_handshake import CompatiblePacketStream, decode_auth_head as decode_client_auth_head, install as install_handshake


def call(operation, **fields):
    print(json.dumps(dict(op=operation, **fields), allow_nan=False), flush=True)
    line = sys.stdin.readline()
    if not line:
        raise EOFError("database closed")
    reply = json.loads(line)
    if error := reply.get("error"):
        raise BackendError(error["message"], ora_code=error["code"],
                           error_offset=error["offset"], rowcount=error["rowcount"])
    return reply.get("result")


def encode(value):
    bind_type = None
    if isinstance(value, BindVar):
        if value.array_size or value.csfrm == 2 or value.tns_type not in (1, 2, 12, 23, 96, 102, 180, 181, 231):
            raise BackendError("unsupported bind datatype", ora_code=902)
        bind_type = value.tns_type
        value = value.value
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, (int, Decimal)) and value == int(value) and -(2**63) <= value < 2**63:
        return {"integer": str(int(value))}
    if isinstance(value, (Decimal, int)):
        return {"decimal": str(value)}
    if isinstance(value, float) and math.isfinite(value):
        return value
    if isinstance(value, bytes):
        return {"raw": base64.b64encode(value).decode("ascii")}
    if isinstance(value, datetime.datetime):
        precision = "microseconds" if bind_type in (180, 181, 231) or value.tzinfo is not None or value.microsecond else "seconds"
        text = value.isoformat(sep=" ", timespec=precision)
        if bind_type in (180, 181, 231) or isinstance(value, (LtzValue, DbZoneDatetime)) or value.tzinfo is not None or value.microsecond:
            kind = 231 if isinstance(value, (LtzValue, DbZoneDatetime)) else 181 if value.tzinfo is not None else 180
            return {"timestamp": text, "type": bind_type or kind}
        return text
    raise BackendError("unsupported bind datatype", ora_code=902)


def column(info):
    kind, size = info["type"], info["size"]
    if kind in (180, 231):
        size = 11
    text = kind in (1, 96, 112)
    form = info.get("charsetForm", int(text))
    return ColumnMeta(info["name"].encode("utf-8"), kind, size,
                      size, charset=2000 if form == 2 else 873 if text else 0, csfrm=form,
                      precision=info.get("precision", 0),
                      scale=info.get("scale", -127 if kind == 2 else 0),
                      null_ok=int(info["nullable"]))


def decode(value, kind):
    if value is None:
        return None
    if isinstance(value, dict):
        if "cursor" in value:
            result = value["cursor"]
            columns = [column(info) for info in result["columns"]]
            return CursorResult(columns, [tuple(decode(cell, meta.data_type) for cell, meta in zip(row, columns)) for row in result["rows"]])
        if "raw" in value:
            return base64.b64decode(value["raw"])
        value = int(value["integer"])
    if kind == 2:
        return Decimal(str(value))
    if kind == 181:
        utc = datetime.datetime.fromisoformat(value[:29]).replace(tzinfo=datetime.timezone.utc)
        return utc.astimezone(datetime.datetime.fromisoformat(value).tzinfo)
    if kind in (12, 180, 231):
        return datetime.datetime.fromisoformat(value)
    return value


def oci_version_request(payload):
    # OCIServerRelease can arrive directly or within a session-switch piggyback.
    return payload.startswith(bytes((TTI_FUN, TTI_VERSION))) or is_version_call_oci(payload)


class Backend:
    capabilities = frozenset({Capability.TRANSACTIONS})
    server_identity = replace(
        IDENTITY_21,
        banner=b"Oracle Database 21c Enterprise Edition Release 21.0.0.0.0 - Production",
        banner_full=b"Oracle Database 21c Enterprise Edition Release 21.0.0.0.0 - Production\nVersion 21.3.0.0.0",
    )

    def __init__(self, config):
        self.config = config
        self.auth_mode = None
        self.phase = 'handshake'

    def authenticate(self, username):
        self.login_name = username
        self.phase = 'authentication'
        return call("credentials", username=username)

    def refuse_connect(self, service, instance):
        resolved = call("route", service=service)
        if not resolved:
            return 12514
        if instance and instance.upper() != "ORCL":
            return 12521
        self.config["service"] = resolved
        return None

    def open_session(self, _attributes):
        call("open", mode=self.auth_mode, timeZone=self.auth_time_zone)
        self.phase = 'authenticated'

    def session_info(self):
        return SessionInfo(session_id=self.config["id"], serial_num=1,
                           instance_name="ORCL", db_name="ORCL",
                           service_name=self.config["service"])

    def execute(self, sql, binds=()):
        result = call("execute", sql=sql, binds=[encode(value) for value in binds])
        columns = [column(info) for info in result["columns"]]
        rows = [tuple(decode(value, meta.data_type) for value, meta in zip(row, columns))
                for row in result["rows"]]
        outputs = [decode(value, bind.tns_type if isinstance(bind, BindVar) else 1)
                   for value, bind in zip(result.get('outBinds', []), binds)]
        return Result(columns, rows, result["count"], out_binds=outputs)

    def describe(self, sql):
        result = call("parse", sql=sql, binds=[None] * placeholder_count(sql))
        return [column(info) for info in result["columns"]]

    parse = describe

    def open_cursor_limit(self):
        return call("open_cursor_limit")

    def execute_many(self, sql, rows):
        return call("batch", sql=sql, rows=[[encode(value) for value in row] for row in rows])

    def commit(self):
        call("commit")

    def rollback(self):
        call("rollback")

    def close(self):
        # The parent owns the session and closes it when the socket closes.
        pass


def set_login_mode(original, backend):
    def open_session(stream, peer, native, body, field_version, service_name=None):
        auth = decode_auth_oci(body) if native else decode_client_auth_head(body, field_version)[0]
        backend.auth_time_zone = None
        if native:
            for pair in auth["pairs"]:
                if pair.get("key") == b"AUTH_ALTER_SESSION":
                    offset = re.search(rb"TIME_ZONE\s*=\s*'([+-]\d{2}:\d{2})'", pair.get("value", b""), re.IGNORECASE)
                    if offset:
                        backend.auth_time_zone = offset.group(1).decode("ascii")
                    break
        if auth["user"] != backend.login_name.encode("utf-8"):
            backend.auth_mode = None
        else:
            backend.auth_mode = auth["mode"]
        return original(stream, peer, native, body, field_version, service_name)
    return open_session


if __name__ == "__main__" and "--check" not in sys.argv:
    config = json.loads(sys.stdin.readline())
    with socket.socket(fileno=3) as peer:
        install_handshake()
        DescribedCursors().install()
        OciLobReads().install()
        wire_session.is_version_call_oci = oci_version_request
        backend = Backend(config)
        wire_session._open_backend_session = set_login_mode(wire_session._open_backend_session, backend)
        try:
            wire_session.serve_session(CompatiblePacketStream(peer), backend, field_version=FIELD_VERSION_21_1)
        except InterfaceError as exc:
            match = re.search(r'ORA-([0-9]{5})', str(exc))
            detail = re.sub(r"'[^']*'|\"[^\"]*\"", '[redacted]', str(exc))[:240]
            print(json.dumps({'event':'native_protocol_error','phase':backend.phase,
                              'code':int(match[1]) if match else None,
                              'kind':type(exc).__name__, 'detail':detail}), file=sys.stderr, flush=True)
        except (EOFError, ConnectionError, TimeoutError):
            pass
