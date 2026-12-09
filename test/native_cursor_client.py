"""Isolated database only: native cached DML and scalar PL/SQL OUT binds.

Usage: python native_cursor_client.py DSN private-credentials.json CLIENT_LIB_DIR
Credentials: {"user": "APP", "password": "..."}. Creates/drops REUSE_PROBE.
"""
import json, sys, oracledb
from pathlib import Path
oracledb.init_oracle_client(lib_dir=sys.argv[3])
credentials=json.loads(Path(sys.argv[2]).read_text())
with oracledb.connect(**credentials,dsn=sys.argv[1]) as c:
 c.call_timeout=4000
 with c.cursor() as q:
  try:q.execute('drop table reuse_probe')
  except oracledb.Error:pass
  q.execute('create table reuse_probe(id number primary key, note varchar2(100))')
  for i in range(25):
   print('insert',i,flush=True)
   q.execute('insert into reuse_probe values (:1,:2)',[i,'row '+str(i)])
   assert q.rowcount==1,q.rowcount
  assert q.execute('select count(*) from reuse_probe').fetchone()==(25,)
  c.commit()
  q.prefetchrows=0
  for i in [0,24,1,10]:
   q.execute('/* GUI Code Assistant style comment */ select note from reuse_probe where id=:1',[i])
   assert q.fetchall()==[('row '+str(i),)]
  q.execute('select note from reuse_probe where id=:1',[-1]);assert q.fetchall()==[]
  for i in range(3):q.execute('update reuse_probe set note=:1 where id=:2',['updated',i]);assert q.rowcount==1
  c.rollback()
  assert q.execute('select note from reuse_probe where id=0').fetchone()==('row 0',)
  n=q.var(int); n.setvalue(0,7)
  q.execute('begin :value:=:value+5;end;',value=n)
  assert n.getvalue()==12
  q.callproc('dbms_output.enable')
  q.execute("begin dbms_output.put_line('native output');end;")
  line=q.var(str,size=4000);status=q.var(int)
  q.callproc('dbms_output.get_line',[line,status])
  assert line.getvalue()=='native output' and status.getvalue()==0
  q.callproc('dbms_output.get_line',[line,status]);assert status.getvalue()==1
  q.execute("begin dbms_output.put_line('long block output');end;")
  output=[q.var(oracledb.NUMBER)]+[q.var(str,size=4000) for _ in range(10)]
  poll='declare lines sys.dbms_output.chararr;begin :n:=10;sys.dbms_output.get_lines(lines=>lines,numlines=>:n);'+''.join(f'if :n>{i} then :l{i}:=lines({i+1});end if;' for i in range(10))+'end;'
  q.execute(poll,output)
  assert [v.getvalue() for v in output]==[1,'long block output']+[None]*9
  for _ in range(3):
   with c.cursor() as cached:
    assert cached.execute('select 17 from dual').fetchall()==[(17,)]
  q.execute('drop table reuse_probe')
print('PASS native cached DML, bound SELECT with prefetch disabled, rollback, scalar OUT and DBMS_OUTPUT')
