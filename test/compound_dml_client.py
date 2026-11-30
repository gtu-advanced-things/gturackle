"""Exercise MERGE, INSERT ALL and INSERT FIRST on Oracle Lite and Oracle 21c."""

import argparse
import os
import uuid

import oracledb


def run(dsn, password, system_password):
    suffix = uuid.uuid4().hex[:8].upper()
    target, source, audit, small, wide, sequence, reader = [
        f"OLTCD_{kind}_{suffix}" for kind in "TSAPWQR"
    ]
    scratch = "OLTCD_X_" + suffix
    checks = 0

    def connect(user="APP", pwd=password):
        return oracledb.connect(user=user, password=pwd, dsn=dsn, stmtcachesize=0, tcp_connect_timeout=8)

    def check(conn, sql, expected=0, binds=None, error=None):
        nonlocal checks
        with conn.cursor() as cursor:
            try:
                cursor.execute(sql, binds) if binds is not None else cursor.execute(sql)
            except oracledb.DatabaseError as exc:
                assert exc.args[0].code == error, (sql, exc.args[0].code, error)
            else:
                assert error is None, (sql, "expected an error", error)
                result = cursor.fetchall() if cursor.description else cursor.rowcount
                assert result == expected, (sql, result, expected)
        checks += 1

    base = f"merge into {target} t using {source} s on (t.id=s.id)"
    try:
        with connect() as conn:
            check(conn, f"create table {target}(id number primary key, n number default on null 5, note varchar2(10))")
            check(conn, f"create table {source}(id number, n number)")
            check(conn, f"create table {audit}(id number,n number)")
            check(conn, f"create table {small}(id number primary key, n number not null)")
            check(conn, f"create sequence {sequence} nocache")
            check(conn, f"insert into {target} values(1,10,'original')", 1)
            check(conn, f"insert into {source} values(1,20)", 1)
            check(conn, f"insert into {source} values(2,null)", 1)
            check(conn, f"insert into {source} values(3,30)", 1)
            check(conn, "commit")
            check(conn, base + " when not matched then insert (id,n) values(s.id,s.n) where s.id<3"
                  + " when matched then update set t.n=s.n where t.n<:1", 2, [15])
            check(conn, f"select id,n,note from {target} order by id", [(1,20,"original"),(2,5,None)])
            check(conn, "rollback")
            check(conn, f"merge into {target} t using (select :1 id, :2 val from dual) s on(t.id=s.id)"
                  + " when matched then update set n=s.val delete where t.n > :3", 1, [1, 40, 30])
            check(conn, f"select count(*) from {target}", [(0,)])
            check(conn, "rollback")
            check(conn, base + " when matched then update set n=default", 1)
            check(conn, f"select n from {target}", [(5,)])
            check(conn, "rollback")
            check(conn, base + " when matched then update set t.id=s.id", error=38104)
            check(conn, base + " when not matched then insert (id,n) values(s.id,t.n)", error=38101)
            check(conn, base + " when not matched then insert (id,n) values(s.id,7) where t.note is null", error=38102)

            check(conn, f"insert into {source} values(1,10)", 1)
            check(conn, "commit")
            ordered = f"merge into {target} t using (select * from {source} where id=1 order by n"
            check(conn, ordered + " asc) s on(t.id=s.id) when matched then update set n=s.n", 2)
            check(conn, "rollback")
            check(conn, f"insert into {audit} values(90,1)", 1)
            check(conn, ordered + " desc) s on(t.id=s.id) when matched then update set n=s.n", error=30926)
            check(conn, ordered + " asc) s on(t.id=s.id) when matched then update set n=20", error=30926)
            check(conn, f"select n from {target}", [(10,)])
            check(conn, f"select id from {audit}", [(90,)])
            check(conn, "rollback")

            check(conn, f"insert all into {audit} into {small}(id,n) values(k,:1) select 4 k, 14 v from dual", 2, [44])
            check(conn, f"select * from {audit}", [(4,14)])
            check(conn, f"select * from {small}", [(4,44)])
            check(conn, f"insert all into {audit} select 1 k from dual", error=947)
            check(conn, f"insert all into {audit} values(5,22) into {small} values(4,23) select dummy from dual", error=1)
            check(conn, f"select * from {audit}", [(4,14)])
            check(conn, f"insert all into {audit} values(5,22) into {small} values(5,null) select dummy from dual", error=1400)
            check(conn, f"select * from {audit}", [(4,14)])

            rows = f"select level k, level*10 v from dual connect by level<=3"
            check(conn, f"insert all when v>=20 then into {audit} values(k,100) into {audit} values(k,101)"
                  + f" when v>=30 then into {audit} values(k,200) else into {audit} values(k,300) {rows}", 6)
            check(conn, f"select id,n from {audit} where id<>4 order by id,n", [(1,300),(2,100),(2,101),(3,100),(3,101),(3,200)])
            check(conn, "rollback")
            check(conn, f"insert first when v>=20 then into {audit} values(k,100)"
                  + f" when v>=30 then into {audit} values(k,200) else into {audit} values(k,300) {rows}", 3)
            check(conn, f"select id,n from {audit} order by id,n", [(1,300),(2,100),(3,100)])
            check(conn, f"insert all when 1=0 then into {audit} values (8,{sequence}.nextval) {rows}", 0)
            check(conn, f"select {sequence}.currval from dual", [(3,)])
            check(conn, f"insert all into {audit} values(8,{sequence}.nextval) into {audit} values(9,{sequence}.nextval)"
                  + f" select dummy from dual", 2)
            check(conn, f"select id,n from {audit} where id>7 order by id", [(8,4),(9,4)])
            check(conn, base + f" when matched then update set t.n=20 when not matched then insert values(s.id,{sequence}.nextval,null)"
                  + " where s.id=0", error=30926)
            check(conn, "rollback")
            check(conn, f"alter sequence {sequence} restart start with 50")
            check(conn, f"merge into {target} t using (select 1 id from dual) s on (t.id=s.id)"
                  + f" when matched then update set n={sequence}.nextval where 1=0", 0)
            check(conn, f"select {sequence}.currval from dual", [(50,)])
            check(conn, f"merge into {target} t using (select 1 id from dual) s on (t.id=s.id)"
                  + f" when matched then update set n=20 when not matched then insert values(s.id,{sequence}.nextval,null)", 1)
            check(conn, f"select {sequence}.currval from dual", [(51,)])
            check(conn, "rollback")

            check(conn, f"create table {wide}(id number(38) primary key, n number(38))")
            large = 12345678901234567890123456789012345678
            check(conn, f"merge into {wide} t using (select :1 id from dual) s on (t.id=s.id)"
                  + " when not matched then insert values(s.id,:2)", 1, [large, large])
            check(conn, f"merge into {wide} t using (select :1 id from dual) s on (t.id=s.id)"
                  + " when matched then update set n=t.n-1", 1, [large])
            check(conn, f"select id,n from {wide}", [(large, large - 1)])
            check(conn, "commit")

            local = "select nvl2(dbms_transaction.local_transaction_id,1,0) from dual"
            check(conn, local, [(0,)])
            check(conn, "set transaction read only name 'audit'")
            check(conn, local, [(1,)])
            # DUAL is visible even if the reference's read-only snapshot predates fixture DDL.
            check(conn, "select dummy from dual", [("X",)])
            check(conn, "savepoint read_anchor")
            check(conn, "rollback to read_anchor")
            check(conn, f"update {target} set n=1", error=1456)
            check(conn, base + " when matched then update set n=1", error=1456)
            check(conn, f"insert all into {audit} values (1,1) select dummy from dual", error=1456)
            check(conn, f"select id from {target} for update", error=1456)
            check(conn, "set transaction read write", error=1453)
            check(conn, f"create table {scratch}(id number)")
            check(conn, local, [(0,)])
            check(conn, "set transaction isolation level serializable")
            check(conn, local, [(1,)])
            check(conn, "rollback")
            check(conn, "set transaction isolation level read committed")
            check(conn, "commit")
            check(conn, "set transaction isolation level repeatable", error=2179)
            check(conn, f"select id as k from {target} order by k for update of n wait 0", [(1,)])
            check(conn, local, [(1,)])
            check(conn, "rollback")
            check(conn, f"select id from {target} where id=-1 for update skip locked", [])
            check(conn, local, [(1,)])
            check(conn, "commit")
            check(conn, f"select id from {target} for update of missing_col nowait", error=904)
            check(conn, f"select id from {target} for update wait -1", error=30005)
            check(conn, f"select id from {target} for update wait 1.5", error=2017)
            check(conn, f"select id from {target} for update wait 4294967296", error=30005)
            check(conn, f"select distinct id from {target} for update", error=1786)
            check(conn, f"select count(*) from {target} for update", error=1786)
            check(conn, f"select id from {target} fetch first 1 rows only for update", error=2014)
            check(conn, f"select (select id from {target} for update) from dual", error=907)
            conn.autocommit = True
            check(conn, "select dummy from dual for update of dummy", [("X",)])
            check(conn, local, [(0,)])

        if system_password:
            reader_password = "CompoundDml21"
            with connect("SYSTEM", system_password) as conn:
                check(conn, f"create user {reader} identified by {reader_password}")
                check(conn, f"grant create session to {reader}")
            with connect() as conn:
                check(conn, f"grant update on {target} to {reader}")
                check(conn, f"grant read on {audit} to {reader}")
            with connect(reader, reader_password) as conn:
                query = f"merge into APP.{target} t using (select 1 id from dual) s on(t.id=s.id)"
                check(conn, query + " when matched then update set n=t.n+1", 1)
                check(conn, "rollback")
                check(conn, query + " when matched then update set n=t.n+1 when not matched then insert(id) values(s.id)",
                      error=1031)
                check(conn, f"merge into APP.{target} t using APP.{source} s on(t.id=s.id)"
                      + " when matched then update set n=s.n", error=942)
                check(conn, f"select n from APP.{target}", error=1031)
                check(conn, f"select id from APP.{audit} for update", error=1031)
                check(conn, query + f" when matched then update set n=(select max(n) from APP.{target})",
                      error=1031)
        print(f"{checks} compound DML and transaction checks passed ({'Thin' if oracledb.is_thin_mode() else 'OCI'})")
    finally:
        with connect() as conn, conn.cursor() as cursor:
            for statement, code in [(f"drop table {name} purge", 942) for name in (scratch, wide, small, audit, source, target)
                                   ] + [(f"drop sequence {sequence}", 2289)]:
                try:
                    cursor.execute(statement)
                except oracledb.DatabaseError as exc:
                    if exc.args[0].code != code:
                        raise
        if system_password:
            with connect("SYSTEM", system_password) as conn, conn.cursor() as cursor:
                try:
                    cursor.execute(f"drop user {reader} cascade")
                except oracledb.DatabaseError as exc:
                    if exc.args[0].code != 1918:
                        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dsn")
    parser.add_argument("--thick", action="store_true")
    args = parser.parse_args()
    if args.thick:
        oracledb.init_oracle_client()
    run(args.dsn, os.environ["OLT_COMPOUND_PASSWORD"], os.environ.get("OLT_COMPOUND_SYSTEM_PASSWORD"))
