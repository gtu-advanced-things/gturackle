"""Run the same deterministic SQL through Oracle Lite and an optional real Oracle 21c."""
import argparse
import datetime as dt
import json
import math
import os
import secrets
from dataclasses import dataclass
from pathlib import Path

import oracledb


@dataclass(frozen=True)
class Case:
    name: str
    area: str
    sql: str
    expected: object
    binds: object = None
    fields: tuple = ()
    types: tuple = ()
    probe: bool = False


def corpus(table, child, view):
    def q(name, area, sql, rows, binds=None, fields=(), types=(), probe=False):
        return Case(name, area, sql, {"rows": rows}, binds, fields, types, probe)

    def e(name, area, sql, code, binds=None, probe=False):
        return Case(name, area, sql, {"code": code}, binds, probe=probe)

    def d(name, area, sql, count=None, binds=None):
        return Case(name, area, sql, {} if count is None else {"count": count}, binds)

    def date(y, m, day, h=0, minute=0, second=0):
        return dt.datetime(y, m, day, h, minute, second).isoformat(sep=" ")

    student_cases = json.loads(Path(__file__).with_name("student_sql_cases.json").read_text())
    return [
        q("dual row", "query", "SELECT dummy FROM sys.dual", [("X",)], fields=("DUMMY",)),
        q("quoted aliases", "syntax", 'SELECT 1 ID, 2 AS "Mixed Name" FROM dual', [(1, 2)],
          fields=("ID", "Mixed Name")),
        q("alternative quote with delimiters", "syntax", "SELECT q'[it\'s ; safe]' AS v FROM dual", [("it's ; safe",)]),
        q("arithmetic precedence", "expression", "SELECT 4+2*3, 8/2/2, -(2+3), 8/-2 FROM dual", [(10, 2, -5, -4)]),
        q("concat shares addition precedence", "expression", "SELECT 1+2||3, 1||2+3, (1||2)+3 FROM dual", [("33", 15, 15)]),
        q("concat with null and empty strings", "expression", "SELECT 'a'||NULL, ''||'b', NULL||NULL FROM dual", [("a", "b", None)]),
        q("case expression concatenation", "expression", "SELECT CASE WHEN 1=1 THEN NULL ELSE 'a' END || 'b' FROM dual", [("b",)]),
        q("numeric conversion in arithmetic", "expression", "SELECT '2.5'+1, -'2', NULL/0 FROM dual", [(3.5, -2, None)]),
        q("oracle inequality operators", "expression", "SELECT 1 FROM dual WHERE 1 ^= 2 AND 1 != 2 AND 1 <> 2", [(1,)]),
        q("blank-padded text literal comparison", "expression", "SELECT 1 FROM dual WHERE 'a' = 'a   '", [(1,)]),
        q("implicit numeric comparison", "expression", "SELECT 1 FROM dual WHERE '1.5' = 1.5", [(1,)]),
        e("divide by zero", "error", "SELECT 1/0 FROM dual", 1476),
        e("invalid implicit number", "error", "SELECT 'x'+1 FROM dual", 1722),
        e("date-shaped string is still text in arithmetic", "error", "SELECT '2024-02-29 00:00:00'+1 FROM dual", 1722),
        q("null and three-valued predicates", "expression", "SELECT 1 FROM dual WHERE 1 NOT IN (2, NULL)", []),
        q("case-sensitive LIKE", "expression", "SELECT 1 FROM dual WHERE 'a' LIKE 'A'", []),
        q("LIKE escape", "expression", "SELECT 1 FROM dual WHERE 'a_b' LIKE 'a!_b' ESCAPE '!'", [(1,)]),
        q("defaulting functions", "function", "SELECT NVL(NULL,'a'), NVL2(NULL,'a','b'), NVL2(1,'a','b') FROM dual", [("a", "b", "a")]),
        q("decode matches null", "function", "SELECT DECODE(NULL,NULL,100,200), DECODE(2,1,'a',2,'b','c') FROM dual", [(100, "b")]),
        q("first-type comparison", "function", "SELECT GREATEST(2,'10'), LEAST('2','10'), GREATEST(1,NULL) FROM dual", [(10, "10", None)]),
        q("text functions", "function", "SELECT INITCAP('oRACLE db'), LENGTHB('é'), LOWER('É'), UPPER('é') FROM dual",
          [("Oracle Db", 2, "é", "É")]),
        q("string positions", "function", "SELECT INSTR('abcaba','a',-1,2), INSTR('abc','x'), SUBSTR('abcd',0,2) FROM dual", [(4, 0, "ab")]),
        q("padding and deletion", "function", "SELECT LPAD('XY',5,'ab'), RPAD('XY',5,'ab'), REPLACE('aa','a'), REPLACE('abc',NULL,'d') FROM dual",
          [("abaXY", "XYaba", None, "abc")]),
        q("TRANSLATE uses the first mapping and removes unmapped trailing characters", "function",
          "SELECT TRANSLATE('abba', 'aab', 'XY'), TRANSLATE('😀ბ😀', '😀ბ', 'ს') FROM dual",
          [("XX", "სს")], types=("DB_TYPE_VARCHAR", "DB_TYPE_VARCHAR")),
        q("TRANSLATE returns NULL for empty arguments and fully removed output", "function",
          "SELECT TRANSLATE('abc','abc',''), TRANSLATE('aaaa','xa','x'), TRANSLATE(NULL,'a','b') FROM dual", [(None,None,None)]),
        q("ASCII returns the AL32UTF8 bytes of the first character", "function",
          "SELECT ASCII('éclair'), ASCII('😀x'), ASCII('ქართული'), ASCII(NULL) FROM dual",
          [(50089, 4036991104, 14779301, None)], types=("DB_TYPE_NUMBER",) * 4),
        q("CHR reconstructs valid AL32UTF8 characters and truncates decimals", "function",
          "SELECT CHR(65.9), CHR(65.4), CHR('66'), CHR(50089), CHR(4036991104), CHR(NULL) FROM dual",
          [("A", "A", "B", "é", "😀", None)], types=("DB_TYPE_VARCHAR",) * 6),
        q("ASCII and TRANSLATE accept numeric input text conversions", "function",
          "SELECT ASCII(123), TRANSLATE(12323,23,45), ASCII('') FROM dual", [(49,"14545",None)]),
        e("CHR rejects invalid numeric text", "function", "SELECT CHR('BAD') FROM dual", 1722),
        e("CHR rejects an extra argument", "function", "SELECT CHR(1,2) FROM dual", 909),
        q("raw conversion", "function", "SELECT RAWTOHEX(HEXTORAW('0001fA')) FROM dual", [("0001FA",)]),
        q("number functions", "function", "SELECT SIGN(-2), ROUND(-2.55,1), TRUNC(-2.59,1), MOD(-7,3) FROM dual", [(-1, -2.6, -2.5, -1)]),
        q("decimal ties round away from zero", "function", "SELECT ROUND(1.005,2),ROUND(-1.005,2),ROUND(149,-2),TRUNC(149,-2) FROM dual",
          [(1.01, -1.01, 100, 100)]),
        q("date literal", "datetime", "SELECT DATE '2024-02-29' AS v FROM dual", [(date(2024, 2, 29),)], types=("DB_TYPE_DATE",)),
        q("date-looking text stays text", "datetime", "SELECT '2024-02-29 00:00:00' AS v FROM dual", [(date(2024, 2, 29),)],
          types=("DB_TYPE_CHAR",)),
        q("date arithmetic", "datetime", "SELECT DATE '2024-02-29' + 0.5 AS v, DATE '2024-03-02' - DATE '2024-02-29' FROM dual",
          [(date(2024, 2, 29, 12), 2)]),
        q("add_months end-of-month", "datetime", "SELECT ADD_MONTHS(DATE '2024-02-29',1) AS v FROM dual", [(date(2024, 3, 31),)]),
        q("last day and date truncation", "datetime", "SELECT LAST_DAY(DATE '2024-02-05') AS a, TRUNC(DATE '2024-02-29','IW') AS b FROM dual",
          [(date(2024, 2, 29), date(2024, 2, 26))]),
        q("months_between month ends", "datetime", "SELECT MONTHS_BETWEEN(DATE '2024-03-31', DATE '2024-02-29') FROM dual", [(1,)]),
        q("date masks", "datetime", "SELECT TO_CHAR(TO_DATE('29-Feb-2024 15:30:01','DD-MON-YYYY HH24:MI:SS'),'YYYY/MM/DD HH24:MI:SS') FROM dual",
          [("2024/02/29 15:30:01",)]),
        e("invalid calendar day", "datetime", "SELECT TO_DATE('2023-02-29','YYYY-MM-DD') FROM dual", 1839),
        d("set NLS format", "session", "ALTER SESSION SET NLS_DATE_FORMAT='YYYY/MM/DD'"),
        q("session NLS dictionary reflects date mask", "dictionary",
          "SELECT value FROM nls_session_parameters WHERE parameter='NLS_DATE_FORMAT'", [("YYYY/MM/DD",)]),
        q("session date mask", "session", "SELECT TO_DATE('2024/02/29') AS a, TO_CHAR(DATE '2024-02-29') AS b FROM dual",
          [(date(2024, 2, 29), "2024/02/29")]),
        d("reset NLS format", "session", "ALTER SESSION SET NLS_DATE_FORMAT='DD-MON-RR'"),
        e("from required in Oracle 21c", "syntax", "SELECT 1", 923),
        e("empty projection", "syntax", "SELECT FROM dual", 936),
        e("nested from required", "syntax", "SELECT (SELECT 1) FROM dual", 923),
        e("AS table alias rejected", "syntax", "SELECT d.dummy FROM dual AS d", 933),
        e("trailing delimiter over wire", "syntax", "SELECT 1 FROM dual;", 933),
        e("invalid identifier", "error", "SELECT missing FROM dual", 904),
        e("unknown table", "error", f"SELECT * FROM {table}_MISSING", 942),
        e("unclosed string caught by Thin client", "error", "SELECT 'hello FROM dual", "DPY-2041"),
        q("minus", "query", "SELECT 1 AS a FROM dual UNION SELECT 2 FROM dual MINUS SELECT 1 FROM dual", [(2,)]),
        q("except alias", "query", "SELECT 2 AS a FROM dual EXCEPT SELECT 1 FROM dual", [(2,)]),
        q("unique SELECT modifier", "query", f"SELECT UNIQUE score FROM {table} ORDER BY score", [(1,), (2,), (None,)]),
        e("set unequal columns", "query", "SELECT 1 FROM dual UNION SELECT 1,2 FROM dual", 1789),
        q("select defaults", "metadata", f"SELECT id, label, amount, created FROM {table} WHERE id=1", [(1, "one", 10.13, date(2024, 2, 29))],
          fields=("ID", "LABEL", "AMOUNT", "CREATED"), types=("DB_TYPE_NUMBER", "DB_TYPE_VARCHAR", "DB_TYPE_NUMBER", "DB_TYPE_DATE")),
        q("nulls last ascending", "query", f"SELECT id FROM {table} ORDER BY score, id", [(3,), (1,), (2,), (4,)]),
        q("nulls first descending", "query", f"SELECT id FROM {table} ORDER BY score DESC, id", [(2,), (4,), (1,), (3,)]),
        q("explicit nulls override", "query", f"SELECT id FROM {table} ORDER BY score DESC NULLS LAST, id", [(1,), (3,), (2,), (4,)]),
        q("top-N with binds", "row limiting", f"SELECT id FROM {table} ORDER BY id OFFSET :1 ROWS FETCH NEXT :2 ROWS ONLY",
          [(2,), (3,)], [1, 2]),
        q("fractional and negative limits", "row limiting", f"SELECT id FROM {table} ORDER BY id OFFSET -2 ROWS FETCH NEXT 2.9 ROWS ONLY", [(1,), (2,)]),
        q("null offset", "row limiting", f"SELECT id FROM {table} ORDER BY id OFFSET CAST(NULL AS NUMBER) ROWS", []),
        q("null fetch", "row limiting", f"SELECT id FROM {table} ORDER BY id FETCH NEXT CAST(NULL AS NUMBER) ROWS ONLY", []),
        q("inline row limiting", "row limiting", f"SELECT id FROM (SELECT id FROM {table} ORDER BY id DESC FETCH FIRST 2 ROWS ONLY) a ORDER BY id",
          [(3,), (4,)]),
        q("left join", "query", f"SELECT a.id,b.id FROM {table} a LEFT JOIN {child} b ON a.id=b.parent_id ORDER BY a.id,b.id",
          [(1, 10), (1, 11), (2, None), (3, 12), (4, None)]),
        *[e(name, "student SQL mistakes", sql.format(table=table, child=child), code)
          for name, sql, code in student_cases],
        q("legacy outer join preserves unmatched rows", "legacy outer join",
          f"SELECT a.id,b.id AS bid FROM {table} a,{child} b WHERE a.id=b.parent_id(+) ORDER BY a.id,bid",
          [(1, 10), (1, 11), (2, None), (3, 12), (4, None)], fields=("ID", "BID")),
        q("legacy outer join resolves unqualified columns", "legacy outer join",
          f"SELECT a.id,parent_id FROM {table} a,{child} b WHERE a.id=parent_id(+) ORDER BY a.id,b.id",
          [(1, 1), (1, 1), (2, None), (3, 3), (4, None)]),
        q("legacy outer join keeps source order for wildcard projection", "legacy outer join",
          f"SELECT * FROM {child} b,{table} a WHERE a.id=b.parent_id(+) AND a.id=2",
          [(None, None, 2, None, None, None, None)],
          fields=("ID", "PARENT_ID", "ID", "LABEL", "AMOUNT", "CREATED", "SCORE")),
        q("legacy marked column filters inside the join", "legacy outer join",
          f"SELECT a.id,b.id FROM {table} a,{child} b WHERE (a.id=b.parent_id(+) AND b.id(+)=10) ORDER BY 1",
          [(1, 10), (2, None), (3, None), (4, None)]),
        q("legacy unmarked column filters the null-extended rows", "legacy outer join",
          f"SELECT a.id,b.id FROM {table} a,{child} b WHERE a.id=b.parent_id(+) AND b.id=10",
          [(1, 10)]),
        q("legacy join keeps bind order across join and filter", "legacy outer join",
          f"SELECT :1 AS n,a.id,b.id FROM {table} a,{child} b "
          "WHERE a.id BETWEEN :2 AND :3 AND a.id=b.parent_id(+) AND b.id(+) IN (:4,:5) ORDER BY 2,3",
          [(81, 1, 11), (81, 2, None), (81, 3, 12)], [81, 1, 3, 11, 12]),
        q("fully marked disjunction stays in the legacy join", "legacy outer join",
          f"SELECT a.id,b.id FROM {table} a,{child} b WHERE a.id=b.parent_id(+) AND (b.id(+)=10 OR b.id(+)=12) ORDER BY 1",
          [(1, 10), (2, None), (3, 12), (4, None)]),
        q("legacy join in a nested query block", "legacy outer join",
          f"SELECT id,bid FROM (SELECT a.id,b.id AS bid FROM {table} a,{child} b WHERE a.id=b.parent_id(+)) ORDER BY 1,2",
          [(1, 10), (1, 11), (2, None), (3, 12), (4, None)]),
        q("one legacy outer-joined relation can depend on two preceding sources", "legacy outer join",
          f"SELECT a.id,k.n,b.id FROM {table} a,(SELECT 10 AS n FROM dual) k,{child} b "
          "WHERE a.id=b.parent_id(+) AND k.n=b.id(+) ORDER BY 1",
          [(1, 10, 10), (2, 10, None), (3, 10, None), (4, 10, None)]),
        e("legacy outer join rejects mixed ANSI join syntax", "legacy outer join",
          f"SELECT a.id FROM {table} a JOIN {child} b ON a.id=b.parent_id WHERE b.id(+)=10", 25156),
        e("legacy outer join rejects a doubly marked predicate", "legacy outer join",
          f"SELECT a.id FROM {table} a,{child} b WHERE a.id(+)=b.parent_id(+)", 1468),
        e("legacy outer joins cannot null-extend one another", "legacy outer join",
          f"SELECT a.id FROM {table} a,{child} b WHERE a.id=b.parent_id(+) AND b.id=a.id(+)", 1416),
        e("legacy outer join rejects a partially marked disjunction", "legacy outer join",
          f"SELECT a.id FROM {table} a,{child} b WHERE a.id=b.parent_id(+) OR b.id=10", 1719),
        e("legacy outer join rejects a scalar subquery as its comparison operand", "legacy outer join",
          f"SELECT a.id FROM {table} a,{child} b WHERE a.id=b.parent_id(+) AND b.id(+)=(SELECT 10 FROM dual)", 1799),
        e("legacy outer join operator in projection", "legacy outer join",
          f"SELECT b.id(+) FROM {table} a,{child} b WHERE a.id=b.parent_id(+)", 30563),
        q("GROUP BY and HAVING", "query", f"SELECT parent_id,COUNT(*) FROM {child} GROUP BY parent_id HAVING COUNT(*) > 1", [(1, 2)]),
        q("analytic row number", "query", f"SELECT id,ROW_NUMBER() OVER (ORDER BY id DESC) AS rn FROM {table} ORDER BY id",
          [(1, 4), (2, 3), (3, 2), (4, 1)]),
        q("dictionary columns", "dictionary", f"SELECT column_name,data_type,nullable FROM user_tab_columns WHERE table_name='{table}' ORDER BY column_id",
          [("ID", "NUMBER", "N"), ("LABEL", "VARCHAR2", "Y"), ("AMOUNT", "NUMBER", "Y"), ("CREATED", "DATE", "Y"), ("SCORE", "NUMBER", "Y")]),
        d("create view", "ddl", f"CREATE VIEW {view} AS SELECT id,label FROM {table}"),
        q("view from table", "ddl", f"SELECT label FROM {view} WHERE id=2", [(None,)]),
        q("view dictionary", "dictionary", f"SELECT view_name,read_only FROM user_views WHERE view_name='{view}'", [(view, "N")]),
        d("replace view with a column alias list", "ddl", f"CREATE OR REPLACE VIEW {view}(sample_value) AS SELECT dummy FROM dual"),
        q("persistent view over dual", "ddl", f"SELECT sample_value FROM {view}", [("X",)], fields=("SAMPLE_VALUE",)),
        e("invalid replacement query", "ddl", f"CREATE OR REPLACE VIEW {view} AS SELECT missing FROM dual", 904),
        q("failed replacement preserves valid view", "ddl", f"SELECT sample_value FROM {view}", [("X",)]),
        d("create explicit index", "ddl", f"CREATE INDEX {table}_I ON {table}(score,id)"),
        q("index dictionary", "dictionary", f"SELECT table_name,uniqueness,status FROM user_indexes WHERE index_name='{table}_I'",
          [(table, "NONUNIQUE", "VALID")]),
        q("index column dictionary", "dictionary",
          f"SELECT column_name,column_position,descend FROM user_ind_columns WHERE index_name='{table}_I' ORDER BY column_position",
          [("SCORE", 1, "ASC"), ("ID", 2, "ASC")]),
        e("duplicate key", "constraint", f"INSERT INTO {table}(id) VALUES (1)", 1),
        e("primary-key null", "constraint", f"INSERT INTO {table}(id) VALUES (NULL)", 1400),
        e("column length", "constraint", f"INSERT INTO {table}(id,label) VALUES (8,'abcdefghijklmnopqrstuvwxyz0123456789')", 12899),
        e("number precision overflow", "constraint", f"INSERT INTO {table}(id,amount) VALUES (8,99999)", 1438),
        e("foreign key requires parent", "constraint", f"INSERT INTO {child}(id,parent_id) VALUES (21,999)", 2291),
        e("foreign key stops parent delete", "constraint", f"DELETE FROM {table} WHERE id=1", 2292),
        e("foreign key prevents truncate", "constraint", f"TRUNCATE TABLE {table}", 2266),
        e("foreign key prevents drop", "constraint", f"DROP TABLE {table}", 2449),
        e("foreign key target must exist on create", "constraint", f"CREATE TABLE {child}_BAD (id NUMBER REFERENCES {table}_MISSING(id))", 942),
        e("foreign key target must be a key on create", "constraint", f"CREATE TABLE {child}_BAD (id NUMBER REFERENCES {table}(score))", 2270),
        e("insert wrong arity", "error", f"INSERT INTO {table}(id,label) VALUES (8)", 947),
        e("insert too many values", "error", f"INSERT INTO {table}(id) VALUES (8,9)", 913),
        d("reset session transaction", "transaction", "ROLLBACK"),
        d("insert drives transaction", "transaction", f"INSERT INTO {table}(id,label) VALUES (:1,:2)", 1, [8, "inserted"]),
        d("create savepoint", "transaction", "SAVEPOINT save_one"),
        d("update after savepoint", "transaction", f"UPDATE {table} SET label='changed' WHERE id=8", 1),
        d("rollback to savepoint", "transaction", "ROLLBACK TO save_one"),
        q("savepoint visible state", "transaction", f"SELECT label FROM {table} WHERE id=8", [("inserted",)]),
        e("duplicate DDL commits prior DML", "transaction", f"CREATE TABLE {table}(id NUMBER)", 955),
        d("rollback after failed DDL", "transaction", "ROLLBACK"),
        q("implicit DDL commit visible", "transaction", f"SELECT label FROM {table} WHERE id=8", [("inserted",)]),
        d("anonymous PL/SQL null statement", "pl/sql", "BEGIN NULL; END;"),
        d("anonymous PL/SQL update", "pl/sql", f"BEGIN UPDATE {table} SET label='in block' WHERE id=8; END;"),
        q("block visible state", "pl/sql", f"SELECT label FROM {table} WHERE id=8", [("in block",)]),
        d("rollback block DML", "pl/sql", "ROLLBACK"),
        q("block rollback state", "pl/sql", f"SELECT label FROM {table} WHERE id=8", [("inserted",)]),
        d("typed defaults and character lengths", "types",
          f'CREATE TABLE "{table}_Types" (id NUMBER PRIMARY KEY, "Mixed" CHAR(4 CHAR) DEFAULT \'é\', txt VARCHAR2(2 CHAR), day DATE DEFAULT DATE \'2024-02-29\', qty NUMBER DEFAULT -3, quantity NUMBER(38))'),
        d("DEFAULT in an INSERT VALUES list", "ddl",
          f'INSERT INTO "{table}_Types" (id,txt,qty) VALUES (1,\'éé\',DEFAULT)', 1),
        q("typed defaults and padded CHAR", "types", f'SELECT "Mixed",txt,day,qty FROM "{table}_Types"',
          [("é   ", "éé", date(2024, 2, 29), -3)], types=("DB_TYPE_CHAR", "DB_TYPE_VARCHAR", "DB_TYPE_DATE", "DB_TYPE_NUMBER")),
        e("quoted table case matters", "syntax", f"SELECT * FROM {table}_TYPES", 942),
        e("quoted column case matters", "syntax", f'SELECT "mixed" FROM "{table}_Types"', 904),
        e("character semantics rejects too many characters", "types",
          f'INSERT INTO "{table}_Types" (id,txt) VALUES (2,\'ééé\')', 12899),
        d("multiple ALTER TABLE ADD columns", "ddl", f'ALTER TABLE "{table}_Types" ADD (col_a NUMBER DEFAULT 7, col_b VARCHAR2(8))'),
        d("rename column", "ddl", f'ALTER TABLE "{table}_Types" RENAME COLUMN col_a TO col_c'),
        d("rename table", "ddl", f'ALTER TABLE "{table}_Types" RENAME TO {table}_RENAMED'),
        d("UPDATE SET DEFAULT", "ddl", f"UPDATE {table}_RENAMED SET qty=DEFAULT WHERE id=1", 1),
        q("renamed table and column", "ddl", f"SELECT col_c,col_b,qty FROM {table}_RENAMED", [(7, None, -3)]),
        d("create an uppercase table beside a case-sensitive table", "case-sensitive objects",
          f"CREATE TABLE {table}_CASE (id NUMBER)"),
        d("create a table differing only by case", "case-sensitive objects",
          f'CREATE TABLE "{table}_case" (id NUMBER)'),
        d("insert into uppercase table", "case-sensitive objects", f"INSERT INTO {table}_case VALUES (7)", 1),
        d("insert into case-sensitive table", "case-sensitive objects", f'INSERT INTO "{table}_case" VALUES (9)', 1),
        q("select both case-distinct tables and preserve aliases", "case-sensitive objects",
          f'SELECT a.id AS upper_id,b.id AS lower_id FROM {table}_case a,"{table}_case" b',
          [(7, 9)], fields=("UPPER_ID", "LOWER_ID")),
        e("reject a quoted spelling that matches neither object", "case-sensitive objects",
          f'SELECT * FROM "{table}_Case"', 942),
        d("create uppercase view on one case variant", "case-sensitive objects",
          f"CREATE VIEW {table}_CASEVIEW AS SELECT id FROM {table}_CASE"),
        d("create case-distinct view on the other table", "case-sensitive objects",
          f'CREATE VIEW "{table}_caseview" AS SELECT id FROM "{table}_case"'),
        d("create uppercase index", "case-sensitive objects", f"CREATE INDEX {table}_CASEIDX ON {table}_CASE(id)"),
        d("create case-distinct index", "case-sensitive objects", f'CREATE INDEX "{table}_caseidx" ON "{table}_case"(id)'),
        q("dictionary lists distinct case for table, view, and index names", "case-sensitive objects",
          f"SELECT object_name,object_type FROM user_objects WHERE object_name IN ('{table}_CASE','{table}_case',"
          f"'{table}_CASEVIEW','{table}_caseview','{table}_CASEIDX','{table}_caseidx') ORDER BY 1",
          [(f"{table}_CASE", "TABLE"), (f"{table}_CASEIDX", "INDEX"), (f"{table}_CASEVIEW", "VIEW"),
           (f"{table}_case", "TABLE"), (f"{table}_caseidx", "INDEX"), (f"{table}_caseview", "VIEW")]),
        q("each case-distinct view reads its own table", "case-sensitive objects",
          f'SELECT a.id,b.id FROM {table}_CASEVIEW a,"{table}_caseview" b', [(7, 9)]),
        d("drop one of the case-distinct indexes", "case-sensitive objects", f'DROP INDEX "{table}_caseidx"'),
        q("the other index survives the drop", "case-sensitive objects",
          f"SELECT index_name FROM user_indexes WHERE index_name IN ('{table}_CASEIDX','{table}_caseidx')",
          [(f"{table}_CASEIDX",)]),
        d("drop one of the case-distinct views", "case-sensitive objects", f'DROP VIEW "{table}_caseview"'),
        d("drop one of the case-distinct tables", "case-sensitive objects", f'DROP TABLE "{table}_case" PURGE'),
        q("the other table and view survive", "case-sensitive objects",
          f"SELECT id FROM {table}_CASEVIEW", [(7,)]),
        q("uncommented table has a dictionary row", "schema maintenance",
          f"SELECT table_type,comments FROM user_tab_comments WHERE table_name='{table}_CASE'",
          [("TABLE", None)], fields=("TABLE_TYPE", "COMMENTS")),
        d("document a table", "schema maintenance", f"COMMENT ON TABLE {table}_CASE IS q'[Registrar's note]'"),
        d("document a column", "schema maintenance", f"COMMENT ON COLUMN {table}_CASE.id IS 'Registry identifier'"),
        q("show a column comment in USER_COL_COMMENTS", "schema maintenance",
          f"SELECT column_name,comments FROM user_col_comments WHERE table_name='{table}_CASE'",
          [("ID", "Registry identifier")], fields=("COLUMN_NAME", "COMMENTS")),
        q("show a table comment in ALL_TAB_COMMENTS", "schema maintenance",
          f"SELECT comments FROM all_tab_comments WHERE table_name='{table}_CASE' AND owner=USER", [("Registrar's note",)]),
        d("document a view with COMMENT ON TABLE", "schema maintenance",
          f"COMMENT ON TABLE {table}_CASEVIEW IS 'Read-only registry list'"),
        q("show view documentation in USER_TAB_COMMENTS", "schema maintenance",
          f"SELECT table_type,comments FROM user_tab_comments WHERE table_name='{table}_CASEVIEW'", [("VIEW", "Read-only registry list")]),
        d("replacing a view clears its old comment", "schema maintenance",
          f"CREATE OR REPLACE VIEW {table}_CASEVIEW AS SELECT id FROM {table}_CASE"),
        q("view still has a dictionary row after replacement", "schema maintenance",
          f"SELECT comments FROM user_tab_comments WHERE table_name='{table}_CASEVIEW'", [(None,)]),
        d("empty comment removes table documentation", "schema maintenance", f"COMMENT ON TABLE {table}_CASE IS ''"),
        q("empty comment is NULL in the dictionary", "schema maintenance",
          f"SELECT comments FROM user_tab_comments WHERE table_name='{table}_CASE'", [(None,)]),
        e("COMMENT requires a string literal", "schema maintenance", f"COMMENT ON TABLE {table}_CASE IS NULL", 1780),
        e("COMMENT rejects a misspelled column", "schema maintenance", f"COMMENT ON COLUMN {table}_CASE.BAD IS 'x'", 904),
        d("create existing data for constraint maintenance", "schema maintenance", f"CREATE TABLE {table}_ALTER (pid NUMBER, n NUMBER)"),
        d("insert row before adding constraints", "schema maintenance", f"INSERT INTO {table}_ALTER VALUES (999,3)", 1),
        e("adding CHECK validates existing rows", "schema maintenance",
          f"ALTER TABLE {table}_ALTER ADD CONSTRAINT {table}_NEW_CHECK CHECK(n<0)", 2293),
        e("adding a foreign key validates existing rows", "schema maintenance",
          f"ALTER TABLE {table}_ALTER ADD CONSTRAINT {table}_NEW_FK FOREIGN KEY(pid) REFERENCES {table}(id)", 2298),
        d("add a named CHECK", "schema maintenance",
          f"ALTER TABLE {table}_ALTER ADD CONSTRAINT {table}_NEW_CHECK CHECK(n>=0)"),
        e("new CHECK rejects invalid INSERT", "schema maintenance", f"INSERT INTO {table}_ALTER VALUES (NULL,-1)", 2290),
        d("rename a named CHECK", "schema maintenance",
          f"ALTER TABLE {table}_ALTER RENAME CONSTRAINT {table}_NEW_CHECK TO {table}_REN_CHECK"),
        q("renamed CHECK appears in dictionary", "schema maintenance",
          f"SELECT constraint_name,constraint_type FROM user_constraints WHERE table_name='{table}_ALTER'",
          [(f"{table}_REN_CHECK", "C")]),
        e("renaming an absent constraint reports ORA-23292", "schema maintenance",
          f"ALTER TABLE {table}_ALTER RENAME CONSTRAINT {table}_NEW_CHECK TO {table}_OTHER", 23292),
        e("dropping an absent constraint reports ORA-02443", "schema maintenance",
          f"ALTER TABLE {table}_ALTER DROP CONSTRAINT {table}_NEW_CHECK", 2443),
        d("drop the renamed CHECK", "schema maintenance", f"ALTER TABLE {table}_ALTER DROP CONSTRAINT {table}_REN_CHECK"),
        d("the dropped CHECK stops blocking updates", "schema maintenance", f"UPDATE {table}_ALTER SET n=-3,pid=1", 1),
        d("add a named foreign key to existing data", "schema maintenance",
          f"ALTER TABLE {table}_ALTER ADD CONSTRAINT {table}_NEW_FK FOREIGN KEY(pid) REFERENCES {table}(id)"),
        e("new foreign key rejects invalid INSERT", "schema maintenance",
          f"INSERT INTO {table}_ALTER VALUES (999,2)", 2291),
        d("drop a named foreign key", "schema maintenance", f"ALTER TABLE {table}_ALTER DROP CONSTRAINT {table}_NEW_FK"),
        d("the dropped foreign key stops blocking new rows", "schema maintenance", f"INSERT INTO {table}_ALTER VALUES (999,2)", 1),
        d("create a parent for cascade tests", "schema maintenance", f"CREATE TABLE {table}_CAS_P (id NUMBER PRIMARY KEY)"),
        d("seed a parent row before dropping its table", "schema maintenance", f"INSERT INTO {table}_CAS_P VALUES (7)", 1),
        d("create a child with cascading delete for drop tests", "schema maintenance",
          f"CREATE TABLE {table}_CAS (id NUMBER REFERENCES {table}_CAS_P(id) ON DELETE CASCADE)"),
        d("seed a child row before dropping its parent", "schema maintenance", f"INSERT INTO {table}_CAS VALUES (7)", 1),
        d("drop parent and remove dependent foreign keys", "schema maintenance", f"DROP TABLE {table}_CAS_P CASCADE CONSTRAINTS PURGE"),
        q("dropping a parent with CASCADE CONSTRAINTS preserves the child rows", "schema maintenance",
          f"SELECT id FROM {table}_CAS", [(7,)]),
        q("cascade removes the child key from the dictionary", "schema maintenance",
          f"SELECT COUNT(*) FROM user_constraints WHERE table_name='{table}_CAS' AND constraint_type='R'", [(0,)]),
        q("numbered rows", "row limiting", f"SELECT ROWNUM AS rn,id FROM (SELECT id FROM {table} ORDER BY id) WHERE ROWNUM <= 2",
          [(1, 1), (2, 2)]),
        q("rownum greater than one is false", "row limiting", f"SELECT id FROM {table} WHERE ROWNUM > 1", []),
        q("rownum before outer sort", "row limiting",
          f"SELECT id FROM (SELECT id FROM {table} ORDER BY id) WHERE ROWNUM <= :1 ORDER BY id DESC", [(2,), (1,)], [2]),
        q("hierarchy row generator", "query", "SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 3", [(1,), (2,), (3,)]),
        q("hierarchy keeps the root", "query", "SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 0", [(1,)]),
        q("hierarchy bound and order", "query",
          "SELECT LEVEL AS n, dummy FROM sys.dual CONNECT BY LEVEL < :1 ORDER BY n DESC", [(3, "X"), (2, "X"), (1, "X")], [4]),
        q("set operator multiplicities", "query",
          "SELECT 1 FROM dual UNION ALL SELECT 1 FROM dual MINUS ALL SELECT 1 FROM dual", [(1,)]),
        q("minus preserves duplicate nulls", "query",
          "SELECT 3 AS x FROM dual UNION ALL SELECT 3 FROM dual UNION ALL SELECT NULL FROM dual UNION ALL SELECT NULL FROM dual MINUS ALL SELECT NULL FROM dual ORDER BY 1",
          [(3,), (3,), (None,)]),
        q("intersect all tuple multiplicity", "query",
          "SELECT 'a' AS x, 1 AS y FROM dual UNION ALL SELECT 'a',1 FROM dual INTERSECT ALL SELECT 'a',1 FROM dual", [("a", 1)]),
        e("no bare aggregate columns", "query", f"SELECT label,COUNT(*) FROM {table}", 937),
        e("grouping columns required", "query", f"SELECT id,label,COUNT(*) FROM {table} GROUP BY id", 979),
        e("set operator types restricted", "query", "SELECT 1 FROM dual UNION SELECT '2' FROM dual", 1790),
        q("number format model", "function", "SELECT TO_CHAR(12.5,'FM9990.00'),TO_CHAR(-3,'999') FROM dual", [("12.50", "  -3")]),
        q("function regexp_like condition", "function", "SELECT 1 FROM dual WHERE REGEXP_LIKE('abc123','[[:digit:]]+$')", [(1,)]),
        q("full precision 38-digit number", "numeric", "SELECT 12345678901234567890123456789012345678 FROM dual",
          [(12345678901234567890123456789012345678,)]),
        q("exact large signed literal", "numeric",
          "SELECT -12345678901234567890123456789012345678 AS n FROM dual",
          [(-12345678901234567890123456789012345678,)], types=("DB_TYPE_NUMBER",)),
        d("write high precision NUMBER column", "numeric",
          f"INSERT INTO {table}_RENAMED(id,quantity) VALUES (2,12345678901234567890123456789012345678)", 1),
        q("stored NUMBER(38) retains every digit", "numeric",
          f"SELECT quantity FROM {table}_RENAMED WHERE id=2",
          [(12345678901234567890123456789012345678,)]),
        q("FETCH PERCENT", "row limiting", f"SELECT id FROM {table} ORDER BY id FETCH FIRST 25 PERCENT ROWS ONLY", [(1,), (2,)]),
        q("zero percentage", "row limiting", f"SELECT id FROM {table} ORDER BY id FETCH FIRST 0 PERCENT ROWS ONLY", []),
        e("tilde-equals is not an Oracle operator", "syntax", "SELECT 1 FROM dual WHERE 1 ~= 2", 911),
        e("semicolon before FROM leaves the query incomplete", "syntax", "SELECT 1; FROM dual", 923),
        e("semicolon after COMMIT is rejected", "syntax", "COMMIT;", 2185),
        e("semicolon after CREATE TABLE is rejected", "syntax", f"CREATE TABLE {table}_BAD (id NUMBER);", 922),
        q("numeric literal underflows to zero", "numeric", "SELECT 1e-131, 0e900 FROM dual", [(0, 0)]),
        e("numeric literal overflows before execution", "numeric", "SELECT 1e126 FROM dual", 1426),
        e("date literal rejects a non-leap-year February 29", "datetime", "SELECT DATE '2023-02-29' FROM dual", 1847),
        e("date literal rejects month 13", "datetime", "SELECT DATE '2024-13-01' FROM dual", 1843),
        e("date literal rejects year zero", "datetime", "SELECT DATE '0000-02-01' FROM dual", 1841),
        q("date literal accepts single-digit month and day", "datetime", "SELECT DATE '2024-2-1' FROM dual", [(date(2024, 2, 1),)]),
        q("a column named NEXTVAL resolves as a column", "query", "SELECT v.nextval FROM (SELECT 5 AS nextval FROM dual) v", [(5,)]),
        e("mixed compound ORDER BY checks its last left projection", "query",
          "SELECT 3 AS x FROM dual UNION ALL SELECT 3 FROM dual MINUS ALL SELECT 2 FROM dual ORDER BY x", 904),
        q("mixed compound ORDER BY accepts a repeated alias", "query",
          "SELECT 3 AS x FROM dual UNION ALL SELECT 3 AS x FROM dual MINUS ALL SELECT 2 FROM dual ORDER BY x", [(3,), (3,)]),
        e("compound ORDER BY rejects invalid ordinal", "query",
          "SELECT 3 AS x FROM dual MINUS ALL SELECT 2 FROM dual ORDER BY 3", 1785),
        q("q quote with repeated delimiter and bind-like text", "syntax",
          "SELECT q'!a! :ignored;!' AS v FROM dual", [("a! :ignored;",)]),
        q("single and multiline comments between tokens", "syntax",
          "SELECT/* hint */ 5 -- skip :ignored\n AS n FROM dual", [(5,)], fields=("N",)),
        q("quoted identifier retains spaces", "syntax", 'SELECT "a b" FROM (SELECT 7 AS "a b" FROM dual)', [(7,)], fields=("a b",)),
        q("case short-circuit skips exception", "expression",
          "SELECT CASE WHEN 1=1 THEN 8 ELSE 1/0 END FROM dual", [(8,)]),
        q("coalesce short-circuit skips exception", "expression", "SELECT COALESCE(NULL,5,1/0) FROM dual", [(5,)]),
        q("distinct IN and BETWEEN with null", "expression",
          "SELECT 1 FROM dual WHERE 2 BETWEEN 1 AND 2 AND 2 IN (NULL,2,3) AND 2 NOT IN (3,4)", [(1,)]),
        q("division yields fractional number", "numeric", "SELECT 5/2 AS n FROM dual", [(2.5,)], types=("DB_TYPE_NUMBER",)),
        q("small nonzero exponent literal", "numeric", "SELECT 1e-100 AS n FROM dual", [(1e-100,)], types=("DB_TYPE_NUMBER",)),
        q("tiny literal within Oracle exponent range", "numeric", "SELECT 1e-130 AS n FROM dual", [(1e-130,)]),
        q("ROUND and TRUNC across zero", "function",
          "SELECT ROUND(0.005,2), TRUNC(-0.009,2), MOD(-9,-4), MOD(3,0) FROM dual", [(0.01, 0, -1, 3)]),
        q("negative SUBSTR counts from end", "function", "SELECT SUBSTR('abcde',-2), SUBSTR('abc',-9,1), SUBSTR('abc',1,0) FROM dual",
          [("de", None, None)]),
        q("INSTR counts overlapping matches", "function", "SELECT INSTR('aaaa','aa',1,3), INSTR('aaaa','aa',-1,2) FROM dual", [(3, 2)]),
        q("INSTR returns zero for zero start position", "function", "SELECT INSTR('abc','a',0) FROM dual", [(0,)]),
        e("INSTR rejects zero occurrence", "function", "SELECT INSTR('abc','a',1,0) FROM dual", 1428),
        q("DECODE preserves bind order across skipped arms", "function",
          "SELECT DECODE(:1,1,10,:2,:3,:4) FROM dual", [(20,)], [2, 2, 20, 99]),
        q("DECODE skips an unchosen result", "function", "SELECT DECODE(2,1,12,2,20,1/0) FROM dual", [(20,)]),
        q("NVL converts numeric-looking text after a typed null", "function",
          "SELECT NVL(CAST(NULL AS NUMBER),'12') AS n FROM dual", [(12,)], types=("DB_TYPE_NUMBER",)),
        q("nonpadded DECODE comparison", "function", "SELECT DECODE('a ','a','same','different') FROM dual", [("different",)]),
        q("NVL character-first conversion", "function", "SELECT NVL(CAST(NULL AS VARCHAR2(8)),123) AS n FROM dual",
          [("123",)], types=("DB_TYPE_VARCHAR",)),
        q("DECODE short-circuits later searches", "function", "SELECT DECODE(1,1,5,1/0,9,0) FROM dual", [(5,)]),
        q("hex lower-case and odd nibble", "function", "SELECT RAWTOHEX(HEXTORAW('aBc')) FROM dual", [("0ABC",)]),
        e("invalid hex digit", "function", "SELECT HEXTORAW('z1') FROM dual", 1465),
        q("regexp flags use last case option", "function",
          "SELECT 1 FROM dual WHERE REGEXP_LIKE('Ab','^a','ci') AND NOT REGEXP_LIKE('Ab','^a','ic')", [(1,)]),
        q("leap day rolls over across a year", "datetime",
          "SELECT ADD_MONTHS(DATE '2024-02-29',12), ADD_MONTHS(DATE '2024-03-31',-1) FROM dual", [(date(2025, 2, 28), date(2024, 2, 29))]),
        q("negative fractional day preserves seconds", "datetime",
          "SELECT DATE '2024-03-01' - 1/86400 FROM dual", [(date(2024, 2, 29, 23, 59, 59),)]),
        q("Oracle accepts alternate punctuation without FX", "datetime",
          "SELECT TO_DATE('2024/02/29','YYYY-MM-DD') FROM dual", [(date(2024, 2, 29),)]),
        q("omitted date separators with full-width digits", "datetime",
          "SELECT TO_DATE('20240229','YYYY-MM-DD') FROM dual", [(date(2024, 2, 29),)]),
        q("FX accepts an exact date", "datetime",
          "SELECT TO_DATE('2024-02-29','FXYYYY-MM-DD') FROM dual", [(date(2024, 2, 29),)]),
        e("FX rejects alternate date punctuation", "datetime",
          "SELECT TO_DATE('2024/02/29','FXYYYY-MM-DD') FROM dual", 1861),
        e("FX rejects omitted date punctuation", "datetime",
          "SELECT TO_DATE('20240229','FXYYYY-MM-DD') FROM dual", 1861),
        e("FX requires the full width of numeric date fields", "datetime",
          "SELECT TO_DATE('2024-2-09','FXYYYY-MM-DD') FROM dual", 1862),
        q("non-FX can omit trailing time fields", "datetime",
          "SELECT TO_DATE('2024-02-29','YYYY-MM-DD HH24:MI:SS') FROM dual", [(date(2024, 2, 29),)]),
        q("CHARACTER_SEMANTICS dictionary", "dictionary",
          f"""SELECT char_length,char_used FROM user_tab_columns
              WHERE table_name='{table}_RENAMED' AND column_name='TXT'""", [(2, "C")]),
        q("session dictionary includes the current user", "dictionary", "SELECT COUNT(*) FROM sys.all_users WHERE username=USER",
          [(1,)]),
        q("CTE joins with an aggregate", "query",
          f"WITH p AS (SELECT parent_id, COUNT(*) AS n FROM {child} GROUP BY parent_id) SELECT id,p.n FROM {table} LEFT JOIN p ON p.parent_id=id WHERE id<=3 ORDER BY id",
          [(1, 2), (2, None), (3, 1)]),
        q("left join returns unmatched rows with a filtered ON", "query",
          f"SELECT a.id,b.id FROM {table} a LEFT JOIN {child} b ON a.id=b.parent_id AND b.id=11 WHERE a.id<=3 ORDER BY a.id",
          [(1, 11), (2, None), (3, None)]),
        q("correlated scalar COUNT handles no matches", "query",
          f"SELECT a.id,(SELECT COUNT(*) FROM {child} b WHERE b.parent_id=a.id) AS n FROM {table} a WHERE a.id<=4 ORDER BY a.id",
          [(1, 2), (2, 0), (3, 1), (4, 0)]),
        q("scalar subquery with no rows yields null", "query",
          f"SELECT 1 FROM dual WHERE (SELECT id FROM {child} WHERE id=777) IS NULL", [(1,)]),
        e("scalar subquery rejects multiple rows", "query", f"SELECT (SELECT id FROM {child}) FROM dual", 1427),
        q("IN and EXISTS consume multi-row subqueries", "query",
          f"SELECT id FROM {table} WHERE id IN (SELECT parent_id FROM {child}) AND EXISTS (SELECT id FROM {child}) ORDER BY id",
          [(1,), (3,)]),
        q("inline views after comma are row sources", "query",
          "SELECT a.n,b.m FROM (SELECT 1 AS n FROM dual) a, (SELECT 2 AS m FROM dual UNION ALL SELECT 3 FROM dual) b ORDER BY b.m",
          [(1, 2), (1, 3)]),
        e("later scalar projection still detects multiple rows", "query",
          f"SELECT 0,(SELECT id FROM {child}) FROM dual", 1427),
        q("DISTINCT includes a single NULL", "query", f"SELECT DISTINCT score FROM {table} ORDER BY score", [(1,), (2,), (None,)]),
        q("aggregate over an empty filtered table", "query",
          f"SELECT COUNT(*), SUM(amount), AVG(amount), MIN(amount), MAX(amount) FROM {table} WHERE id<0",
          [(0, None, None, None, None)]),
        q("offset with one implicit fetch row", "row limiting", f"SELECT id FROM {table} ORDER BY id OFFSET 1 ROW FETCH NEXT ROW ONLY", [(2,)]),
        q("offset greater than row count", "row limiting", f"SELECT id FROM {table} ORDER BY id OFFSET 1000 ROWS", []),
        q("zero fetch with nonzero offset", "row limiting", f"SELECT id FROM {table} ORDER BY id OFFSET 1 ROW FETCH NEXT 0 ROWS ONLY", []),
        q("negative fetch is clamped to zero", "row limiting", f"SELECT id FROM {table} ORDER BY id FETCH FIRST -1 ROWS ONLY", []),
        q("FETCH WITH TIES includes all equal ordering values", "row limiting",
          f"SELECT score FROM {table} WHERE id<=4 ORDER BY score DESC NULLS FIRST FETCH FIRST 1 ROW WITH TIES", [(None,), (None,)]),
        q("OFFSET and FETCH PERCENT in the same query", "row limiting",
          f"SELECT id FROM {table} ORDER BY id OFFSET 1 ROW FETCH NEXT 50 PERCENT ROWS ONLY", [(2,), (3,), (4,)]),
        q("WITH TIES without an order returns the requested count", "row limiting",
          "SELECT 5 FROM dual FETCH NEXT ROW WITH TIES", [(5,)]),
        q("WITH TIES supports ordinal ordering", "row limiting",
          "SELECT 5 FROM dual ORDER BY 1 FETCH NEXT ROW WITH TIES", [(5,)]),
        q("WITH TIES handles two ordered sort keys and bound counts", "row limiting",
          f"""SELECT id,score FROM {table} WHERE id <= 4
              ORDER BY score DESC NULLS FIRST, id ASC OFFSET :1 ROW FETCH NEXT :2 ROW WITH TIES""", [(4, None)], [1, 1]),
        q("WITH TIES orders by a column outside the projection", "row limiting",
          f"SELECT id FROM (SELECT id FROM {table} WHERE id<=4 ORDER BY score DESC FETCH FIRST ROW WITH TIES) ORDER BY id",
          [(2,), (4,)], fields=("ID",), types=("DB_TYPE_NUMBER",)),
        q("WITH TIES counts a percent before adding ties on a hidden key", "row limiting",
          f"SELECT id FROM (SELECT id FROM {table} WHERE id<=4 ORDER BY score DESC FETCH FIRST 25 PERCENT ROWS WITH TIES) ORDER BY id",
          [(2,), (4,)]),
        q("WITH TIES retains the offset through a tie group", "row limiting",
          f"SELECT id FROM {table} WHERE id<=4 ORDER BY NVL(score,0),id OFFSET 1 ROW FETCH NEXT ROW WITH TIES",
          [(4,)]),
        q("WITH TIES keeps bind positions when moving hidden sort expressions", "row limiting",
          f"SELECT id FROM (SELECT id FROM {table} WHERE id<=:1 ORDER BY NVL(score,:2) DESC "
          "OFFSET :3 ROWS FETCH NEXT :4 ROWS WITH TIES) ORDER BY id",
          [(2,), (4,)], [4, 9, 0, 1]),
        q("WITH TIES expands a single-source wildcard in column order", "row limiting",
          f"SELECT * FROM {table} WHERE id<=4 ORDER BY score FETCH FIRST ROW WITH TIES",
          [(3, "three", -2.13, None, 1)], fields=("ID", "LABEL", "AMOUNT", "CREATED", "SCORE"),
          types=("DB_TYPE_NUMBER", "DB_TYPE_VARCHAR", "DB_TYPE_NUMBER", "DB_TYPE_DATE", "DB_TYPE_NUMBER")),
        q("WITH TIES expands qualified wildcards mixed with explicit columns", "row limiting",
          f"SELECT a.score AS score_copy,a.* FROM {table} a WHERE a.id<=4 ORDER BY 6 FETCH FIRST ROW WITH TIES",
          [(1, 3, "three", -2.13, None, 1)], fields=("SCORE_COPY", "ID", "LABEL", "AMOUNT", "CREATED", "SCORE")),
        q("WITH TIES exposes duplicate labels without an internal alias", "row limiting",
          f"SELECT id,id FROM {table} WHERE id<=4 ORDER BY score FETCH FIRST ROW WITH TIES",
          [(3, 3)], fields=("ID", "ID")),
        e("WITH TIES reports invalid sort ordinals", "row limiting",
          f"SELECT id FROM {table} ORDER BY 2 FETCH FIRST ROW WITH TIES", 1785),
        q("percentage offset preserves bind order", "row limiting",
          f"SELECT id FROM {table} WHERE id>=:1 ORDER BY id OFFSET :2 ROW FETCH NEXT :3 PERCENT ROWS ONLY",
          [(2,), (3,), (4,)], [1, 1, 50]),
        q("ROWNUM lower limit excludes the second row", "row limiting", f"SELECT id FROM {table} WHERE ROWNUM=2", []),
        q("ROWNUM and ordinary predicates qualify rows before numbering", "row limiting",
          f"""SELECT ROWNUM AS n,id FROM (SELECT id FROM {table} ORDER BY id)
              WHERE (ROWNUM <= :1 AND id BETWEEN :2 AND :3) AND (id=2 OR id=3 OR id=4) ORDER BY n""",
          [(1, 2), (2, 3)], [2, 2, 4], fields=("N", "ID"), types=("DB_TYPE_NUMBER", "DB_TYPE_NUMBER")),
        q("ROWNUM supports reversed comparisons and two bounds", "row limiting",
          f"SELECT ROWNUM AS n,id FROM (SELECT id FROM {table} ORDER BY id) WHERE :1 >= ROWNUM AND id>=:2 AND ROWNUM>=:3 ORDER BY n",
          [(1, 3), (2, 4)], [2, 3, 1]),
        q("ROWNUM impossible lower bound suppresses otherwise qualified rows", "row limiting",
          f"SELECT id FROM {table} WHERE ROWNUM<=3 AND 1<ROWNUM AND id>=2", []),
        q("ROWNUM null conjunct excludes all rows", "row limiting",
          f"SELECT id FROM {table} WHERE ROWNUM<=CAST(NULL AS NUMBER) AND id>=1", []),
        q("ROWNUM projection within a parenthesized expression", "row limiting",
          f"SELECT (ROWNUM+10) AS n,id FROM (SELECT id FROM {table} ORDER BY id) WHERE id>=2 AND ROWNUM<3 ORDER BY n DESC",
          [(12, 3), (11, 2)]),
        q("ROWNUM subquery is scoped independently from the enclosing filter", "row limiting",
          f"SELECT id FROM {table} WHERE ROWNUM<=2 AND id IN (SELECT id FROM {table} WHERE id=3 AND ROWNUM=1)",
          [(3,)]),
        q("ROWNUM projection with ordered input", "row limiting",
          f"SELECT ROWNUM AS n,id FROM (SELECT id FROM {table} ORDER BY id DESC) WHERE ROWNUM < 3", [(1, 8), (2, 4)]),
        d("create table with scale, check and raw constraints", "ddl",
          f"CREATE TABLE {table}_EDGE (id NUMBER PRIMARY KEY, small NUMBER(2,3), rounded NUMBER(3,-1),"
          " text VARCHAR2(3 BYTE), mark RAW(2), floor NUMBER CHECK (floor>=0), note VARCHAR2(12) NOT NULL)"),
        d("write values at datatype boundaries", "types",
          f"INSERT INTO {table}_EDGE VALUES (1,0.0126,-15,'éx',HEXTORAW('00ff'),NULL,'present')", 1),
        q("read scaled NUMBER, RAW, and nullable CHECK", "types",
          f"SELECT small,rounded,text,mark,floor,note FROM {table}_EDGE WHERE id=1",
          [(0.013, -20, "éx", b"\x00\xff", None, "present")],
          types=("DB_TYPE_NUMBER", "DB_TYPE_NUMBER", "DB_TYPE_VARCHAR", "DB_TYPE_RAW", "DB_TYPE_NUMBER", "DB_TYPE_VARCHAR")),
        e("rounding crosses precision limit when scale exceeds precision", "constraint",
          f"UPDATE {table}_EDGE SET small=0.0999 WHERE id=1", 1438),
        e("byte semantics counts multibyte bytes", "constraint", f"UPDATE {table}_EDGE SET text='éé' WHERE id=1", 12899),
        e("check rejects negative value", "constraint", f"UPDATE {table}_EDGE SET floor=-1 WHERE id=1", 2290),
        e("empty string violates NOT NULL on update", "constraint", f"UPDATE {table}_EDGE SET note='' WHERE id=1", 1407),
        q("failed statements preserve the last valid values", "transaction",
          f"SELECT small,text,floor,note FROM {table}_EDGE", [(0.013, "éx", None, "present")]),
        e("missing savepoint fails within a transaction", "transaction", "ROLLBACK TO nowhere", 1086),
        d("set timestamp display mask", "session", "ALTER SESSION SET NLS_TIMESTAMP_FORMAT='YYYY-MM-DD HH24:MI:SSXFF'"),
        q("inspect timestamp mask in session dictionary", "session",
          "SELECT value FROM nls_session_parameters WHERE parameter='NLS_TIMESTAMP_FORMAT'", [("YYYY-MM-DD HH24:MI:SSXFF",)]),
        d("register application module and action", "pl/sql",
          "BEGIN SYS.DBMS_APPLICATION_INFO.SET_MODULE('oracle-lite-test','worksheet'); END;"),
        q("application module and action appear in USERENV", "session",
          "SELECT SYS_CONTEXT('USERENV','MODULE'), SYS_CONTEXT('USERENV','ACTION') FROM dual", [("oracle-lite-test", "worksheet")]),
        d("clear application action", "pl/sql", "BEGIN DBMS_APPLICATION_INFO.SET_ACTION(NULL); END;"),
        q("null application action persists in the session", "session",
          "SELECT SYS_CONTEXT('USERENV','ACTION') FROM dual", [(None,)]),
        d("create named composite and check constraints", "ddl",
          f"CREATE TABLE {table}_CONS (a NUMBER CONSTRAINT {table}_NN NOT NULL, b NUMBER, c NUMBER,"
          f" CONSTRAINT {table}_PK PRIMARY KEY(a,b), CONSTRAINT {table}_CK CHECK(b>=a), CONSTRAINT {table}_U UNIQUE(c))"),
        d("create named foreign key with delete rule", "ddl",
          f"CREATE TABLE {table}_DEP (id NUMBER, a NUMBER, b NUMBER,"
          f" CONSTRAINT {table}_FK FOREIGN KEY(a,b) REFERENCES {table}_CONS(a,b) ON DELETE CASCADE)"),
        q("user constraint names and status", "dictionary",
          f"SELECT constraint_name,constraint_type,status,generated FROM user_constraints WHERE table_name='{table}_CONS' ORDER BY 1",
          [(f"{table}_CK", "C", "ENABLED", "USER NAME"), (f"{table}_NN", "C", "ENABLED", "USER NAME"),
           (f"{table}_PK", "P", "ENABLED", "USER NAME"), (f"{table}_U", "U", "ENABLED", "USER NAME")]),
        q("foreign key points to the named composite primary key", "dictionary",
          f"SELECT CASE WHEN owner=USER AND r_owner=USER THEN 1 ELSE 0 END, r_constraint_name,delete_rule FROM all_constraints WHERE constraint_name='{table}_FK'",
          [(1, f"{table}_PK", "CASCADE")]),
        q("constraint columns expose declaration order and check columns", "dictionary",
          f"SELECT constraint_name,column_name,position FROM all_cons_columns WHERE table_name='{table}_CONS' ORDER BY 1,2",
          [(f"{table}_CK", "A", None), (f"{table}_CK", "B", None), (f"{table}_NN", "A", None),
           (f"{table}_PK", "A", 1), (f"{table}_PK", "B", 2), (f"{table}_U", "C", 1)]),
        q("constraint dictionary", "dictionary",
          f"SELECT COUNT(*) FROM user_constraints WHERE table_name='{table}' AND constraint_type='P'", [(1,)]),
        e("missing sequence pseudocolumn", "schema", f"SELECT {table}_SEQ.NEXTVAL FROM dual", 2289),
    ]


