"""Run the same account and privilege cases on Oracle Lite and Oracle 21c."""

import argparse
import os
import uuid

import oracledb


def check(dsn, system_password, sys_password):
    suffix = uuid.uuid4().hex[:8].upper()
    owner, reader, receiver, denied, inner, outer, protected = [
        f"OLTS_{name}_{suffix}" for name in ("A", "B", "C", "D", "R", "S", "P")
    ]
    original = "AcountTest21"
    updated = "ChangeTest42"
    system = "SYSTEM", system_password
    admin = "SYS", sys_password, oracledb.SYSDBA
    checks = 0

    def execute(identity, steps):
        nonlocal checks
        with oracledb.connect(user=identity[0], password=identity[1], dsn=dsn,
                              mode=identity[2] if len(identity) > 2 else 0, tcp_connect_timeout=8) as conn:
            with conn.cursor() as cursor:
                for sql, expected in steps:
                    try:
                        cursor.execute(sql)
                        result = cursor.fetchall() if cursor.description else None
                    except oracledb.DatabaseError as error:
                        result = error.args[0].code
                    assert result == expected, (identity[0], sql, result, expected)
                    checks += 1

    def refuses(identity, code):
        nonlocal checks
        try:
            execute(identity, [])
        except oracledb.DatabaseError as error:
            assert error.args[0].code == code, (identity[0], error, code)
            checks += 1
        else:
            raise AssertionError(f"Unexpected login for {identity[0]}")

    def stat(sql):
        return sql, None

    try:
        refuses(("SYS", sys_password), 28009)
        execute(system, [
            ("select user, sys_context('USERENV','ISDBA') from dual", [("SYSTEM", "FALSE")]),
            ("select count(*) from dba_users where username in ('SYS','SYSTEM')", [(2,)]),
            *(stat(f"create user {name} identified by {original}") for name in (owner, reader, receiver, denied)),
            (f"create user {owner} identified by {original}", 1920),
            stat(f"alter user {owner} quota unlimited on users"),
            stat(f"grant create session, create table, create view to {owner}, {reader}"),
            stat(f"grant create session to {receiver}"),
            stat(f"create role {inner}"),
            stat(f"create role {outer}"),
            stat(f"create role {protected} identified by {original}"),
            stat(f"grant {inner} to {outer}"),
            (f"grant {outer} to {inner}", 1934),
            stat(f"grant {outer}, {protected} to {reader}"),
            (f"grant sysdba to {reader}", 1031),
        ])
        refuses((denied, original), 1045)
        refuses((owner, original, oracledb.SYSDBA), 1017)
        refuses((owner, "WrongPassword19"), 1017)

        execute((owner, original), [
            stat("create table ledger (id number primary key, note varchar2(30), score number)"),
            stat("insert into ledger values (1, 'visible', 10)"),
            stat("commit"),
            stat(f"grant read on ledger to {inner}"),
            stat(f"grant update (score) on ledger to {reader}"),
            stat(f"grant select on ledger to {protected}"),
            stat("create table secret (id number)"),
            stat("insert into secret values (70)"),
            stat("commit"),
        ])
        execute((reader, original), [
            ("select role from session_roles order by 1", sorted([(inner,), (outer,)])),
            (f"select {owner}.ledger.id, l.note from {owner}.ledger, {owner}.ledger l", [(1, "visible")]),
            (f"select * from {owner}.secret", 942),
            ("select username from dba_users", 942),
            (f"select table_name from all_tables where owner='{owner}' order by 1", [("LEDGER",)]),
            (f"select table_name from user_tables where table_name='LEDGER'", []),
            (f"update {owner}.ledger set score=11 where id=1", 1031),
            stat(f"update {owner}.ledger set score=11"),
            (f"update {owner}.ledger set id=2", 1031),
            (f"delete from {owner}.ledger", 1031),
            stat("rollback"),
            stat("set role none"),
            (f"select * from {owner}.ledger", 1031),
            (f"set role {protected}", 1979),
            (f"set role {protected} identified by WrongPassword19", 1979),
            stat(f"set role {protected} identified by {original}"),
            (f"select score from {owner}.ledger", [(10,)]),
            stat(f"alter session set current_schema={owner}"),
            ("select user, sys_context('USERENV','CURRENT_SCHEMA'), score from ledger", [(reader, owner, 10)]),
            ("select id from secret", 942),
        ])
        execute((owner, original), [stat(f"grant select on ledger to {reader} with grant option")])
        execute((reader, original), [
            stat(f"grant select on {owner}.ledger to {receiver}"),
            stat(f"create view report as select id, note from {owner}.ledger"),
            stat(f"grant select on report to {receiver}"),
        ])
        execute((receiver, original), [
            (f"select note from {owner}.ledger", [("visible",)]),
            (f"select id from {reader}.report", [(1,)]),
        ])
        execute((owner, original), [
            stat(f"revoke select on ledger from {reader}"),
            stat(f"grant references(id) on ledger to {reader}"),
        ])
        execute((receiver, original), [
            (f"select note from {owner}.ledger", 942),
            (f"select id from {reader}.report", 1031),
        ])
        execute((reader, original), [
            stat(f"create table ledger_ref (ref_id number constraint refkey references {owner}.ledger(id))"),
            ("insert into ledger_ref values(1)", 1950),
        ])
        execute((owner, original), [
            (f"revoke references on ledger from {reader}", 1981),
            stat(f"revoke references on ledger from {reader} cascade constraints"),
        ])
        execute(system, [
            stat(f"alter user {reader} quota unlimited on users"),
            stat(f"alter user {reader} default role none"),
            stat(f"alter user {receiver} account lock"),
        ])
        refuses((receiver, original), 28000)
        execute((reader, original), [
            ("select role from session_roles", []),
            (f"select score from {owner}.ledger", 1031),
            stat("insert into ledger_ref values(999)"),
            stat("commit"),
            stat(f"alter user {reader} identified by {updated} replace {original}"),
        ])
        refuses((reader, original), 1017)
        execute((reader, updated), [("select ref_id from ledger_ref", [(999,)])])
        execute(admin, [
            ("select user, sys_context('USERENV','ISDBA') from dual", [("SYS", "TRUE")]),
            (f"grant sysdba to {outer}", 1931),
            stat(f"grant sysdba to {denied}"),
            (f"select username,sysdba from v$pwfile_users where username='{denied}'", [(denied, "TRUE")]),
        ])
        execute((denied, original, oracledb.SYSDBA), [
            ("select user, sys_context('USERENV','AUTHENTICATED_IDENTITY'), sys_context('USERENV','ISDBA') from dual",
             [("SYS", denied, "TRUE")]),
        ])
        execute(admin, [stat(f"revoke sysdba from {denied}")])
        refuses((denied, original, oracledb.SYSDBA), 1017)
        execute(system, [
            (f"drop user {owner}", 1922),
            stat(f"drop user {owner} cascade"),
            stat(f"drop user {reader} cascade"),
            stat(f"drop role {inner}"),
        ])
        print(f"{checks} account and privilege checks passed ({'Thin' if oracledb.is_thin_mode() else 'OCI'})")
    finally:
        with oracledb.connect(user=admin[0], password=admin[1], dsn=dsn, mode=admin[2], tcp_connect_timeout=8) as conn:
            with conn.cursor() as cursor:
                for kind, names, missing in [("USER", (reader, owner, receiver, denied), 1918),
                                             ("ROLE", (outer, inner, protected), 1919)]:
                    for name in names:
                        try:
                            cursor.execute(f"drop {kind} {name}" + (" cascade" if kind == "USER" else ""))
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
    check(args.dsn, os.environ["OLT_SECURITY_SYSTEM_PASSWORD"], os.environ["OLT_SECURITY_SYS_PASSWORD"])
