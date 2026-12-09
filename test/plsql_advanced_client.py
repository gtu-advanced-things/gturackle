"""Run shared PL/SQL cases against a disposable APP schema (Oracle or gturackle)."""
import argparse
import json
from pathlib import Path
import oracledb

p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--dsn',required=True)
p.add_argument('--password',default='test-password')
p.add_argument('--thick',action='store_true')
p.add_argument('--client-lib')
a=p.parse_args()
if a.thick:oracledb.init_oracle_client(lib_dir=a.client_lib)
fixture=json.loads(Path(__file__).with_name('plsql_advanced_cases.json').read_text())
with oracledb.connect(user='APP',password=a.password,dsn=a.dsn) as c:
 c.call_timeout=10000
 def cleanup():
  for sql in fixture['cleanup']:
   try:c.cursor().execute(sql)
   except oracledb.DatabaseError as e:
    if e.args[0].code not in (942,4043):raise
 cleanup()
 try:
  for sql in fixture['setup']:c.cursor().execute(sql)
  for case in fixture['cases']:
   c.cursor().execute(case['sql'])
   print('PASS',case['name'],flush=True)
  assert c.cursor().execute('select id from bulk_errors order by id').fetchall()==[(1,),(2,)]
  print('PASS bulk errors retain successful rows')
  with c.cursor() as cur:
   output=cur.var(oracledb.DB_TYPE_CURSOR)
   cur.execute('begin cursor_out_probe(:c);end;',c=output)
   with output.getvalue() as rows:
    assert rows.fetchall()==[(42,)]
   print('PASS stored procedure REF CURSOR client output')
 finally:
  c.rollback();cleanup()
