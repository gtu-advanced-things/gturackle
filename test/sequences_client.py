"""Run sequence and identity cases against Oracle Lite or Oracle Database 21c."""

import argparse
import os
import uuid

import oracledb


def run(dsn, password, system_password):
    suffix = uuid.uuid4().hex[:8].upper()
    sequence, cached, local, cyclic, alias, target, always, fallback, invalid, copied, reader = [
        f"OLTSQ_{kind}_{suffix}" for kind in "SQLCATBFIXR"
    ]
    table = "OLTSQ_D_" + suffix
    defaults = "OLTSQ_N_" + suffix
    checks = 0

    def connect(user="APP", pwd=password):
        return oracledb.connect(user=user, password=pwd, dsn=dsn, stmtcachesize=0, tcp_connect_timeout=8)

    def check(conn, sql, expected=None, *, fields=None):
        nonlocal checks
        with conn.cursor() as cur:
            try:
                cur.execute(sql)
                result = cur.fetchall() if cur.description else None
            except oracledb.DatabaseError as error:
                result = error.args[0].code
            assert result == expected, (sql, result, expected)
            if fields is not None:
                assert tuple(col.name for col in cur.description) == fields
        checks += 1

    try:
        with connect() as conn:
            check(conn, f"create sequence {sequence} start with 10 increment by 2 maxvalue 50 nocache")
            check(conn, f"select {sequence}.currval from dual", 8002)
            check(conn, f"select {sequence}.currval, APP.{sequence}.nextval, {sequence}.nextval from dual", [(10, 10, 10)],
                  fields=("CURRVAL", "NEXTVAL", "NEXTVAL"))
            check(conn, f"select {sequence}.nextval from dual connect by level<=3", [(12,), (14,), (16,)])
            check(conn, f"select {sequence}.nextval from dual order by 1", 2287)
            check(conn, f"select {sequence}.nextval from dual fetch first 1 rows only", 2287)
            check(conn, f"select 1 from dual where {sequence}.nextval=20", 2287)
            check(conn, f"select sum({sequence}.nextval) from dual", 2287)
            check(conn, f"select (select {sequence}.nextval from dual) from dual", 2287)
            check(conn, f"select case when 1=0 then {sequence}.nextval else 1 end from dual", [(1,)])
            check(conn, f"select {sequence}.currval from dual", [(18,)])
            check(conn, f"select last_number,cache_size from user_sequences where sequence_name='{sequence}'", [(20, 0)])

            check(conn, f"create table {target}(id number primary key, a number, b number)")
            check(conn, f"insert into {target} values (1,{sequence}.currval,{sequence}.nextval)")
            check(conn, f"select a,b from {target}", [(20, 20)])
            check(conn, "savepoint seq_keep")
            check(conn, f"insert into {target} values (2,{sequence}.nextval,{sequence}.nextval)")
            check(conn, "rollback to seq_keep")
            check(conn, f"select count(*) from {target}", [(1,)])
            check(conn, f"select {sequence}.currval from dual", [(22,)])
            check(conn, "rollback")
            check(conn, f"select {sequence}.nextval from dual", [(24,)])
            check(conn, f"insert into {target} select level,{sequence}.nextval,{sequence}.currval from dual connect by level<=3")
            check(conn, f"select a,b from {target} order by id", [(26, 26), (28, 28), (30, 30)])
            check(conn, f"update {target} set a={sequence}.nextval,b={sequence}.currval where id=2")
            check(conn, f"select a,b from {target} where id=2", [(32, 32)])
            check(conn, "commit")
            check(conn, f"create synonym {alias} for {sequence}")
            check(conn, f"select {alias}.nextval from dual", [(34,)])
            check(conn, f"create table {table} (n number default {sequence}.nextval, v number)")
            check(conn, f"insert into {table} (v) values(3)")
            check(conn, f"select * from {table}", [(36, 3)])
            check(conn, f"alter sequence {sequence} restart start with 11")
            check(conn, f"select {sequence}.currval from dual", [(36,)])
            check(conn, f"select {sequence}.nextval from dual", [(11,)])
            check(conn, f"alter sequence {sequence} increment by 3")
            check(conn, f"select {sequence}.nextval from dual", [(14,)])
            check(conn, f"alter sequence {sequence} maxvalue 13", 4009)
            check(conn, f"alter sequence {sequence} minvalue 15", 4007)

            check(conn, f"create sequence {invalid} increment by 0", 4002)
            check(conn, f"create sequence {invalid} cache 1", 4010)
            check(conn, f"create sequence {invalid} minvalue 2 maxvalue 2", 4004)
            check(conn, f"create sequence {invalid} start with 5 maxvalue 3", 4008)
            check(conn, f"create sequence {invalid} minvalue 1 maxvalue 4 cycle cache 4", 4013)
            check(conn, f"create sequence {cyclic} start with -3 increment by -2 minvalue -5 maxvalue -1 cycle nocache")
            check(conn, f"select {cyclic}.nextval from dual connect by level<=4", [(-3,), (-5,), (-1,), (-3,)])
            check(conn, f"alter sequence {cyclic} nocycle")
            check(conn, f"select {cyclic}.nextval from dual", [(-5,)])
            check(conn, f"select {cyclic}.nextval from dual", 8004)
            check(conn, f"create sequence {cached} cache 5")
            check(conn, f"select {cached}.nextval from dual", [(1,)])
            check(conn, f"select last_number,cache_size from user_sequences where sequence_name='{cached}'", [(6, 5)])
            check(conn, f"create sequence {local} start with 7 session")
            check(conn, f"select {local}.nextval from dual", [(7,)])
            check(conn, f"select {local}.nextval from dual", [(8,)])
            check(conn, f"select last_number,session_flag from user_sequences where sequence_name='{local}'", [(7, "Y")])

            check(conn, f"create table {always} (id number generated always as identity (start with 3 increment by 2 nocache) primary key, v number not null)")
            check(conn, f"insert into {always}(v) values(7)")
            check(conn, f"insert into {always} values(default,8)")
            check(conn, f"insert into {always} values(null,9)", 32795)
            check(conn, f"update {always} set id=99", 32796)
            check(conn, f"update {always} set id=default", 32796)
            check(conn, f"select id,v from {always} order by id", [(3, 7), (5, 8)])
            check(conn, "rollback")
            check(conn, f"insert into {always}(v) values(11)")
            check(conn, f"select id,v from {always}", [(7, 11)])
            check(conn, f"select column_name,generation_type from user_tab_identity_cols where table_name='{always}'", [("ID", "ALWAYS")])
            check(conn, f"alter table {always} modify (id generated by default on null as identity (restart start with 20))")
            check(conn, f"insert into {always} values(100,5)")
            check(conn, f"insert into {always} values(null,6)")
            check(conn, f"select id from {always} order by id", [(7,), (20,), (100,)])
            check(conn, f"alter table {always} modify id generated by default as identity (start with limit value)")
            check(conn, f"insert into {always}(v) values(24)")
            check(conn, f"select id from {always} where v=24", [(101,)])
            check(conn, f"insert into {always} values(null,7)", 1400)
            check(conn, f"create table {copied} as select id,v from {always}")
            check(conn, f"select count(*) from user_tab_identity_cols where table_name='{copied}'", [(0,)])
            check(conn, f"create table {fallback} (id number generated by default on null as identity, v number)")
            check(conn, f"insert into {fallback} select null,level from dual connect by level<=2")
            check(conn, f"select id,v from {fallback} order by id", [(1,1),(2,2)])
            check(conn, f"create table {invalid} (n varchar2(4) generated as identity)", 30675)
            check(conn, f"create table {invalid} (n number generated as identity,m number generated as identity)", 30669)
            check(conn, f"create table {invalid} (n number generated as identity default 5)", 2254)
            check(conn, f"create table {invalid} (n number generated as identity null)", 30670)
            check(conn, f"alter table {fallback} rename column id to entry_id")
            check(conn, f"select column_name from user_tab_identity_cols where table_name='{fallback}'", [("ENTRY_ID",)])
            check(conn, f"alter table {fallback} modify entry_id drop identity")
            check(conn, f"insert into {fallback}(v) values(3)")
            check(conn, f"select entry_id,v from {fallback} order by v", [(1,1),(2,2),(None,3)])
            check(conn, f"select nullable,identity_column,data_default from user_tab_columns where table_name='{fallback}' and column_name='ENTRY_ID'",
                  [("Y","NO",None)])
            check(conn, f"create table {invalid}(v number)")
            check(conn, f"insert into {invalid} values(14)")
            check(conn, f"insert into {invalid} values(13)")
            check(conn, f"alter table {invalid} add (n number generated always as identity (start with 7 increment by 3 nocache), note varchar2(2))")
            check(conn, f"select n,v from {invalid} order by n", [(7,14),(10,13)])
            check(conn, f"insert into {invalid}(v) values(4)")
            check(conn, f"select n from {invalid} where v=4", [(13,)])
            check(conn, f"alter table {invalid} drop column n")
            check(conn, f"select count(*) from user_tab_identity_cols where table_name='{invalid}'", [(0,)])
            check(conn, f"create table {defaults}(id number primary key, n number default on null 9)")
            check(conn, f"insert into {defaults} values(1,null)")
            check(conn, f"insert into {defaults} values(2,5)")
            check(conn, f"update {defaults} set n=null where id=1", 1407)
            check(conn, f"alter table {defaults} add k number default on null 19")
            check(conn, f"insert into {defaults} select 3,null,null from dual")
            check(conn, f"select * from {defaults} order by id", [(1,9,19),(2,5,19),(3,9,19)])
            check(conn, f"select default_on_null,identity_column,nullable from user_tab_columns where table_name='{defaults}' and column_name='N'",
                  [("YES","NO","N")])
            check(conn, f"drop table {defaults} purge")
            check(conn, f"create table {defaults}(n number default on null 9 null)", 30665)
            check(conn, f"drop table {always} purge")
            check(conn, f"select count(*) from user_tab_identity_cols where table_name='{always}'", [(0,)])

        with connect() as conn:
            check(conn, f"select {sequence}.currval from dual", 8002)
            check(conn, f"select {sequence}.nextval from dual", [(17,)])
            check(conn, f"select {local}.nextval from dual", [(7,)])

        if system_password:
            reader_password = "SequenceCheck22"
            with connect("SYSTEM", system_password) as admin:
                check(admin, f"create user {reader} identified by {reader_password}")
                check(admin, f"grant create session to {reader}")
            with connect(reader, reader_password) as conn:
                check(conn, f"select APP.{sequence}.nextval from dual", 942)
            with connect() as conn:
                check(conn, f"grant select on {alias} to {reader}")
            with connect(reader, reader_password) as conn:
                check(conn, f"select APP.{sequence}.nextval from dual", [(20,)])
                check(conn, f"select sequence_name from all_sequences where sequence_name='{sequence}'", [(sequence,)])
            with connect() as conn:
                check(conn, f"revoke select on {sequence} from {reader}")
            with connect(reader, reader_password) as conn:
                check(conn, f"select APP.{alias}.nextval from dual", 942)
        print(f"{checks} sequence, identity and default checks passed ({'Thin' if oracledb.is_thin_mode() else 'OCI'})")
    finally:
        with connect() as conn:
            for name in (table, target, always, fallback, invalid, copied, defaults):
                cleanup(conn, f"drop table {name} purge", 942)
            cleanup(conn, f"drop synonym {alias}", 1434)
            for name in (sequence, cyclic, cached, local, invalid):
                cleanup(conn, f"drop sequence {name}", 2289)
        if system_password:
            with connect("SYSTEM", system_password) as admin:
                cleanup(admin, f"drop user {reader} cascade", 1918)


def cleanup(conn, sql, missing):
    with conn.cursor() as cur:
        try:
            cur.execute(sql)
        except oracledb.DatabaseError as error:
            if error.args[0].code != missing:
                raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dsn")
    parser.add_argument("--thick", action="store_true")
    args = parser.parse_args()
    if args.thick:
        oracledb.init_oracle_client()
    run(args.dsn, os.environ["OLT_SEQUENCE_PASSWORD"], os.environ.get("OLT_SEQUENCE_SYSTEM_PASSWORD"))
