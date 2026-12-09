"""Keep JDBC Thin ANO negotiation distinct from the native OCI dialect."""
from seerdb.server import session as wire_session
from seerdb.server.framing import PacketStream
from seerdb.server import auth
from seerdb.server import handshake
from seerdb.server.identity import IDENTITY_21
from seerdb.common import tns
from seerdb.common.tns_consts import FIELD_VERSION_21_1
from contextvars import ContextVar
from dataclasses import replace

_jdbc = ContextVar('gturackle_jdbc_client', default=False)
_sequence = ContextVar('gturackle_jdbc_sequence', default=0)
_cached_types = ContextVar('gturackle_jdbc_bind_types', default=None)
_active_cursors = ContextVar('gturackle_jdbc_cursors', default=None)
_current_exec = ContextVar('gturackle_jdbc_execute', default=None)
_windows_oci = ContextVar('gturackle_windows_oci', default=False)
_build_caps = handshake.build_caps_block_reply
_outbind_rxd = tns._oci_outbind_rxd
_parse_exec_by_cursor_oci = tns.parse_exec_by_cursor_oci
_decode_auth_head = tns.decode_auth_head
_all8_blocks = tns._all8_blocks
_parse_exec = tns.parse_exec
_encode_query_response = wire_session.encode_query_response
_encode_oer = tns._encode_oer
_describe_body = tns._encode_describe_body
_skip_piggybacks = wire_session._skip_piggybacks
_all8_from_thin = tns._ALL8_FROM_THIN
_client_field_version = wire_session.client_field_version
_read_chunked_sql = tns._read_chunked_sql


def read_chunked_sql(data, total_len):
    raw, end = _read_chunked_sql(data, total_len)
    # An AL32UTF8 client declares the exact SQL byte length. The upstream
    # reader stops at that length before consuming the CLR zero terminator,
    # shifting the following options and every bind descriptor by one byte.
    if len(raw) == total_len and data[end:end + 1] == b'\x00':
        end += 1
    return raw, end


def client_field_version(payload):
    version = _client_field_version(payload)
    if _jdbc.get() and version is not None:
        # JDBC 23 advertises its own maximum in DTY even after PRO has offered
        # 21c. Its subsequent calls use that lower negotiated version. Reading
        # them as 23c consumes the options as a token and the SQL as a NUL.
        return min(version, FIELD_VERSION_21_1)
    return version


def all8_from_thin(*args, **kwargs):
    head, after = _all8_from_thin(*args, **kwargs)
    types = _cached_types.get()
    if (_jdbc.get() and types and not head['sql_present']
            and not head['bind_count'] and after[:1] == bytes([7])):
        # JDBC omits both the OAC descriptors and their count on a cached
        # execute; the cursor's original descriptors still govern the RXD.
        head['bind_count'] = len(types)
    return head, after


def skip_piggybacks(*args, **kwargs):
    body = _skip_piggybacks(*args, **kwargs)
    if _jdbc.get() and len(body) >= 3 and body[0] == 3:
        _sequence.set(body[2])
    return body


class JdbcCodec(tns._ThinCodec):
    # JDBC's unmarshalSB1 reads a signed variable-width integer even when its
    # negotiated version makes Python Thin read a single byte for the scale.
    scale = staticmethod(tns._encode_signed_sb4)


_jdbc_describe = tns.wire_schema.compile_encoder(tns._DESCRIBE_BODY, JdbcCodec())


def describe_body(columns):
    if _jdbc.get():
        return _jdbc_describe(tns._describe_body_values(columns))
    return _describe_body(columns)


def encode_oer(*args, **kwargs):
    if _jdbc.get():
        kwargs['call_number'] = _sequence.get()
        token = tns._ENCODE_SERVER_FIELD_VERSION.set(tns._ENCODE_FIELD_VERSION.get())
        try:
            return _encode_oer(*args, **kwargs)
        finally:
            tns._ENCODE_SERVER_FIELD_VERSION.reset(token)
    return _encode_oer(*args, **kwargs)


def _uint(value):
    size = (value.bit_length() + 7) // 8
    return bytes([size]) + value.to_bytes(size, "big")


def encode_query_response(columns, rows, *, cursor_id=0, more=False):
    request = _current_exec.get()
    cursors = _active_cursors.get()
    if (_jdbc.get() and request and request.cursor and not request.sql and cursors
            and cursors.query_sql(request.cursor) is None and cursors.dml_sql(request.cursor) is None):
        # A returned REF CURSOR already carried its describe in the OUT bind.
        return tns.encode_fetch_response(columns, rows, cursor_id=cursor_id, more=more)
    response = _encode_query_response(columns, rows, cursor_id=cursor_id, more=more)
    if _jdbc.get():
        # JDBC obtains its statement handle from AL8O4 in the RPA reply.
        # The OER cursor field alone is insufficient for a successful parse.
        rpa = (bytes([8]) + _uint(3) + _uint(0)
               + _uint(0) + _uint(cursor_id)
               + _uint(0) + _uint(0) + _uint(0))
        return rpa + response
    return response


def parse_exec(payload, *args, **kwargs):
    token = _cached_types.set(kwargs.get('bind_types', args[0] if args else None))
    try:
        request = _parse_exec(payload, *args, **kwargs)
    finally:
        _cached_types.reset(token)
    if _jdbc.get():
        options, _ = tns.decode_ub4(payload[3:])
        if not options & 0x40:
            request = replace(request, fetch=0)
    _current_exec.set(request)
    return request


def all8_blocks(field_version, **kwargs):
    blocks = _all8_blocks(field_version, **kwargs)
    if _jdbc.get():
        blocks.update(framed_sql=False, bare_sql=True)
    return blocks


