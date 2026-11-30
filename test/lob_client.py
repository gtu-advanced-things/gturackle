"""Exercise Oracle LOB column semantics and locator reads."""

import argparse
import os
import uuid

import oracledb


def run(dsn, password):
    table = "OLTLOB_" + uuid.uuid4().hex[:8].upper()
    routine = table + "_BODY"
    check_count = 0
    with oracledb.connect(user="APP", password=password, dsn=dsn, stmtcachesize=0, tcp_connect_timeout=8) as conn:
        with conn.cursor() as cur:
            def check(sql, expected=0, binds=None, error=None):
                nonlocal check_count
                try:
                    cur.execute(sql) if binds is None else cur.execute(sql, binds)
                except oracledb.DatabaseError as exc:
                    assert exc.args[0].code == error, (sql, str(exc), error)
                else:
                    assert error is None, (sql, "expected error", error)
                    result = cur.fetchall() if cur.description else cur.rowcount
                    assert result == expected, (sql, result, expected)
                check_count += 1

            check(f"create table {table}(id number primary key,c clob,n nclob,b blob)")
            try:
                check(f"create table {table}_INLINE_CK(c clob primary key)", error=2329)
                check(f"create table {table}_TABLE_CK(c clob, unique(c))", error=2329)
                check(f"create index {table}_IX on {table}(c)", error=2327)
                check("select column_name,data_type,data_length from user_tab_columns "
                      f"where table_name='{table}' order by column_id",
                      [("ID", "NUMBER", 22), ("C", "CLOB", 4000), ("N", "NCLOB", 4000), ("B", "BLOB", 4000)])
                check(f"insert into {table} values(1,empty_clob(),empty_clob(),empty_blob())", 1)
                check(f"insert into {table} values(2,to_clob('é😀z'),to_nclob('é😀z'),hextoraw('103245'))", 1)
                check(f"insert into {table} values(3,null,null,'0A0B')", 1)
                check(f"insert into {table} values(4,to_clob(:1),null,:2)", 1, ["base", b"\x00\xfe\xff"])
                check(f"insert into {table} values(5,null,null,'invalid')", error=1465)
                check(f"select id,length(c),length(n),length(b),dbms_lob.getlength(c),dbms_lob.getlength(n),"
                      f"dbms_lob.getlength(b),dbms_lob.substr(c,2,1),rawtohex(dbms_lob.substr(b,2,2)) "
                      f"from {table} order by id", [
                          (1, 0, 0, 0, 0, 0, 0, None, None), (2, 4, 4, 3, 4, 4, 3, "é", "3245"),
                          (3, None, None, 2, None, None, 2, None, "0B"),
                          (4, 4, None, 3, 4, None, 3, "ba", "FEFF")
                      ])
                check("select sys.dbms_lob.substr(to_clob('abc'),2,2), dbms_lob.substr(to_clob('abc'),0,1),"
                      "dbms_lob.substr(to_clob('abc'),2,4) from dual", [("bc", None, None)])
                check(f"select dbms_lob.substr(c,2,2), dbms_lob.substr(n,3,2), "
                      f"rawtohex(dbms_lob.substr(b,10,3)) from {table} where id=2", [("😀", "😀z", "45")])
                check(f"select dbms_lob.substr(c,1,2),dbms_lob.substr(n,1,2) from {table} where id=2",
                      [(None, None)])
                check(f"select dbms_lob.substr(n,1,3) from {table} where id=2", error=22831)
                check(f"select dbms_lob.substr(c,32768,1),dbms_lob.substr(c,2,null),"
                      f"dbms_lob.substr(c,2,0),dbms_lob.substr(b,1,4) from {table} where id=2",
                      [(None, None, None, None)])
                check(f"select id from {table} where c is null", [(3,)])
                check(f"select id from {table} where dbms_lob.getlength(c)=0", [(1,)])
                check("select length(to_blob(hextoraw('1234'))) n from dual", [(2,)])
                check("select length(to_clob('')) n from dual", [(None,)])
                check(f"update {table} set c=to_clob('new'),b=empty_blob() where id=1", 1)
                check(f"select dbms_lob.getlength(c),dbms_lob.getlength(b) from {table} where id=1", [(3, 0)])
                check("rollback")
                check(f"select count(*) from {table}", [(0,)])
                check(f"insert into {table} values(1,empty_clob(),empty_clob(),empty_blob())", 1)
                check(f"insert into {table} values(2,to_clob('é😀z'),to_nclob('é😀z'),hextoraw('103245'))", 1)
                check(f"insert into {table} values(3,null,null,null)", 1)
                text = "é" * 1600
                check(f"insert into {table}(id,c) values(4,to_clob(rpad('é',1600,'é'))"
                      "||rpad('é',1600,'é')||rpad('é',1600,'é')||rpad('é',1600,'é'))", 1)
                check("commit")
                cur.execute(f"select c,n,b from {table} order by id")
                assert [column.type_code for column in cur.description] == [
                    oracledb.DB_TYPE_CLOB, oracledb.DB_TYPE_NCLOB, oracledb.DB_TYPE_BLOB
                ], cur.description
                empty, sample, missing, long = cur.fetchall()
                assert [(v.size(), v.read()) for v in empty] == [(0, ""), (0, ""), (0, b"")]
                sample_contents = [(v.size(), v.read()) for v in sample]
                assert sample_contents == [(4, "é😀z"), (4, "é😀z"), (3, b"\x10\x32\x45")], sample_contents
                assert missing == (None, None, None)
                assert long[0].size() == len(text) * 4 and long[0].read() == text * 4
                assert sample[0].read(2, 2) == "😀" and sample[2].read(2, 1) == b"2"
                assert sample[0].getchunksize() > 0 and sample[2].getchunksize() > 0
                check_count += 7
                # Keep locators from two result sets open and read them out of order.
                with conn.cursor() as other:
                    other.execute(f"select n,b,c from {table} where id=2")
                    national, binary, character = other.fetchone()
                    assert binary.read(3, 100) == b"\x45"
                    assert long[0].read(6399, 100) == "éé"
                    assert national.read(4, 2) == "z"
                    assert character.read(1, 4) == "é😀z"
                    assert sample[2].read(1, 3) == b"\x10\x32\x45"
                check_count += 5
                check(f"create function {routine}(p_id number) return clob is v clob; "
                      f"begin select c into v from {table} where id=p_id; return v; end;")
                cur.execute(f"select {routine}(id) as body from {table} where id<=3 order by id")
                assert cur.description[0].type_code == oracledb.DB_TYPE_CLOB
                empty_body, text_body, absent_body = [row[0] for row in cur.fetchall()]
                assert empty_body is not None and empty_body.size() == 0 and empty_body.read() == ""
                assert text_body.read() == "é😀z"
                assert absent_body is None
                check_count += 4
            finally:
                try:
                    cur.execute(f"drop function {routine}")
                except oracledb.DatabaseError as exc:
                    if exc.args[0].code != 4043:
                        raise
                cur.execute(f"drop table {table} purge")
    print(f"{check_count} LOB storage, SQL function and locator checks passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dsn")
    parser.add_argument("--thick", action="store_true")
    args = parser.parse_args()
    if args.thick:
        oracledb.init_oracle_client()
    run(args.dsn, os.environ["OLT_LOB_PASSWORD"])
