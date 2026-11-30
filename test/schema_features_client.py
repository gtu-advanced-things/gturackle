"""Exercise trigger, materialized view and timestamp behavior on Oracle Lite and Oracle 21c."""

import argparse
import datetime
import os
import uuid

import oracledb


class Suite:
    def __init__(self, connection):
        self.connection = connection
        self.tag = "OLTF_" + uuid.uuid4().hex[:8].upper()
        self.cleanup = []
        self.count = 0

    def check(self, sql, expected=0, *, error=None, binds=None):
        with self.connection.cursor() as cursor:
            try:
                cursor.execute(sql) if binds is None else cursor.execute(sql, binds)
            except oracledb.DatabaseError as exc:
                assert exc.args[0].code == error, (sql, str(exc), error)
            else:
                result = cursor.fetchall() if cursor.description else cursor.rowcount
                assert error is None and result == expected, (sql, result, expected, error)
        self.count += 1

    def object(self, kind, suffix, ddl):
        name = self.tag + "_" + suffix
        self.check(f"create {kind} {name} {ddl}")
        self.cleanup.append((kind, name))
        return name

    def clean(self):
        self.connection.rollback()
        for kind, name in reversed(self.cleanup):
            with self.connection.cursor() as cursor:
                try:
                    cursor.execute(f"drop {kind} {name}" + (" purge" if kind == "table" else ""))
                except oracledb.DatabaseError as exc:
                    if exc.args[0].code not in (942, 4080, 12003):
                        raise


def triggers(s):
    data = s.object("table", "T", "(id number primary key, n number not null, marker number)")
    audit = s.object("table", "A", "(event varchar2(1), id number, previous number, current_n number)")
    normalize = s.object("trigger", "TI", f"before insert or update on {data} for each row "
                         "begin if inserting and :new.n is null then :new.n:=10; "
                         "elsif updating('N') then :new.n:=:new.n+1; end if; end;")
    trail = s.object("trigger", "TA", f"after insert or update of n or delete on {data} for each row "
                     f"begin if deleting then insert into {audit} values('D',:old.id,:old.n,:new.n); "
                     f"elsif updating then insert into {audit} values('U',:new.id,:old.n,:new.n); "
                     f"else insert into {audit} values('I',:new.id,:old.n,:new.n); end if; end;")
    statement = s.object("trigger", "TS", f"after update on {data} "
                         f"begin insert into {audit} values('S',0,null,null); end;")
    conditional = s.object("trigger", "TC", f"before insert on {data} for each row when (new.id=5) "
                           "begin :new.marker:=12; end;")
    s.check(f"insert into {data} values(1,null,0)", 1)
    s.check(f"insert into {data} select level+1,level*10,0 from dual connect by level<=4", 4)
    s.check(f"select id,n,marker from {data} order by id",
            [(1,10,0),(2,10,0),(3,20,0),(4,30,0),(5,40,12)])
    s.check(f"update {data} set n=30 where id in(1,2)", 2)
    s.check(f"update {data} set marker=20 where id=5", 1)
    s.check(f"update {data} set marker=20 where id=99", 0)
    s.check(f"delete from {data} where id=3", 1)
    s.check(f"select event,id,previous,current_n from {audit} where event in('D','U') order by event,id",
            [("D",3,20,None),("U",1,10,31),("U",2,10,31)])
    s.check(f"select count(*) from {audit} where event='S'", [(3,)])
    s.check(f"select trigger_type,status from user_triggers where trigger_name='{normalize}'", [("BEFORE EACH ROW","ENABLED")])
    s.check(f"select trigger_type,status from user_triggers where trigger_name='{statement}'", [("AFTER STATEMENT","ENABLED")])
    s.check("commit")
    s.check(f"alter trigger {trail} disable")
    s.check(f"delete from {data} where id=4", 1)
    s.check(f"select count(*) from {audit} where event='D'", [(1,)])
    s.check("rollback")
    s.check(f"alter table {data} disable all triggers")
    s.check(f"insert into {data} values(8,null,0)", error=1400)
    s.check(f"alter table {data} enable all triggers")
    reject = s.object("trigger", "TR", f"after insert on {data} for each row "
                      "begin if :new.id=101 then raise_application_error(-20041,'bad row'); end if; end;")
    s.check(f"insert into {data} values(99,1,0)", 1)
    s.check(f"insert into {data} select level+99,null,0 from dual connect by level<=3", error=20041)
    s.check(f"select id from {data} where id>=99 order by id", [(99,)])
    s.check(f"select id from {audit} where id>=99 order by id", [(99,)])
    s.check("rollback")
    s.check(f"drop trigger {reject}")
    mutating = s.object("trigger", "TM", f"after update of n on {data} for each row declare v number; "
                        f"begin select count(*) into v from {data}; end;")
    s.check(f"update {data} set n=0 where id=1", error=4091)
    s.check(f"drop trigger {mutating}")
    s.check(f"select n from {data} where id=1", [(31,)])
    committing = s.object("trigger", "TX", f"before delete on {data} begin commit; end;")
    s.check(f"delete from {data} where id=1", error=4092)
    s.check(f"drop trigger {committing}")
    s.check(f"drop trigger {conditional}")
    s.check(f"select count(*) from user_triggers where trigger_name='{conditional}'", [(0,)])
    s.check(f"truncate table {data}")
    s.check(f"select count(*) from {audit} where event='D'", [(1,)])
    view = s.object("view", "TV", f"as select id,n from {data}")
    view_trigger = s.object("trigger", "TIV", f"instead of insert or update or delete on {view} for each row "
                            f"begin if inserting then insert into {data} values(:new.id,:new.n,0); "
                            f"elsif updating then update {data} set n=:new.n where id=:old.id; "
                            f"else delete from {data} where id=:old.id; end if; end;")
    s.check(f"insert into {view} values(1,5)", 1)
    s.check(f"update {view} set n=42 where id=1", 1)
    s.check(f"select * from {view}", [(1,43)])
    s.check(f"delete from {view} where id=1", 1)
    s.check(f"select * from {data}", [])
    s.check(f"select trigger_type,base_object_type from user_triggers where trigger_name='{view_trigger}'",
            [("INSTEAD OF","VIEW")])
    seq = s.object("sequence", "TQ", "start with 80 nocache")
    keys = s.object("table", "TK", "(id number primary key, n number)")
    generator = s.object("trigger", "TG", f"before insert on {keys} for each row "
                         f"begin :new.id:={seq}.nextval; end;")
    s.check(f"insert into {keys}(n) select level from dual connect by level<=3", 3)
    s.check(f"select id,n from {keys} order by id", [(80,1),(81,2),(82,3)])
    s.check(f"select distinct type from user_source where name='{generator}'", [("TRIGGER",)])