def normalized_row(row):
    return tuple(value.isoformat(sep=" ") if isinstance(value, dt.datetime) else value for value in row)


def run(connection, case):
    with connection.cursor() as cur:
        try:
            if case.binds is None:
                cur.execute(case.sql)
            else:
                cur.execute(case.sql, case.binds)
            if cur.description:
                result = {"rows": [normalized_row(row) for row in cur]}
            elif "count" in case.expected:
                result = {"count": cur.rowcount}
            else:
                result = {}
            if case.fields:
                result["fields"] = tuple(item.name for item in cur.description)
            if case.types:
                result["types"] = tuple(item.type_code.name for item in cur.description)
            return result
        except oracledb.Error as error:
            detail = error.args[0]
            return {"code": detail.code or detail.full_code}


def match(left, right):
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(match(left[key], right[key]) for key in right)
    if isinstance(left, (list, tuple)) and isinstance(right, (list, tuple)):
        return len(left) == len(right) and all(match(a, b) for a, b in zip(left, right))
    if isinstance(left, float) or isinstance(right, float):
        if isinstance(left, (int, float)) and isinstance(right, (int, float)):
            # Preserve exact comparisons for large integers so binary precision loss is counted.
            if isinstance(left, int) and abs(left) > 2 ** 53 or isinstance(right, int) and abs(right) > 2 ** 53:
                return left == right
            return math.isclose(left, right, rel_tol=1e-12, abs_tol=0)
    return left == right


