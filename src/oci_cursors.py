"""Extensions for OCI statement descriptions and timestamp binds."""

import datetime
from dataclasses import replace

from seerdb.common import tns
from seerdb.common.exceptions import DataError, InterfaceError
from seerdb.common.sqltext import is_query, is_reusable_dml, placeholder_count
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
    return tns._oci_status_frame_prefix(cursor, row_producing=True) + tns._oci_oer({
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
        self.dml = {}
        self.requests = {}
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
                self.dml.pop(cursor, None)
                self.requests.pop(cursor, None)
        else:
            body = tns.strip_oci_piggyback(payload)
        if len(body) >= 19 and body[0] == TTI_FUN and body[1] in (TTI_EXEC, TNS_FUNC_REEXECUTE_AND_FETCH):
            fields, _ = tns._EXEC_BY_CURSOR_FROM_OCI(body)
            if fields["cursor"] in self.statements or fields["cursor"] in self.dml:
                cached = CachedExecute(bytes((TTI_FUN, TTI_ALL8)) + body[2:])
                cached.fetch = body[1] == TNS_FUNC_REEXECUTE_AND_FETCH
                return cached
        return body

    def is_streamed_execute(self, payload):
        # The upstream loop uses this probe for LONG and REF CURSOR results.
        cursor = int.from_bytes(payload[7:11], "little")
        return not isinstance(payload, CachedExecute) and cursor not in self.statements and tns.is_reexecute_oci(payload)

    def answer_query(self, stream, backend, body, seq, *state):
        try:
            if isinstance(body, CachedExecute):
                fields, values = tns._EXEC_BY_CURSOR_FROM_OCI(body)
                if fields['cursor'] in self.dml:
                    request = self.dml[fields['cursor']]
                    _, binds = tns.parse_exec_by_cursor_oci(
                        bytes((TTI_FUN, TTI_EXEC)) + body[2:],
                        [meta[0] for meta in request.bind_types],
                    )
                    return self.execute_dml(stream, backend, seq, fields['cursor'],
                                            replace(request, binds=binds), cached=True)
                if values:
                    request = self.requests.get(fields['cursor'])
                    if request is None or not request.bind_types:
                        raise BackendError('not all variables bound', ora_code=1008)
                    _, binds = tns.parse_exec_by_cursor_oci(
                        bytes((TTI_FUN, TTI_EXEC)) + body[2:],
                        [meta[0] for meta in request.bind_types])
                    self.requests[fields['cursor']] = replace(request, binds=binds)
                # TTC EXEC does not fetch SELECT rows. The client issues FETCH
                # after installing its defines, even when iterations is one.
                return self.execute(stream, backend, seq, fields["cursor"], fields["iterations"] if body.fetch else 0, cached=True)
            if tns.is_reexecute_oci(body):
                cursor, _, head = tns._oci_all8_head(body, sql_present=False)
                if cursor in self.dml:
                    request = self.dml[cursor]
                    _, position, _ = tns._oci_all8_head(body, sql_present=False)
                    binds, metadata = tns._parse_oci_binds(
                        body, position, head['bind_count'], request.sql, head['al8i4_length'])
                    request = replace(request, binds=binds,
                        bind_types=[(t, form, size, oid) for t, size, oid, form in metadata])
                    return self.execute_dml(stream, backend, seq, cursor, request)
                if cursor in self.statements:
                    if head['bind_count']:
                        _, position, _ = tns._oci_all8_head(body, sql_present=False)
                        sql = self.statements[cursor][0]
                        binds, metadata = tns._parse_oci_binds(body, position, head['bind_count'], sql, head['al8i4_length'])
                        prior = self.requests[cursor]
                        self.requests[cursor] = replace(prior, binds=binds,
                            bind_types=[(t, form, size, oid) for t, size, oid, form in metadata])
                    return self.execute(stream, backend, seq, cursor, min(head["prefetch_rows"], 1))
            else:
                request = tns.parse_exec_oci(body)
                cursor, sql_end, head = tns._oci_all8_head(body)
                single_execution(body, request, sql_end, head)
                if cursor:
                    self.statements.pop(cursor, None)
                    self.results.pop(cursor, None)
                    self.dml.pop(cursor, None)
                    self.requests.pop(cursor, None)
                if not head["options"] & TNS_EXEC_OPTION_EXECUTE:
                    return self.describe(stream, backend, seq, cursor, request.sql, request)
                if is_query(request.sql):
                    columns = backend.describe(request.sql)
                    if columns and all(c.data_type not in (8, 24, 109, 112, 113, 114, 119) for c in columns):
                        # OCI with prefetch disabled has not installed its
                        # defines yet. Sending inline values here crashes the
                        # Windows OCI conversion code used by PL/SQL Developer.
                        result = backend.execute(request.sql, request.binds)
                        if result.rows and len(self.results) >= 4:
                            raise BackendError('too many pending query results', ora_code=4030)
                        cursor = cursor or self.allocate(backend)
                        self.statements[cursor] = (request.sql, list(result.columns))
                        self.requests[cursor] = request
                        if result.rows:
                            self.results[cursor] = (list(result.columns), list(result.rows))
                        response = tns.encode_describe_oci(list(result.columns)) + tns._oci_dcb_tail(len(result.columns))
                        stream.write_packet(TNS_DATA, response + row_status(cursor, seq.next(), more=bool(result.rows)))
                        return None, [], {}
                if is_reusable_dml(request.sql):
                    cursor = cursor or self.allocate(backend)
                    return self.execute_dml(stream, backend, seq, cursor, request)
                # A full execute can replace a statement handle's SQL. Do not
                # allow a later short execute to find the older statement.
                if cursor:
                    self.statements.pop(cursor, None)
                    self.results.pop(cursor, None)
                    self.dml.pop(cursor, None)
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

    def allocate(self, backend):
        if len(self.statements) + len(self.dml) >= backend.open_cursor_limit():
            raise BackendError('maximum open cursors exceeded', ora_code=1000)
        cursor = next((n for n in range(3, 256) if n not in self.statements and n not in self.dml), 0)
        if not cursor:
            raise BackendError('maximum open cursors exceeded', ora_code=1000)
        return cursor

    def execute_dml(self, stream, backend, seq, cursor, request, cached=False):
        result = backend.execute(request.sql, request.binds)
        if request.autocommit:
            backend.commit()
        self.statements.pop(cursor, None)
        self.results.pop(cursor, None)
        self.requests.pop(cursor, None)
        self.dml[cursor] = request
        keyword = request.sql.lstrip().split(None, 1)[0].upper()
        fields = {
            **tns._OCI_OER_STATEMENT,
            'status': 2, 'sequence': seq.next(), 'row_kind': result.rowcount,
            'error_pos': 12, 'command_type': tns._OCI_DML_CMD.get(keyword, 2),
            'rowid': tns._OCI_DML_ROWID, 'call_sequence': tns._ENCODE_OCI_CALL_SEQ.get(),
            'unpinned_80': 0x0D, 'rowcount': result.rowcount, 'category': cursor,
        }
        response = tns._oci_oer(fields) + tns._OCI_DML_FRAME_TRAILER
        if not cached:
            response = (tns._oci_status_frame_prefix(cursor, row_producing=True, dml=True)
                        + response)
        stream.write_packet(TNS_DATA, response)
        return None, [], {}

    def describe(self, stream, backend, seq, cursor, sql, request=None):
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
            cursor = self.allocate(backend)
        if not 3 <= cursor <= 255:
            raise BackendError("invalid cursor", ora_code=1001)
        self.statements[cursor] = (sql, columns)
        self.requests[cursor] = request
        description = tns.encode_describe_oci(columns) + tns._oci_dcb_tail(len(columns))
        stream.write_packet(TNS_DATA, description + row_status(cursor, seq.next()))
        return None, [], {}

    def execute(self, stream, backend, seq, cursor, count, cached=False):
        sql, columns = self.statements[cursor]
        self.results.pop(cursor, None)
        request = self.requests.get(cursor)
        binds = request.binds if request else []
        if placeholder_count(sql) and not binds:
            raise BackendError('not all variables bound', ora_code=1008)
        result = backend.execute(sql, binds)
        if count == 0:
            if result.rows:
                if len(self.results) >= 4:
                    raise BackendError('too many pending query results', ora_code=4030)
                self.results[cursor] = (columns, list(result.rows))
            status = tns.encode_oci_oer(1, sequence=seq.next(), category=cursor)
            if not cached:
                status = tns._oci_status_frame_prefix(cursor, row_producing=True) + status
            stream.write_packet(TNS_DATA, status)
            return None, [], {}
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