def materialized(s):
    base = s.object("table", "MB", "(id number primary key, score number)")
    s.check(f"insert into {base} values(1,12)", 1)
    immediate = s.object("materialized view", "MI", f"build immediate refresh complete on demand as select * from {base}")
    deferred = s.object("materialized view", "MD", f"build deferred refresh complete on demand as select * from {base}")
    committed = s.object("materialized view", "MC", f"refresh complete on commit as select * from {base}")
    aggregate = s.object("materialized view", "MA", f"build deferred as select count(*) n,sum(score) total from {base}")
    s.check(f"select * from {deferred}", [])
    s.check(f"select * from {aggregate}", [])
    s.check(f"select * from {immediate}", [(1,12)])
    s.check(f"select count(*) from user_mviews where mview_name='{immediate}' and last_refresh_date is not null",
            [(1,)])
    s.check(f"select mview_name,build_mode,refresh_mode,refresh_method,staleness,last_refresh_type,rewrite_enabled "
            f"from user_mviews where mview_name in('{immediate}','{deferred}','{committed}') order by mview_name", [
                (committed,"IMMEDIATE","COMMIT","COMPLETE","FRESH","COMPLETE","N"),
                (deferred,"DEFERRED","DEMAND","COMPLETE","UNUSABLE","NA","N"),
                (immediate,"IMMEDIATE","DEMAND","COMPLETE","FRESH","COMPLETE","N")
            ])
    s.check(f"select object_type from user_objects where object_name='{immediate}' order by object_type",
            [("MATERIALIZED VIEW",),("TABLE",)])
    s.check(f"insert into {base} values(2,24)", 1)
    s.check(f"select * from {committed}", [(1,12)])
    s.check("rollback")
    s.check(f"select * from {committed}", [(1,12)])
    s.check(f"insert into {base} values(2,24)", 1)
    s.check("commit")
    s.check(f"select * from {committed} order by id", [(1,12),(2,24)])
    s.check(f"select * from {immediate}", [(1,12)])
    s.check(f"select staleness,compile_state from user_mviews where mview_name='{immediate}'",
            [("NEEDS_COMPILE","NEEDS_COMPILE")])
    s.check(f"alter materialized view {immediate} compile")
    s.check(f"select staleness,compile_state from user_mviews where mview_name='{immediate}'", [("STALE","VALID")])
    s.check(f"update {immediate} set score=1", error=1732)
    s.check(f"delete from {immediate}", error=1732)
    s.check(f"insert into {immediate} values(9,99)", error=1732)
    s.check(f"drop table {immediate}", error=12083)
    s.check(f"begin dbms_mview.refresh('{deferred},{aggregate}','CC'); end;")
    s.check(f"select * from {deferred} order by id", [(1,12),(2,24)])
    s.check(f"select * from {aggregate}", [(2,36)])
    s.check(f"insert into {base} values(3,30)", 1)
    s.check(f"begin dbms_mview.refresh(list=>'{immediate}',method=>'C'); end;")
    s.check("rollback")
    s.check(f"select * from {immediate} order by id", [(1,12),(2,24),(3,30)])
    s.check(f"select * from {base} order by id", [(1,12),(2,24),(3,30)])
    s.check(f"select * from {committed} order by id", [(1,12),(2,24),(3,30)])
    s.check(f"alter materialized view {committed} refresh complete on demand")
    s.check(f"insert into {base} values(4,40)", 1)
    s.check("commit")
    s.check(f"select count(*) from {committed}", [(3,)])
    s.check(f"drop materialized view {deferred}")
    s.check(f"select count(*) from user_mviews where mview_name='{deferred}'", [(0,)])
    s.check(f"select * from {deferred}", error=942)
    s.check(f"drop materialized view {deferred}", error=12003)


