"""JDBC's describe-before-execute call (ODNY / TTC 98)."""
from contextvars import ContextVar
import re

from seerdb.common import tns
from seerdb.common.exceptions import InterfaceError
from seerdb.server import session
from seerdb.server.backend import BackendError, BindVar, CursorResult, Result


class JdbcMetadata:
    def __init__(self, jdbc, codec, cursors):
        self.jdbc = jdbc
        self.pending = ContextVar('jdbc_metadata_request', default=None)
        self.cursors = cursors
        self.encode = tns.wire_schema.compile_encoder((
            ('n2', 'count'),
            ('each', 'columns', 'count', tns._DCB_COLUMN),
        ), codec())

    def install(self):
        skip = session._skip_piggybacks
        refuse = session._refuse_unhandled
        owner = self
        original = session._Cursors

        class Cursors(original):
            def __init__(self):
                super().__init__()
                owner.cursors.set(self)

        def skip_piggybacks(body, backend, *args, **kwargs):
            body = skip(body, backend, *args, **kwargs)
            if self.jdbc.get() and not getattr(backend, '_jdbc_catalog_adapter', False):
                execute = backend.execute
                def execute_with_catalog(sql, binds=()):
                    # Oracle JDBC 23 wraps getColumns in a SYS_REFCURSOR block
                    # because DATA_DEFAULT is LONG. Serve the same catalog
                    # result from the engine's visible column dictionary.
                    if (re.match(r'\s*declare\s+in_owner\s+varchar2', sql, re.I)
                            and re.search(r'\bfrom\s+all_tab_cols\s+t\b', sql, re.I)
                            and re.search(r':\w+\s*:=\s*xyzzy\s*;', sql, re.I)
                            and len(binds) == 4):
                        return self.columns(execute, binds)
                    return execute(sql, binds)
                backend.execute = execute_with_catalog
                backend._jdbc_catalog_adapter = True
            self.pending.set((backend, body) if self.jdbc.get() and body[:2] == b'\x03\x62' else None)
            return body

        def refuse_unhandled(stream, what):
            pending = self.pending.get()
            if pending is None or what != 'TTC function 98':
                return refuse(stream, what)
            self.pending.set(None)
            backend, body = pending
            try:
                whole = session._complete_message(stream, body, self.decode)
                if whole is None:
                    return
                cursor, sql = self.decode(whole)
                if not sql:
                    cursors = self.cursors.get()
                    sql = cursors.query_sql(cursor) or cursors.dml_sql(cursor)
                    if sql is None:
                        raise BackendError('invalid cursor', ora_code=1001)
                columns = list(backend.describe(sql))
                # ODNY's RPA starts directly with a column count, unlike the
                # DCB response to execute (max-row-size, count, reserved byte).
                response = b'\x08' + self.encode(tns._describe_body_values(columns))
                stream.write_packet(6, response + tns.encode_status(cursor_id=cursor))
            except BackendError as error:
                stream.write_packet(6, tns.encode_error(error.ora_code, str(error)))
            except InterfaceError as error:
                stream.write_packet(6, tns.encode_error(3115, str(error)))

        session._Cursors = Cursors
        session._skip_piggybacks = skip_piggybacks
        session._refuse_unhandled = refuse_unhandled

    @staticmethod
    def columns(execute, binds):
        values = [value.value if isinstance(value, BindVar) else value for value in binds]
        source = execute('''select owner,table_name,column_name,data_type,data_length,
            data_precision,data_scale,nullable,data_default,column_id,char_length,identity_column
            from all_tab_columns where owner like :1 escape '/'
            and table_name like :2 escape '/' and column_name like :3 escape '/'
            order by owner,table_name,column_id''', values[:3])
        names = ('TABLE_CAT TABLE_SCHEM TABLE_NAME COLUMN_NAME DATA_TYPE TYPE_NAME COLUMN_SIZE '
                 'BUFFER_LENGTH DECIMAL_DIGITS NUM_PREC_RADIX NULLABLE REMARKS COLUMN_DEF '
                 'SQL_DATA_TYPE SQL_DATETIME_SUB CHAR_OCTET_LENGTH ORDINAL_POSITION IS_NULLABLE '
                 'SCOPE_CATALOG SCOPE_SCHEMA SCOPE_TABLE SOURCE_DATA_TYPE IS_AUTOINCREMENT '
                 'IS_GENERATEDCOLUMN').split()
        numeric = {4, 6, 7, 8, 9, 10, 13, 14, 15, 16, 21}
        columns = [tns.ColumnMeta(name.encode(), 2 if i in numeric else 1,
                   22 if i in numeric else 32767, 22 if i in numeric else 32767,
                   charset=0 if i in numeric else 873, csfrm=0 if i in numeric else 1,
                   scale=-127 if i in numeric else 0) for i, name in enumerate(names)]
        types = {'VARCHAR2': 12, 'VARCHAR': 12, 'CHAR': 1, 'NCHAR': -15, 'NVARCHAR2': -9,
                 'NUMBER': 2, 'FLOAT': 6, 'DATE': 93, 'RAW': -3, 'LONG': -1, 'LONG RAW': -4,
                 'CLOB': 2005, 'NCLOB': 2011, 'BLOB': 2004, 'ROWID': -8, 'UROWID': -8,
                 'BINARY_FLOAT': 100, 'BINARY_DOUBLE': 101}
        rows = []
        for owner, table, name, typ, size, precision, scale, nullable, default, ordinal, chars, identity in source.rows:
            code = types.get(typ, -102 if 'LOCAL TIME ZONE' in typ else -101 if 'TIME ZONE' in typ else 93 if typ.startswith('TIMESTAMP') else 1111)
            width = precision if precision is not None else (0 if scale is None else 38) if typ == 'NUMBER' else chars if typ in {'CHAR','VARCHAR2','NCHAR','NVARCHAR2'} else size
            rows.append((None, owner, table, name, code, typ, width, 0,
                         -127 if typ == 'NUMBER' and scale is None else scale, 10,
                         0 if nullable == 'N' else 1, None, default, 0, 0, size,
                         ordinal, 'NO' if nullable == 'N' else 'YES', None, None,
                         None, None, identity, 'NO'))
        return Result(out_binds=[*values[:3], CursorResult(columns, rows)])

    @staticmethod
    def decode(payload):
        if len(payload) < 5 or payload[:2] != b'\x03\x62':
            raise InterfaceError('invalid JDBC describe request')
        cursor, rest = tns.decode_ub4(payload[4:])
        if not rest:
            raise tns.Truncated('describe SQL pointer missing')
        pointer, rest = rest[0], rest[1:]
        length, rest = tns.decode_ub4(rest)
        _, rest = tns.decode_ub4(rest)  # parse version
        if len(rest) < 2 + length:
            raise tns.Truncated('describe SQL incomplete')
        if bool(pointer) != bool(length):
            raise InterfaceError('invalid JDBC describe SQL length')
        return cursor, bytes(rest[2:2 + length]).decode('utf-8')
