"""End-to-end scenarios using the published Oracle Thin driver."""
import datetime
import decimal
import os
import sys

import oracledb


def connect(port, user="app", password="test-password", service="ORCLPDB1", **options):
    connection = oracledb.connect(
        user=user,
        password=password,
        dsn=f"127.0.0.1:{port}/{service}",
        tcp_connect_timeout=2,
        retry_count=0,
        **options,
    )
    connection.call_timeout = 3000
    return connection


def expect_error(operation, *codes):
    try:
        operation()
    except oracledb.Error as error:
        cause = error
        while isinstance(cause, oracledb.Error):
            if cause.args[0].full_code in codes:
                return cause.args[0]
            cause = cause.__cause__
        raise AssertionError(f"expected one of {codes}, received {error}") from error
    raise AssertionError(f"expected one of {codes}")


def round_trip(port):
    expect_error(lambda: connect(port, service="elsewhere"), "DPY-6001")
    expect_error(lambda: connect(port, password="incorrect"), "ORA-01017")
    expect_error(lambda: connect(port, user="elsewhere"), "ORA-01017")
    os.environ["ORA_SDTZ"] = "+04:00"
    first = connect(port, sdu=512, stmtcachesize=2)
    first.ping()
    assert first.version == "21.3.0.0.0"
    assert first.thin is True
    with first.cursor() as cur:
        cur.prefetchrows = 1
        cur.arraysize = 2
        assert cur.execute("select dummy from sys.dual").fetchone() == ("X",)
        assert cur.description[0].type_code == oracledb.DB_TYPE_CHAR
        assert cur.execute("select user, sessiontimezone from dual").fetchone() == ("APP", "+04:00")
        assert cur.execute("select 7/2, :1 + :2 from dual", [4, 5]).fetchone() == (3.5, 9)
        date = cur.execute("select sysdate as s, date '2024-02-29' as d from dual").fetchone()
        assert isinstance(date[0], datetime.datetime)
        assert date[1] == datetime.datetime(2024, 2, 29)
        cur.execute("""CREATE TABLE invoices (
          ID NUMBER(10) PRIMARY KEY, LABEL VARCHAR2(4000), AMOUNT NUMBER(8,2),
          CREATED DATE, PAYLOAD RAW(20))""")
        sql = "INSERT INTO invoices VALUES (:id, :label, :amount, :created, :payload)"
        now = datetime.datetime(2024, 2, 29, 4, 5, 6)
        long_label = "շ€x" * 300
        cur.execute(sql, id=1, label=long_label, amount=decimal.Decimal("12.345"), created=now, payload=b"\x00\xff")
        assert cur.rowcount == 1
        cur.executemany(sql, [dict(id=i, label=f"invoiced {i}", amount=i, created=now, payload=bytes([i]))
                              for i in range(2, 8)])
        assert cur.rowcount == 6
        first.commit()
        cur.parse("SELECT id, created FROM invoices")
        assert [item.name for item in cur.description] == ["ID", "CREATED"]
        assert cur.description[0].precision == 10
        assert cur.description[0].null_ok is False
        query = "SELECT id, label, amount, created, payload FROM invoices WHERE id >= :minimum ORDER BY id"
        rows = cur.execute(query, minimum=1).fetchall()
        assert rows[0] == (1, long_label, 12.35, now, b"\x00\xff")
        assert [row[0] for row in rows] == list(range(1, 8))
        assert [row[0] for row in cur.execute(query, minimum=4)] == [4, 5, 6, 7]
        assert cur.execute(query, minimum=10).fetchall() == []
        assert cur.execute("SELECT :n + :n AS doubled, :e FROM dual", n=5, e=None).fetchone() == (10, None)
        dynamic = "SELECT :1 AS data_value FROM dual"
        assert cur.execute(dynamic, [10]).fetchone() == (10,)
        assert cur.execute(dynamic, ["text"]).fetchone() == ("text",)
        cur.execute("SELECT /* " + "x" * 2500 + " */ COUNT(*) FROM invoices")
        assert cur.fetchone() == (7,)
        cur.execute("BEGIN NULL; END;")
        assert cur.execute("SELECT data_type FROM user_tab_columns WHERE table_name='INVOICES' AND column_name='CREATED'").fetchone() == ("DATE",)
        expect_error(lambda: cur.execute("SELECT * FROM no_such_table"), "ORA-00942")
        expect_error(lambda: cur.execute("SELECT 1 FROM dual;"), "ORA-00933")
        expect_error(lambda: cur.execute("SELECT :zero / 0 FROM dual", zero=1), "ORA-01476")
        expect_error(lambda: cur.execute(sql, id=1, label="duplicate", amount=0, created=now, payload=None), "ORA-00001")
        first.rollback()
        assert cur.execute("SELECT COUNT(*) FROM invoices").fetchone() == (7,)
        first.autocommit = True
        cur.execute("UPDATE invoices SET label='committed' WHERE id=2")
        assert cur.rowcount == 1
        first.autocommit = False
        cur.execute("INSERT INTO invoices (id,label) VALUES (8,'discarded')")
    second = connect(port, sdu=512)
    try:
        expect_error(first.ping, "DPY-4011", "DPY-1001")
        with second.cursor() as cur:
            assert cur.execute("SELECT label FROM invoices WHERE id=2").fetchone() == ("committed",)
            assert cur.execute("SELECT COUNT(*) FROM invoices").fetchone() == (7,)
            cur.execute("UPDATE invoices SET label='rolled back' WHERE id=2")
        second.rollback()
        assert second.cursor().execute("SELECT label FROM invoices WHERE id=2").fetchone() == ("committed",)
    finally:
        second.close()
    try:
        first.close()
    except oracledb.Error:
        pass


def restarted(port):
    with connect(port, sdu=65537) as connection:
        with connection.cursor() as cur:
            assert cur.execute("SELECT COUNT(*) FROM invoices").fetchone() == (7,)
            assert cur.execute("SELECT label FROM invoices WHERE id=2").fetchone() == ("committed",)
            assert cur.execute("SELECT label FROM invoices WHERE id=8").fetchone() is None


if __name__ == "__main__":
    scenario = round_trip if sys.argv[1] == "round_trip" else restarted
    scenario(int(sys.argv[2]))
    print(f"{scenario.__name__} passed with python-oracledb {oracledb.__version__}")