def decode_auth_head(payload, field_version):
    if not _jdbc.get():
        return _decode_auth_head(payload, field_version)
    # JDBC retains the raw username field in OSESSKEY and AUTH. Modern
    # python-oracledb prefixes that same field with a DALC length.
    return tns._AUTH_HEAD_FROM_THIN(payload, {
        'has_user_ptr': False, 'user_prefixed': False, 'user_raw': True,
    })


class CompatiblePacketStream(PacketStream):
    def read_packet(self, *args, **kwargs):
        while True:
            packet = super().read_packet(*args, **kwargs)
            if not packet or packet[0] != 6:
                return packet
            body = packet[1]
            if body[:1] == b'\x01' and b'IBMPC/WIN_NT64' in body:
                _windows_oci.set(True)
            if len(body) >= 3 and body[0] == 3:
                _sequence.set(body[2])
            if body[:1] == bytes([1]) and b'Java_TTC' in body[:80]:
                # JDBC reads PRO/DTY without TTC end markers. A marker left
                # after PRO otherwise becomes an invalid datatype token.
                self.end_of_response = False
                _jdbc.set(True)
                # The SHA-2 challenge requires the modern O7LOGON capability.
                caps = bytearray(handshake._SERVER_COMPILE_CAPS)
                caps[4] |= 0x20
                handshake._SERVER_COMPILE_CAPS = bytes(caps)
            if _jdbc.get() and body[:2] == bytes([3, 59]):
                # seerdb 3.5 handles the native version call but omits its Thin
                # counterpart. JDBC asks for it immediately after login.
                banner = IDENTITY_21.banner
                self.write_packet(6, bytes([8]) + _uint(len(banner)) + banner
                                  + _uint(IDENTITY_21.version_no)
                                  + bytes([9]) + _uint(1) + _uint(0))
                continue
            return packet


def opens_with_oci_ano(payload):
    # OCI stamps 0 (or a pre-10g release); JDBC stamps its own release.
    return (payload[:4] == bytes.fromhex('deadbeef') and len(payload) >= 10
            and payload[6] < 10 and payload[6:10] != bytes.fromhex('08105000'))


def is_ano_negotiation(payload):
    return (payload[:4] == bytes.fromhex('deadbeef') and len(payload) >= 10
            and not opens_with_oci_ano(payload))


def build_caps_block_reply(*args, **kwargs):
    body = _build_caps(*args, **kwargs)
    # Native Windows x64 and Linux x64 share the supported little-endian
    # 64-bit TTC layout. Advertise that native ABI to Windows rather than
    # requesting the heterogeneous conversion dialect, which we do not speak.
    if kwargs.get('oci') and _windows_oci.get():
        body = body.replace(b'x86_64/Linux 2.4.xx', b'IBMPC/WIN_NT64-9.1.0')
    return body


def outbind_rxd(values, types, forms=None):
    forms = forms or [1] * len(values)
    cells = []
    for value, typ, form in zip(values, types, forms):
        cell = _outbind_rxd([value], [typ], [form])[1:]
        if not _windows_oci.get() and typ[0] in (1, 96) and (value is None or isinstance(value, str)):
            # The Linux native dialect carries a second UB2 after the indicator.
            # Windows OCI 19 expects only the existing indicator; adding this
            # slot there produces ORA-03106 in PL/SQL Developer.
            # A NUMBER has only the indicator. Omitting the character slot
            # makes the client consume the next value or RPA as its length.
            if value is None:
                cell = cell[:-2] + b'\xff\xff'
            cell += b'\x00\x00'
        cells.append(cell)
    return b'\x07' + b''.join(cells)


def parse_exec_by_cursor_oci(body, types):
    # An all-OUT block has the 19-byte EXEC header and no RXD values.
    # The pinned adapter's length guard incorrectly requires a twentieth byte.
    if len(body) == 19 and not types and body[:2] == b'\x03\x04':
        fields, _ = tns._EXEC_BY_CURSOR_FROM_OCI(body)
        return fields['cursor'], []
    return _parse_exec_by_cursor_oci(body, types)


def install():
    tns._read_chunked_sql = read_chunked_sql
    tns._oci_outbind_rxd = outbind_rxd
    tns.parse_exec_by_cursor_oci = parse_exec_by_cursor_oci
    wire_session.parse_exec_by_cursor_oci = parse_exec_by_cursor_oci
    for name, schema in [('_REFCURSOR_OUT_THIN', tns._REFCURSOR_OUT)]:
        original = getattr(tns, name)
        jdbc_encoder = tns.wire_schema.compile_encoder(schema, JdbcCodec())
        def encode(values, _original=original, _jdbc_encoder=jdbc_encoder):
            return _jdbc_encoder(values) if _jdbc.get() else _original(values)
        setattr(tns, name, encode)
    wire_session.opens_with_oci_ano = opens_with_oci_ano
    handshake.build_caps_block_reply = build_caps_block_reply
    wire_session.is_ano_negotiation = is_ano_negotiation
    auth.decode_auth_head = decode_auth_head
    tns.decode_auth_head = decode_auth_head
    tns._all8_blocks = all8_blocks
    wire_session.parse_exec = parse_exec
    wire_session.encode_query_response = encode_query_response
    tns._encode_oer = encode_oer
    tns._encode_describe_body = describe_body
    wire_session._skip_piggybacks = skip_piggybacks
    tns._ALL8_FROM_THIN = all8_from_thin
    wire_session.client_field_version = client_field_version
    from oci_metadata import JdbcMetadata
    JdbcMetadata(_jdbc, JdbcCodec, _active_cursors).install()
