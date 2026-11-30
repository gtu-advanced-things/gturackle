"""Extensions for OCI statement descriptions and timestamp binds."""

import datetime

from seerdb.common import tns
from seerdb.common.exceptions import DataError, InterfaceError
from seerdb.common.sqltext import is_reusable_dml, placeholder_count
from seerdb.common.tns_consts import (
    TNS_DATA, TNS_EXEC_OPTION_EXECUTE, TNS_FUNC_REEXECUTE_AND_FETCH, TNS_LONG_LENGTH_INDICATOR,
    TNS_ESCAPE_CHAR, TNS_TYPE_TIMESTAMPLTZ, TNS_TYPE_TIMESTAMPTZ, TTI_ALL8, TTI_EXEC, TTI_FUN,
)
from seerdb.server import session as wire_session
from seerdb.server.backend import BackendError


def single_execution(payload, request, sql_end, head):
    if not is_reusable_dml(request.sql) or head["al8i4_length"] < 2:
        return
    marker = payload[sql_end]
    if marker == TNS_LONG_LENGTH_INDICATOR:
        _, size = tns._read_chunked_sql(payload[sql_end:], head["sql_length"])
    else:
        size = 1 + marker
    options = sql_end + size
    if int.from_bytes(payload[options + 4:options + 8], "little") > 1:
        # The pinned decoder would otherwise apply just the first iteration.
        raise InterfaceError("array DML is unavailable on the OCI listener")


def row_status(cursor, sequence, more=False):
    return tns._OCI_STATUS_FRAME_PREFIX + tns._oci_oer({
        **tns._OCI_OER_ROWS,
        "category": cursor,
        "sequence": sequence,
        "call_sequence": tns._ENCODE_OCI_CALL_SEQ.get(),
        "error_pos": tns._OCI_MORE_ROWS_FLAG if more else 0,
    })


class CachedExecute(bytes):
    """An execute-by-id routed to the statement handler."""


def enable_temporal_binds():
    """The pinned adapter handles plain TIMESTAMP but misses LTZ and OCI's local TSTZ flag."""
    read = tns._oci_bind_value
    tns._OCI_BIND_TYPES = tns._OCI_BIND_TYPES | {TNS_TYPE_TIMESTAMPLTZ}

    def read_value(meta, data):
        if meta[0] != TNS_TYPE_TIMESTAMPTZ or data[:1] == bytes([TNS_ESCAPE_CHAR]):
            return read(meta, data)
        raw, rest = tns._oci_read_value(data)
        if not raw:
            return None, rest
        if len(raw) != 13 or raw[11] & 128:
            raise DataError("unsupported TIMESTAMP WITH TIME ZONE bind")
        hour = (raw[11] & 63) - 20
        minute = raw[12] - 60
        fraction = int.from_bytes(raw[7:11], "big") // 1000
        try:
            zone = datetime.timezone(datetime.timedelta(hours=hour, minutes=minute))
            year = (raw[0] - 100) * 100 + raw[1] - 100
            clock = datetime.datetime(year, raw[2], raw[3], raw[4]-1, raw[5]-1, raw[6]-1, fraction)
        except ValueError as error:
            raise DataError("invalid TIMESTAMP WITH TIME ZONE bind") from error
        if raw[11] & 64:
            return clock.replace(tzinfo=zone), rest
        return clock.replace(tzinfo=datetime.timezone.utc).astimezone(zone), rest

    tns._oci_bind_value = read_value


