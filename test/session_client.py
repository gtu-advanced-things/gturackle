"""Disposable server configured with two sessions and a 1.8-second idle timeout."""
import contextlib, json, sys, time
import oracledb
oracledb.init_oracle_client(lib_dir=sys.argv[3])
credentials = json.load(open(sys.argv[2]))
def connect():
    return oracledb.connect(**credentials, dsn=sys.argv[1])
a = connect()
b = c = None
try:
    q = a.cursor()
    q.execute('create table session_check(n number)')
    q.execute('insert into session_check values(9)')
    b = connect()
    assert b.cursor().execute('select count(*) from session_check').fetchone() == (0,)
    assert q.execute('select count(*) from session_check').fetchone() == (1,)
    try:
        unexpected = connect()
    except oracledb.DatabaseError as e:
        assert e.args[0].code == 18
    else:
        unexpected.close()
        raise AssertionError('Third session exceeded the configured limit')
    for _ in range(4):
        time.sleep(.65)
        b.ping()
    assert b.cursor().execute('select count(*) from session_check').fetchone() == (0,)
    c = connect()
    assert c.cursor().execute('select 42 from dual').fetchone() == (42,)
    c.close(); c = None
    b.cursor().execute('drop table session_check')
    print('PASS transaction isolation, two-session limit, idle rollback, active keepalive and slot reuse')
finally:
    for connection in (c, b, a):
        if connection:
            with contextlib.suppress(oracledb.Error):
                connection.close()
