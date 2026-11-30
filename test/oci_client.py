"""Exercise the two listeners using the same client libraries TOra loads."""

from datetime import datetime
import json
import subprocess
import sys

import oracledb


def connection(port, password="test-password", service="ORCLPDB1"):
    return oracledb.connect(user="APP", password=password,
                            dsn=f"127.0.0.1:{port}/{service}", tcp_connect_timeout=3)


def raises_ora(number, operation):
    try:
        operation()
    except oracledb.Error as error:
        assert error.args[0].code == number, str(error)
    else:
        raise AssertionError(f"expected ORA-{number:05d}")


def thin(port, stage):
    with connection(port) as conn, conn.cursor() as cursor:
        rows = cursor.execute("select id from oci_probe order by id").fetchall()
        assert rows == [(1,), (2,), (3,)], rows
        if stage == "pending":
            cursor.execute("insert into oci_probe(id, note) values (8, 'pending Thin')")
            print(json.dumps(rows), flush=True)
            # Keep this connection alive until the other listener evicts it.
            sys.stdin.readline()
            try:
                cursor.execute("select dummy from dual")
            except oracledb.Error:
                return
            raise AssertionError("OCI listener did not evict Thin session")
        print(json.dumps(rows))


def thick(thin_port, oci_port):
    oracledb.init_oracle_client()
    raises_ora(1017, lambda: connection(oci_port, password="wrong-password"))
    raises_ora(12514, lambda: connection(oci_port, service="unknown"))
    conn = connection(oci_port)
    cursor = conn.cursor()
    assert conn.version == "21.3.0.0.0", conn.version
    assert cursor.execute("select user, dummy from dual").fetchone() == ("APP", "X")
    cursor.execute("alter session set nls_timestamp_format = 'YYYY-MM-DD HH24:MI:SSXFF'")
    assert cursor.execute(
        "select value from nls_session_parameters where parameter = 'NLS_TIMESTAMP_FORMAT'"
    ).fetchone() == ("YYYY-MM-DD HH24:MI:SSXFF",)
    cursor.execute("""BEGIN SYS.DBMS_APPLICATION_INFO.SET_CLIENT_INFO('TOra test');
        SYS.DBMS_APPLICATION_INFO.SET_MODULE('TOra', 'Worksheet'); END;""")
    assert cursor.execute(
        "select sys_context('userenv','module'), sys_context('userenv','client_info') from dual"
    ).fetchone() == ("TOra", "TOra test")
    query = "select :1+1 as result, date '2020-06-10' as dt, 'თბილისი' as txt, hextoraw('FE') as val from dual"
    assert cursor.execute(query, [41]).fetchall() == [(42, datetime(2020, 6, 10), "თბილისი", b"\xfe")]
    assert cursor.execute("select 9223372036854775807 from dual").fetchone() == (9223372036854775807,)
    assert cursor.execute("select banner from v$version").fetchone()[0].startswith("Oracle Database 21c")
    raises_ora(904, lambda: cursor.execute("select missing from dual"))
    raises_ora(942, lambda: cursor.execute("select * from missing"))

    transaction_status = "select nvl2(dbms_transaction.local_transaction_id, 1, 0) from dual"
    assert cursor.execute(transaction_status).fetchone() == (0,)
    cursor.execute("create table oci_probe (id number primary key, note varchar2(80))")
    cursor.execute("insert into oci_probe values (:1, :2)", [1, "one"])
    assert cursor.rowcount == 1, cursor.rowcount
    assert cursor.execute(transaction_status + " /* open */").fetchone() == (1,)
    raises_ora(3115, lambda: cursor.executemany(
        "insert into oci_probe(id, note) values (:1, :2)", [(2, "two"), (3, None)]
    ))
    raises_ora(3115, lambda: cursor.executemany(
        "insert into oci_probe values (4, 'array without binds')", [(), ()]
    ))
    assert cursor.execute("select count(*) from oci_probe").fetchone() == (1,)
    cursor.execute("insert into oci_probe values (2, 'two')")
    cursor.execute("insert into oci_probe(id, note) values (3, :1)", [None])
    cursor.execute("savepoint before_update")
    cursor.execute("update oci_probe set note = 'unsaved' where id = 1")
    cursor.execute("rollback to before_update")
    assert cursor.execute("select note from oci_probe where id = 1").fetchone() == ("one",)
    conn.commit()
    assert cursor.execute(transaction_status + " /* committed */").fetchone() == (0,)

    cursor.arraysize = 7
    cursor.prefetchrows = 7
    assert cursor.execute("select level from dual connect by level <= 53").fetchall() == [
        (n,) for n in range(1, 54)
    ]
    cursor.execute("insert into oci_probe(id, note) values (7, 'pending Thick')")

    other = subprocess.Popen([sys.executable, __file__, "thin", thin_port, "pending"],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        assert json.loads(other.stdout.readline()) == [[1], [2], [3]]
        try:
            cursor.execute("select dummy from dual")
        except oracledb.Error:
            pass
        else:
            raise AssertionError("Thin listener did not evict OCI session")

        with connection(oci_port) as replacement:
            with replacement.cursor() as current:
                assert current.execute("select id from oci_probe order by id").fetchall() == [(1,), (2,), (3,)]
        other.communicate("\n", timeout=5)
        assert other.returncode == 0, other.returncode
    finally:
        if other.poll() is None:
            other.kill()
            other.communicate()

    print(f"OCI {oracledb.clientversion()} and Thin {oracledb.__version__}: login, describe, fetch, DML, errors and eviction verified")


if sys.argv[1] == "thin":
    thin(*sys.argv[2:])
else:
    thick(*sys.argv[2:])