class DescribedCursors:
    def __init__(self):
        self.statements = {}
        self.results = {}
        self.answer = wire_session._answer_query_oci
        self.fetch = wire_session._OciRefCursors.serve_fetch

    def install(self):
        enable_temporal_binds()
        wire_session._answer_query_oci = self.answer_query
        wire_session.is_reexecute_oci = self.is_streamed_execute
        wire_session.strip_oci_piggyback = self.unwrap_call

        def serve_fetch(refs, stream, body, seq):
            return self.serve_fetch(refs, stream, body, seq)

        wire_session._OciRefCursors.serve_fetch = serve_fetch

    def unwrap_call(self, payload):
        if payload[:2] == tns._OCI_PIGGYBACK:
            request, body = tns._CLOSE_CURSORS_FROM_OCI(payload)
            for entry in request["cursors"]:
                cursor = entry["cursor"]
                self.statements.pop(cursor, None)
                self.results.pop(cursor, None)
        else:
            body = tns.strip_oci_piggyback(payload)
        if len(body) >= 19 and body[0] == TTI_FUN and body[1] in (TTI_EXEC, TNS_FUNC_REEXECUTE_AND_FETCH):
            fields, _ = tns._EXEC_BY_CURSOR_FROM_OCI(body)
            if fields["cursor"] in self.statements:
                return CachedExecute(bytes((TTI_FUN, TTI_ALL8)) + body[2:])
        return body

    def is_streamed_execute(self, payload):
        # The upstream loop uses this probe for LONG and REF CURSOR results.
        cursor = int.from_bytes(payload[7:11], "little")
        return not isinstance(payload, CachedExecute) and cursor not in self.statements and tns.is_reexecute_oci(payload)

    def answer_query(self, stream, backend, body, seq, *state):
        try:
            if isinstance(body, CachedExecute):
                fields, values = tns._EXEC_BY_CURSOR_FROM_OCI(body)
                if values:
                    raise InterfaceError("re-execution with bind variables is unavailable")
                return self.execute(stream, backend, seq, fields["cursor"], min(fields["iterations"], 1000), cached=True)
            if tns.is_reexecute_oci(body):
                cursor, _, head = tns._oci_all8_head(body, sql_present=False)
                if cursor in self.statements:
                    return self.execute(stream, backend, seq, cursor, min(head["prefetch_rows"], 1))
            else:
                request = tns.parse_exec_oci(body)
                cursor, sql_end, head = tns._oci_all8_head(body)
                single_execution(body, request, sql_end, head)
                if not head["options"] & TNS_EXEC_OPTION_EXECUTE:
                    return self.describe(stream, backend, seq, cursor, request.sql)
                # A full execute can replace a statement handle's SQL. Do not
                # allow a later short execute to find the older statement.
                if cursor:
                    self.statements.pop(cursor, None)
                    self.results.pop(cursor, None)
        except InterfaceError as error:
            wire_session._refuse_unhandled_oci(stream, f"OALL8: {error}", seq)
            return None, [], {}
        except BackendError as error:
            stream.write_packet(TNS_DATA, tns.encode_error_oci(
                error.ora_code, str(error), sequence=seq.next(),
                error_pos=wire_session._oci_error_pos(error),
            ))
            return None, [], {}
        return self.answer(stream, backend, body, seq, *state)

    def describe(self, stream, backend, seq, cursor, sql):
        if cursor:
            self.results.pop(cursor, None)
            self.statements.pop(cursor, None)
        columns = backend.describe(sql)
        if not columns:
            stream.write_packet(TNS_DATA, tns.encode_status_oci(seq.next()))
            return None, [], {}
        if len(self.statements) >= backend.open_cursor_limit():
            raise BackendError("maximum open cursors exceeded", ora_code=1000)
        # The pinned OCI OER publishes the low byte of the cursor id.
        if cursor == 0:
            cursor = next((number for number in range(3, 256) if number not in self.statements), 0)
            if cursor == 0:
                raise BackendError("maximum open cursors exceeded", ora_code=1000)
        if not 3 <= cursor <= 255:
            raise BackendError("invalid cursor", ora_code=1001)
        self.statements[cursor] = (sql, columns)
        description = tns.encode_describe_oci(columns) + tns._oci_dcb_tail(len(columns))
        stream.write_packet(TNS_DATA, description + row_status(cursor, seq.next()))
        return None, [], {}

    def execute(self, stream, backend, seq, cursor, count, cached=False):
        sql, columns = self.statements[cursor]
        self.results.pop(cursor, None)
        if placeholder_count(sql):
            raise InterfaceError("re-execution with bind variables is unavailable")
        result = backend.execute(sql)
        if not result.rows:
            stream.write_packet(TNS_DATA, tns.encode_fetch_terminator_oci(seq.next()))
            return None, [], {}
        if [column.data_type for column in columns] != [column.data_type for column in result.columns]:
            raise BackendError("the query result type could not be determined at describe time", ora_code=902)
        rows = result.rows[:count]
        rest = result.rows[count:]
        if rest:
            if len(self.results) >= 4:
                raise BackendError("too many pending query results", ora_code=4030)
            self.results[cursor] = (columns, rest)
        if cached:
            response = tns.encode_fetch_batch_oci(columns, rows, sequence=seq.next(), more=bool(rest))
        else:
            response = tns.encode_reexec_row_oci(columns, rows, sequence=0, more=bool(rest))
            status_size = len(tns._oci_row_status(0))
            response = response[:-status_size] + row_status(cursor, seq.next(), more=bool(rest))
        stream.write_packet(TNS_DATA, response)
        return None, [], {}

    def serve_fetch(self, refs, stream, body, seq):
        cursor = tns.fetch_cursor_oci(body)
        if cursor not in self.statements:
            return self.fetch(refs, stream, body, seq)
        if cursor not in self.results:
            stream.write_packet(TNS_DATA, tns.encode_fetch_terminator_oci(seq.next()))
            return True
        columns, rows = self.results.pop(cursor)
        count = max(1, tns.parse_fetch_oci(body))
        tail = rows[count:]
        if tail:
            self.results[cursor] = (columns, tail)
        stream.write_packet(TNS_DATA, tns.encode_fetch_batch_oci(
            columns, rows[:count], sequence=seq.next(), more=bool(tail),
        ))
        return True