def fixtures(connection, table, child):
    with connection.cursor() as cur:
        cur.execute(f"CREATE TABLE {table} (id NUMBER(8) PRIMARY KEY, label VARCHAR2(32), amount NUMBER(6,2), created DATE, score NUMBER)")
        cur.execute(f"CREATE TABLE {child} (id NUMBER PRIMARY KEY, parent_id NUMBER REFERENCES {table}(id))")
        cur.executemany(f"INSERT INTO {table} VALUES (:1,:2,:3,:4,:5)", [
            (1, "one", 10.125, dt.datetime(2024, 2, 29), 2),
            (2, "", None, None, None),
            (3, "three", -2.125, None, 1),
            (4, None, None, None, None),
        ])
        cur.executemany(f"INSERT INTO {child} VALUES (:1,:2)", [(10, 1), (11, 1), (12, 3)])
        connection.commit()


def cleanup(connection, table, child, view):
    with connection.cursor() as cur:
        for sql in [f"DROP VIEW {view}", f'DROP VIEW "{table}_caseview"', f"DROP VIEW {table}_CASEVIEW",
                    f"DROP TABLE {table}_CAS PURGE", f"DROP TABLE {table}_CAS_P PURGE", f"DROP TABLE {table}_ALTER PURGE",
                    f'DROP TABLE "{table}_case" PURGE', f"DROP TABLE {table}_CASE PURGE",
                    f"DROP TABLE {child}_BAD PURGE", f"DROP TABLE {child} PURGE",
                    f"DROP TABLE {table}_DEP PURGE", f"DROP TABLE {table}_CONS PURGE",
                    f"DROP TABLE {table}_EDGE PURGE", f"DROP TABLE {table}_BAD PURGE",
                    f'DROP TABLE "{table}_Types" PURGE', f"DROP TABLE {table}_RENAMED PURGE", f"DROP TABLE {table} PURGE"]:
            try:
                cur.execute(sql)
            except oracledb.DatabaseError as error:
                if error.args[0].code != 942:
                    raise


