"""Compare standalone PL/SQL and its catalog behavior against Oracle 21c."""

import argparse
import os
import uuid

import oracledb


def run(dsn, password, system_password):
    tag = "OLTP_" + uuid.uuid4().hex[:8].upper()
    table, put, fac, read, adjust, bad, text_fn, reader, contextual, invoker, fail_out, commit_fn, early, role = [
        tag + "_" + letter for letter in "TPFRABSUCIOMEL"
    ]
    count = 0

    def connect(user="APP", secret=password):
        return oracledb.connect(user=user, password=secret, dsn=dsn, stmtcachesize=0, tcp_connect_timeout=8)

    def check(conn, sql, expected=0, *, binds=None, error=None, names=None):
        nonlocal count
        with conn.cursor() as cursor:
            try:
                cursor.execute(sql) if binds is None else cursor.execute(sql, binds)
            except oracledb.DatabaseError as exc:
                assert exc.args[0].code == error, (sql, str(exc), error)
            else:
                assert error is None, (sql, "expected error", error)
                result = cursor.fetchall() if cursor.description else cursor.rowcount
                assert result == expected, (sql, result, expected)
                if names is not None:
                    assert [c.name for c in cursor.description] == names, (sql, cursor.description, names)
        count += 1

    try:
        with connect() as conn:
            check(conn, f"create table {table}(id number primary key,n number)")
            check(conn, f"create procedure {put}(p_id number,p_n number default 5) as\n"
                  f"begin insert into {table}(id,n) values (p_id,p_n); end {put};")
            check(conn, f"create function {fac}(p_n pls_integer default 0) return number "
                  "authid current_user is v number := 1; "
                  f"begin for j in 1..p_n loop v := v*j; end loop; return v; end {fac};")
            check(conn, f"create function {read}(p_id number) return number as v number; "
                  f"begin select n into v from {table} where id=p_id; return v; "
                  "exception when no_data_found then return null; end;")
            check(conn, f"create procedure {adjust}(a in number,b in out number,c out number) as "
                  "begin b:=a+b; c:=b*2; end;")
            check(conn, f"create function {bad} return number as begin {put}(15); return 1; end;")
            check(conn, f"create function {text_fn}(x varchar2) return varchar2 as begin return upper(x); end;")
            check(conn, f"create function {contextual} return varchar2 as begin return "
                  "sys_context('USERENV','CURRENT_USER')||'/'||sys_context('USERENV','SESSION_USER'); end;")
            check(conn, f"create function {invoker} return varchar2 authid current_user as begin return "
                  "sys_context('USERENV','CURRENT_USER')||'/'||sys_context('USERENV','SESSION_USER'); end;")
            check(conn, f"select {fac}() from dual", [(1,)], names=[fac + "()"])
            check(conn, f"select app.{fac}(p_n=>5) from dual", [(120,)], names=[f"APP.{fac}(P_N=>5)"])
            check(conn, f"select {fac}(:1) as result from dual", [(24,)], binds=[4])
            check(conn, f"select {fac}(10) as result from dual where 1=0", [], names=["RESULT"])
            check(conn, f"select {read}(99) val,{text_fn}('éab') txt from dual", [(None, "ÉAB")])
            check(conn, f"call {put}(1)")
            check(conn, f"call {put}(:1,:2)", binds=[2, 17])
            check(conn, f"begin {put}(p_n=>{fac}(3),p_id=>3); end;")
            check(conn, f"begin {put}(:id,:n); {put}(:other,:n); end;", binds={"id": 4, "n": 9, "other": 5})
            check(conn, f"declare a number:=3; b number; begin {adjust}(10,a,b); {put}(6,a+b); end;")
            check(conn, f"declare v number; begin select n into v from {table} where id=3; "
                  f"if v=6 then {put}(7,70); elsif v=10 then {put}(7,100); else {put}(7,null); end if; end;")
            check(conn, f"declare v number:=0; begin for j in reverse 1..4 loop "
                  f"continue when j=3; v:=10*v+j; end loop; {put}(8,v); end;")
            check(conn, f"declare v number:=0; begin while v<10 loop v:=v+1; exit when v=4; end loop; {put}(9,v); end;")
            check(conn, f"declare v number:=30; begin declare v number:=3; begin {put}(10,v); end; {put}(11,v); end;")
            check(conn, f"declare e exception; begin raise e; exception when e then {put}(12,sqlcode); end;")
            check(conn, f"declare v number; begin select n into v from {table} where id=90; "
                  f"exception when no_data_found then {put}(13,sqlcode); end;")
            check(conn, f"declare v number; begin select n into v from {table}; "
                  f"exception when no_data_found or too_many_rows then {put}(14,sqlcode); end;")
            check(conn, f"begin {put}(1); exception when dup_val_on_index then {put}(15,sqlcode); end;")
            check(conn, f"declare v number(2); begin v:=100; exception when value_error then {put}(16,sqlcode); end;")
            check(conn, f"declare v number; begin v:=1/0; exception when zero_divide then {put}(17,sqlcode); end;")
            check(conn, f"select * from {table} order by id", [
                (1, 5), (2, 17), (3, 6), (4, 9), (5, 9), (6, 39), (7, 70), (8, 421), (9, 4),
                (10, 3), (11, 30), (12, 1), (13, 100), (14, -1422), (15, -1), (16, -6502), (17, -1476)
            ])
            check(conn, f"select {read}(2) val from dual", [(17,)])
            check(conn, f"select {bad}() val from dual", error=14551)
            check(conn, f"begin {put}(18); begin raise_application_error(-20017,'error'); "
                  "exception when others then raise; end; end;", error=20017)
            check(conn, f"select count(*) from {table} where id=18", [(0,)])
            check(conn, f"select count(*) from {table}", [(17,)])
            check(conn, "commit")
            check(conn, f"declare id number:=2; begin update {table} set n=n+1 where id=id; end;")
            check(conn, f"select {read}(1) val from dual", [(6,)])
            check(conn, "rollback")
            check(conn, f"declare v number; begin if sql%rowcount is null and not sql%isopen then "
                  f"update {table} set n=n+1 where id<=3; v:=sql%rowcount; end if; "
                  f"if sql%found then {put}(26,v); end if; "
                  f"delete from {table} where id=91; if sql%notfound then {put}(27,sql%rowcount); end if; end;")
            check(conn, f"select id,n from {table} where id in (26,27) order by id", [(26, 3), (27, 0)])
            check(conn, "rollback")
            check(conn, f"begin {put}(28); commit; {put}(29); raise_application_error(-20001,'post-commit'); end;", error=20001)
            check(conn, f"select id from {table} where id in (28,29) order by id", [(28,)])
            check(conn, f"begin {put}(29); rollback work; {put}(31); end;")
            check(conn, f"select id from {table} where id in (28,29,31) order by id", [(28,), (31,)])
            check(conn, "rollback")
            check(conn, f"call {put}(p_n=>55,p_id=>30)")
            check(conn, f"select {read}(30) val from dual", [(55,)])
            check(conn, "rollback")
            # Unhandled exceptions leave the caller's OUT and IN OUT variables unchanged.
            check(conn, f"create procedure {fail_out}(v in out number,w out number) as begin "
                  "v:=1; w:=2; raise_application_error(-20033,'copy out interrupted'); end;")
            check(conn, f"declare a number:=8; b number:=11; begin begin {fail_out}(a,b); "
                  f"exception when others then {put}(30,a*100+b); end; "
                  f"{adjust}(c=>b,b=>a,a=>1); {put}(31,a*100+b); end;")
            check(conn, f"select id,n from {table} where id in(30,31) order by id", [(30, 811), (31, 918)])
            check(conn, "rollback")
            check(conn, f"declare a number; b number; begin select id,n into a,b from {table} where id=3; "
                  f"{put}(32,a*100+b); end;")
            check(conn, f"select {read}(32) val from dual", [(306,)])
            check(conn, f"declare e exception; begin declare e exception; begin raise e; end; "
                  f"exception when e then {put}(33,100); when others then {put}(33,sqlcode); end;")
            check(conn, f"select {read}(33) val from dual", [(1,)])
            check(conn, f"begin declare v number(2):=100; begin null; "
                  f"exception when value_error then {put}(34,1); end; "
                  f"exception when value_error then {put}(34,2); end;")
            check(conn, f"select {read}(34) val from dual", [(2,)])
            check(conn, f"declare v number(4,2):=12.345; begin {put}(35,v*100); end;")
            check(conn, f"select {read}(35) val from dual", [(1235,)])
            check(conn, "declare v pls_integer; begin v:=2147483648; end;", error=1426)
            check(conn, "declare v pls_integer; begin v:=-2147483649; end;", error=1426)
            check(conn, "begin for i in 1..2147483648 loop exit; end loop; end;", error=1426)
            check(conn, "begin for i in null..1 loop exit; end loop; end;", error=6502)
            check(conn, f"declare lo pls_integer:=-2147483648; hi pls_integer:=2147483647; "
                  f"begin {put}(36,lo+1+hi); end;")
            check(conn, f"select {read}(36) val from dual", [(0,)])
            check(conn, f"declare v number:=0; begin for j in 3..2 loop v:=v+1; end loop; "
                  f"for j in 1.5..2.5 loop v:=v*10+j; end loop; {put}(37,v); end;")
            check(conn, f"select {read}(37) val from dual", [(23,)])
            check(conn, f"declare b boolean:=null; begin if b then {put}(38,0); else {put}(38,1); end if; end;")
            check(conn, f"select {read}(38) val from dual", [(1,)])
            check(conn, f"begin {put}(39,3); raise_application_error(-19999,'out of range'); end;", error=21000)
            check(conn, f"select count(*) from {table} where id=39", [(0,)])
            check(conn, "rollback")
            check(conn, f"create function {commit_fn} return number as begin commit; return 1; end;")
            check(conn, f"select {commit_fn}() result from dual", error=14552)
            check(conn, f"create function {early}(n number) return number as begin "
                  "loop if n=0 then return 77; end if; exit; end loop; end;")
            check(conn, f"select {early}(0) result from dual", [(77,)])
            check(conn, f"select {early}(1) result from dual", error=6503)
            check(conn, f"select object_name,procedure_name,object_type,subprogram_id,authid from user_procedures "
                  f"where object_name in ('{fac}','{put}') order by object_name",
                  [(fac, None, "FUNCTION", 1, "CURRENT_USER"), (put, None, "PROCEDURE", 1, "DEFINER")])
            check(conn, "select argument_name,position,sequence,data_type,defaulted,in_out from user_arguments "
                  f"where object_name='{fac}' order by sequence",
                  [(None, 0, 1, "NUMBER", "N", "OUT"), ("P_N", 1, 2, "BINARY_INTEGER", "Y", "IN")])
            check(conn, "select argument_name,position,data_type,in_out from user_arguments "
                  f"where object_name='{adjust}' order by position",
                  [("A", 1, "NUMBER", "IN"), ("B", 2, "NUMBER", "IN/OUT"), ("C", 3, "NUMBER", "OUT")])
            check(conn, f"select name,type,line,text from user_source where name='{put}' order by line", [
                (put, "PROCEDURE", 1, f"procedure {put}(p_id number,p_n number default 5) as\n"),
                (put, "PROCEDURE", 2, f"begin insert into {table}(id,n) values (p_id,p_n); end {put};")
            ])
            check(conn, f"select object_type,status from user_objects where object_name='{read}'", [("FUNCTION", "VALID")])
            check(conn, f"alter function {read} compile")
            check(conn, f"create procedure {put} as begin null; end;", error=955)
            check(conn, f"create procedure {table} as begin null; end;", error=955)
            check(conn, f"create table {put}(id number)", error=955)
            check(conn, f"drop function {put}", error=4043)
            check(conn, f"call {put}_MISSING()", error=6576)
            check(conn, f"begin {put}_MISSING; end;", error=6550)
            check(conn, f"begin {put}(); end;", error=6550)
            check(conn, f"begin {put}(30,invalid_arg=>8); end;", error=6550)
        if system_password:
            with connect("SYSTEM", system_password) as admin:
                check(admin, f"create user {reader} identified by IntegrationReader21")
                check(admin, f"grant create session to {reader}")
                check(admin, f"create role {role}")
                check(admin, f"grant {role} to {reader}")
                check(admin, "select count(*) from dba_arguments "
                      f"where owner='APP' and object_name='{adjust}'", [(3,)])
            with connect(reader, "IntegrationReader21") as conn:
                check(conn, f"begin APP.{put}(40); end;", error=6550)
                check(conn, f"create procedure {put} as begin null; end;", error=1031)
            with connect() as conn:
                for routine in (put, contextual, invoker):
                    check(conn, f"grant execute on {routine} to {reader}")
                check(conn, f"grant execute on {adjust} to {role}")
            with connect(reader, "IntegrationReader21") as conn:
                check(conn, f"call APP.{put}(40)")
                check(conn, "commit")
                check(conn, f"select APP.{contextual}() d, APP.{invoker}() i from dual", [(f"APP/{reader}", f"{reader}/{reader}")])
                check(conn, f"select authid from all_procedures where owner='APP' and object_name='{put}'", [("DEFINER",)])
                check(conn, f"select count(*) from all_procedures where owner='APP' and object_name='{read}'", [(0,)])
                check(conn, f"select * from APP.{table}", error=942)
                check(conn, "select count(*) from dba_arguments", error=942)
                check(conn, "select count(*) from all_arguments "
                      f"where owner='APP' and object_name='{adjust}'", [(3,)])
                role_call = f"declare a number:=2; b number; begin APP.{adjust}(1,a,b); end;"
                check(conn, role_call)
                check(conn, "set role none")
                check(conn, role_call, error=6550)
                check(conn, f"set role {role}")
                check(conn, role_call)
            with connect() as conn:
                check(conn, f"select {read}(40) val from dual", [(5,)])
                check(conn, f"create or replace procedure {put}(p_id number,p_n number default 6) as "
                      f"begin insert into {table} values(p_id,p_n); end;")
            with connect(reader, "IntegrationReader21") as conn:
                check(conn, f"call APP.{put}(41)")
                check(conn, "commit")
            with connect() as conn:
                check(conn, f"select {read}(41) val from dual", [(6,)])
                check(conn, f"revoke execute on {put} from {reader}")
                check(conn, f"drop procedure {adjust}")
                check(conn, f"create procedure {adjust}(a in number,b in out number,c out number) as "
                      "begin b:=a+b; c:=b*2; end;")
            with connect(reader, "IntegrationReader21") as conn:
                check(conn, f"begin APP.{put}(42); end;", error=6550)
                check(conn, role_call, error=6550)
                check(conn, "select count(*) from all_arguments "
                      f"where owner='APP' and object_name='{adjust}'", [(0,)])
    finally:
        with connect() as conn:
            for kind, name in [("procedure", p) for p in (put, adjust, fail_out)] + [
                ("function", f) for f in (fac, read, bad, text_fn, contextual, invoker, commit_fn, early)
            ] + [("table", table)]:
                try:
                    conn.cursor().execute(f"drop {kind} {name}")
                except oracledb.DatabaseError as exc:
                    if exc.args[0].code not in (4043, 942):
                        raise
        if system_password:
            with connect("SYSTEM", system_password) as conn:
                for ddl, missing in [(f"drop user {reader} cascade", 1918), (f"drop role {role}", 1919)]:
                    try:
                        conn.cursor().execute(ddl)
                    except oracledb.DatabaseError as exc:
                        if exc.args[0].code != missing:
                            raise

    print(f"{count} standalone PL/SQL, catalog and privilege checks passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dsn")
    parser.add_argument("--thick", action="store_true")
    args = parser.parse_args()
    if args.thick:
        oracledb.init_oracle_client()
    run(args.dsn, os.environ["OLT_PLSQL_PASSWORD"], os.environ.get("OLT_PLSQL_SYSTEM_PASSWORD"))
