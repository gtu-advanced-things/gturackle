"""Compare exact NUMBER storage and local synonyms through either Oracle client."""

import argparse
from decimal import Decimal
import os
import uuid

import oracledb


def run(dsn, password, system_password):
    token = uuid.uuid4().hex[:8].upper()
    table = "OLT_DEC_" + token
    second = "OLT_ALT_" + token
    alias = "OLT_SYN_" + token
    chain = "OLT_CHAIN_" + token
    public = "OLT_PUB_" + token
    view = "OLT_V_" + token
    index = "OLT_IDX_" + token
    copied = "OLT_COPY_" + token
    empty = "OLT_EMPTY_" + token
    maximum = 10 ** 38 - 1
    exact = Decimal("12345678901234567890123456.987654321001")
    duplicate = 12345678901234567890123456789012345678
    checks = 0

    def connect(user, pwd):
        return oracledb.connect(user=user, password=pwd, dsn=dsn, tcp_connect_timeout=6, stmtcachesize=0)

    def check(c, sql, expected=None, binds=None):
        nonlocal checks
        with c.cursor() as cursor:
            try:
                cursor.execute(sql, binds) if binds is not None else cursor.execute(sql)
                result = cursor.fetchall() if cursor.description else None
            except oracledb.DatabaseError as error:
                result = error.args[0].code
            assert result == expected, (sql, result, expected)
        checks += 1

    try:
        if system_password:
            with connect("SYSTEM", system_password) as system:
                check(system, f"create public synonym {public} for APP.{table}")
        with connect("APP", password) as conn:
            check(conn, f"create table {table} (n number(38) primary key, d number(38,12), marker number(38) default {duplicate})")
            check(conn, f"insert into {table} (n,d) values (:1,:2)", binds=[maximum, exact])
            check(conn, f"insert into {table} (n,d) values (:1,:2)", binds=[-maximum, exact.copy_negate()])
            check(conn, f"insert into {table} (n,d) values (9,2.5)")
            check(conn, f"insert into {table} (n,d) values (0,null)")
            check(conn, "commit")
            check(conn, f"select n,d,marker from {table} order by n",
                  [(-maximum, exact.copy_negate(), duplicate), (0, None, duplicate),
                   (9, Decimal("2.5"), duplicate), (maximum, exact, duplicate)])
            check(conn, f"select n from {table} where n=:n", [(maximum,)], [maximum])
            check(conn, f"select n from {table} where n between -1 and 10 order by n", [(0,), (9,)])
            check(conn, f"select n from {table} where n in (0, 9, null) order by n", [(0,), (9,)])
            check(conn, f"select n from {table} where n not in (99, null)", [])
            check(conn, f"select n-1,d+0.000000000001,to_char(n) from {table} where n=:n",
                  [(maximum - 1, Decimal("12345678901234567890123456.987654321002"), str(maximum))], [maximum])
            check(conn, f"select sum(n),sum(d),avg(d),min(n),max(n) from {table}",
                  [(9, Decimal("2.5"), Decimal("0.8333333333333333333333333333333333333333"), -maximum, maximum)])
            check(conn, f"insert into {table} (n) values (:1)", 1, [maximum])
            check(conn, f"insert into {table} (n) values (:1)", 1438, [10 ** 38])
            check(conn, f"update {table} set n=n-2 where n=:1", binds=[maximum])
            check(conn, "rollback")
            check(conn, f"select n from {table} where n=:1", [(maximum,)], [maximum])
            check(conn, f"create table {copied} as select n,d,marker from {table}")
            check(conn, f"select max(n) from {copied}", [(maximum,)])
            check(conn, f"insert into {copied}(n) values(:1)", binds=[maximum])
            check(conn, f"select count(*) from {copied} where marker is null", [(1,)])
            check(conn, f"select nullable,data_default from user_tab_columns where table_name='{copied}' and column_name='N'",
                  [("Y", None)])
            check(conn, f"create table {empty} as select n+1 calc, d from {copied} where n is null")
            check(conn, f"select data_type from user_tab_columns where table_name='{empty}' order by column_id",
                  [("NUMBER",), ("NUMBER",)])
            check(conn, f"drop table {empty} purge")
            check(conn, f"create table {empty} as select 1 from dual", 998)
            check(conn, f"create table {empty} (x number) as select 1 from dual", 1773)
            check(conn, f"create table {empty} (x, y) as select 1 from dual", 1730)
            check(conn, f"create table {empty} as select null as n from dual", 1723)
            check(conn, f"create table {empty} (x) as select 1 from dual")
            check(conn, f"select x from {empty}", [(1,)])
            check(conn, f"create table {second}(n number(38))")
            check(conn, f"insert into {second} values(13)")
            check(conn, f"create synonym {alias} for {table}")
            check(conn, f"create synonym {chain} for {alias}")
            check(conn, f"create synonym {alias} for {table}", 955)
            check(conn, f"create table {alias}(n number)", 955)
            check(conn, f"select a.n from {chain} a where a.n=9", [(9,)])
            check(conn, f"create index {index} on {alias}(d)")
            check(conn, f"create view {view} as select n from {chain}")
            check(conn, f"select min(n) from {view}", [(-maximum,)])
            check(conn, f"update {alias} set d=20 where n=9")
            check(conn, f"select d from {table} where n=9", [(20,)])
            check(conn, f"create or replace synonym {alias} for {second}")
            check(conn, f"select n from {view}", [(13,)])
            check(conn, f"select table_name from user_synonyms where synonym_name='{alias}'", [(second,)])
            check(conn, f"create or replace synonym {alias} for {chain}")
            check(conn, f"select n from {chain}", 1775)
            check(conn, f"drop synonym {alias}")
            check(conn, f"select n from {chain}", 980)
            check(conn, f"select n from {view}", 4063)
            check(conn, f"create synonym {alias} for {second}")
            check(conn, f"select n from {view}", [(13,)])
            if system_password:
                check(conn, f"select max(n) from {public}", [(maximum,)])
                check(conn, f"create table {public}(n number)")
                check(conn, f"insert into {public} values(7)")
                check(conn, f"select n from {public}", [(7,)])
                check(conn, f"drop table {public} purge")
                check(conn, f"select max(n) from {public}", [(maximum,)])
        print(f"{checks} NUMBER, synonym and CTAS checks passed ({'Thin' if oracledb.is_thin_mode() else 'OCI'})")
    finally:
        with connect("APP", password) as conn, conn.cursor() as cursor:
            for sql in [f"drop view {view}", f"drop synonym {chain}", f"drop synonym {alias}",
                        f"drop table {public} purge", f"drop table {empty} purge", f"drop table {copied} purge",
                        f"drop table {second} purge", f"drop table {table} purge"]:
                try:
                    cursor.execute(sql)
                except oracledb.DatabaseError as error:
                    if error.args[0].code not in (942, 1434):
                        raise
        if system_password:
            with connect("SYSTEM", system_password) as conn, conn.cursor() as cursor:
                try:
                    cursor.execute(f"drop public synonym {public}")
                except oracledb.DatabaseError as error:
                    if error.args[0].code != 1432:
                        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dsn")
    parser.add_argument("--thick", action="store_true")
    args = parser.parse_args()
    if args.thick:
        oracledb.init_oracle_client()
    oracledb.defaults.fetch_decimals = True
    run(args.dsn, os.environ["OLT_STORAGE_PASSWORD"], os.environ.get("OLT_STORAGE_SYSTEM_PASSWORD"))