def connect(user, password, dsn):
    conn = oracledb.connect(user=user, password=password, dsn=dsn, tcp_connect_timeout=4, retry_count=0)
    conn.call_timeout = 6000
    return conn


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("port", type=int)
    parser.add_argument("--report", action="store_true", help="print one JSON result per case")
    args = parser.parse_args()
    reference_dsn = os.environ.get("ORACLE_LITE_REFERENCE_DSN")
    suffix = secrets.token_hex(6).upper()
    names = tuple(f"OLT_{kind}_{suffix}" for kind in "TCV")
    lite = connect("APP", "test-password", f"127.0.0.1:{args.port}/ORCLPDB1")
    reference = None
    if reference_dsn:
        reference = connect(os.environ["ORACLE_LITE_REFERENCE_USER"], os.environ["ORACLE_LITE_REFERENCE_PASSWORD"], reference_dsn)
        if not reference.version.startswith("21."):
            raise ValueError(f"Expected Oracle 21c for the reference, received {reference.version}")
        print(f"Oracle reference {reference.version}")
    failures = []
    gaps = []
    count = 0
    try:
        fixtures(lite, *names[:2])
        if reference:
            fixtures(reference, *names[:2])
        for case in corpus(*names):
            expected = dict(case.expected)
            if case.fields:
                expected["fields"] = case.fields
            if case.types:
                expected["types"] = case.types
            real = run(reference, case) if reference else expected
            actual = run(lite, case)
            matches = match(actual, real)
            if args.report:
                print(json.dumps({"area": case.area, "case": case.name, "matches": matches, "probe": case.probe,
                                  "reference": "live Oracle 21c" if reference else "expected fixture",
                                  "expected": real, "lite": actual}, default=str))
            if not match(real, expected):
                failures.append((case.name, "reference differs from fixture", real, expected))
            if case.probe and not matches:
                gaps.append(case.name)
            elif not matches:
                failures.append((case.name, "Lite differs", actual, real))
            else:
                count += 1
    finally:
        for connection in [lite, reference]:
            if connection:
                try:
                    cleanup(connection, *names)
                finally:
                    connection.close()
    print(f"Matched {count} cases. Observed {len(gaps)} tracked gaps.")
    if gaps:
        print("Tracked gaps: " + ", ".join(gaps))
    if failures:
        for item in failures:
            print(item)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