def timestamps(s):
    table = s.object("table", "DT", "(id number primary key, ts0 timestamp(0), ts timestamp, "
                     "tz timestamp(9) with time zone, ltz timestamp(3) with local time zone)")
    s.check("alter session set time_zone='+03:00'")
    s.check(f"insert into {table} values(1,timestamp '2023-12-31 23:59:59.9',timestamp '2023-12-31 23:59:59.12345699',"
            "timestamp '2024-02-03 04:05:06.123456789 -05:30',timestamp '2024-02-03 04:05:06.12395 -05:30')", 1)
    s.check(f"insert into {table}(id) values(2)", 1)
    # Oracle's Thin protocol exposes the database-zone wall time for LTZ.
    thin = oracledb.is_thin_mode()
    s.check(f"select ts0,ts,tz,ltz from {table} order by id",
            [(datetime.datetime(2024,1,1), datetime.datetime(2023,12,31,23,59,59,123457),
              datetime.datetime(2024,2,3,4,5,6,123456), datetime.datetime(2024,2,3,9 if thin else 12,35,6,124000)),
             (None,None,None,None)])
    s.check(f"select to_char(tz,'YYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM'),to_char(ltz,'YYYY-MM-DD HH24:MI:SS.FF3') "
            f"from {table} where id=1", [("2024-02-03 04:05:06.123456789 -05:30","2024-02-03 12:35:06.124")])
    s.check(f"select id from {table} where tz=timestamp '2024-02-03 10:35:06.123456789 +01:00'", [(1,)])
    s.check(f"select id from {table} where tz=timestamp '2024-02-03 10:35:06.123456788 +01:00'", [])
    s.check("alter session set time_zone='-02:00'")
    s.check(f"select to_char(tz,'HH24:MI TZH:TZM'),to_char(ltz,'HH24:MI:SS.FF3') from {table} where id=1",
            [("04:05 -05:30","07:35:06.124")])
    s.check(f"select ltz from {table} where id=1", [(datetime.datetime(2024,2,3,9 if thin else 7,35,6,124000),)])
    s.check("select to_char(current_timestamp(3),'TZH:TZM') from dual", [("-02:00",)])
    s.check("select to_char(to_timestamp('2024-02-29 06:30:03.123456789','YYYY-MM-DD HH24:MI:SS.FF9'),"
            "'YYYY-MM-DD HH24:MI:SS.FF9') from dual", [("2024-02-29 06:30:03.123456789",)])
    s.check("select to_char(to_timestamp_tz('2024-03-04 10:03:02.12 +02:30','YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'),"
            "'YYYY-MM-DD HH24:MI:SS.FF2 TZH:TZM') from dual", [("2024-03-04 10:03:02.12 +02:30",)])
    s.check("select to_char(cast(timestamp '2024-01-01 00:00:00.999999999' as timestamp(3) with time zone),"
            "'YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM') from dual", [("2024-01-01 00:00:01.000 -02:00",)])
    s.check("select cast(timestamp '2024-01-01 00:00:01.999' as date) from dual", [(datetime.datetime(2024,1,1,0,0,1),)])
    s.check("alter session set nls_timestamp_format='YYYY-MM-DD HH24:MI:SS.FF'")
    s.check("select to_timestamp('2024-02-29 06:30:03.125') from dual", [(datetime.datetime(2024,2,29,6,30,3,125000),)])
    s.check("select to_timestamp('2024-13-10 08:00:00','YYYY-MM-DD HH24:MI:SS') from dual", error=1843)
    s.check("select timestamp '2024-02-31 00:00:00' from dual", error=1847)
    s.check(f"select column_name,data_type,data_length,data_scale from user_tab_columns "
            f"where table_name='{table}' and column_name<>'ID' order by column_id", [
               ("TS0","TIMESTAMP(0)",7,0),("TS","TIMESTAMP(6)",11,6),
               ("TZ","TIMESTAMP(9) WITH TIME ZONE",13,9),("LTZ","TIMESTAMP(3) WITH LOCAL TIME ZONE",11,3)
            ])
    with s.connection.cursor() as cursor:
        cursor.execute(f"select ts0,ts,tz,ltz from {table} where 1=0")
        assert [(d.type_code, d.scale) for d in cursor.description] == [
            (oracledb.DB_TYPE_TIMESTAMP, None),(oracledb.DB_TYPE_TIMESTAMP, 6),
            (oracledb.DB_TYPE_TIMESTAMP_TZ, 9),(oracledb.DB_TYPE_TIMESTAMP_LTZ, 3)
        ], [(d.type_code, d.precision, d.scale) for d in cursor.description]
        cursor.setinputsizes(ts=oracledb.DB_TYPE_TIMESTAMP)
        cursor.execute(f"update {table} set ts=:ts where id=2", ts=datetime.datetime(2024,1,1,0,0,0,876543))
        assert cursor.rowcount == 1
    s.count += 2
    s.check(f"select ts from {table} where id=2", [(datetime.datetime(2024,1,1,0,0,0,876543),)])
    with s.connection.cursor() as cursor:
        moment = datetime.datetime(2024,2,3,4,5,6,123456)
        zoned = cursor.var(oracledb.DB_TYPE_TIMESTAMP_TZ)
        local = cursor.var(oracledb.DB_TYPE_TIMESTAMP_LTZ)
        zoned.setvalue(0, moment)
        local.setvalue(0, moment)
        cursor.execute("select to_char(:1,'HH24:MI:SS.FF6 TZH:TZM') from dual", [zoned])
        actual = cursor.fetchone()
        assert actual == ("04:05:06.123456 +00:00",), actual
        cursor.execute("select to_char(:1,'HH24:MI:SS.FF6') from dual", [local])
        actual = cursor.fetchone()
        assert actual == ("02:05:06.123456",), actual
    s.count += 2
    s.check("select extract(year from timestamp '2024-02-29 00:13:59.125'),"
            "extract(second from timestamp '2024-02-29 00:13:59.125') from dual", [(2024,59.125)])
    s.check(f"select extract(hour from tz),extract(timezone_hour from tz),extract(timezone_minute from tz) "
            f"from {table} where id=1", [(9,-5,-30)])
    s.check(f"select to_char(tz at time zone '+02:00','HH24:MI:SS.FF9 TZH:TZM') "
            f"from {table} where id=1", [("11:35:06.123456789 +02:00",)])
    s.check(f"select to_char(tz at local,'HH24:MI TZH:TZM') from {table} where id=1", [("07:35 -02:00",)])
    s.check("alter session set nls_timestamp_tz_format='YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM'")
    s.check("select to_char(to_timestamp_tz('2024-04-05 06:07:08.125 -02:00')) from dual",
            [("2024-04-05 06:07:08.125 -02:00",)])
    program = s.object("function", "TF", "return timestamp as v timestamp(3):=timestamp '2024-01-01 01:02:03.1235'; "
                       "begin return v; end;")
    s.check(f"select to_char({program}(),'SS.FF3') from dual", [("03.124",)])



def run(dsn, password, group):
    with oracledb.connect(user="APP", password=password, dsn=dsn, stmtcachesize=0, tcp_connect_timeout=8) as conn:
        suite = Suite(conn)
        try:
            cases = {"triggers": triggers, "materialized": materialized, "timestamps": timestamps}
            for name, checks in cases.items():
                if group in (None, name):
                    before = suite.count
                    checks(suite)
                    print(f"{name}: {suite.count - before} checks passed")
        finally:
            suite.clean()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dsn")
    parser.add_argument("--thick", action="store_true")
    parser.add_argument("--group", choices=["triggers", "materialized", "timestamps"])
    args = parser.parse_args()
    if args.thick:
        oracledb.init_oracle_client()
    run(args.dsn, os.environ["OLT_SCHEMA_FEATURES_PASSWORD"], args.group)
