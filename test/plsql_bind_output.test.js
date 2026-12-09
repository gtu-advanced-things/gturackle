import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../src/database.js';

test('client OUT and INOUT parameters preserve routine copy-out and statement rollback', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  const s = db.openSession({ user: 'APP', service: 'ORCLPDB1', id: 1 });
  s.execute('create table output_effects(n number)');
  s.execute('create procedure adjust(a in number,b in out number,c out number) as begin b:=a+b;c:=a*2;end;');
  assert.deepEqual(s.execute('begin adjust(:a,:b,:c);end;', [5n, 7n, null], { returnBinds: true }).outBinds, [5n, 12n, 10n]);
  assert.throws(() => s.execute("begin insert into output_effects values(99); :value:=42;raise_application_error(-20001,'stop');end;", [null], { returnBinds: true }), e => e.number === 20001);
  assert.deepEqual(s.execute('select * from output_effects').rows, []);
});

test('DBMS_OUTPUT buffers are session-local, drain in order, enforce limits and clear on disable', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  const open = id => db.openSession({ user: 'APP', service: 'ORCLPDB1', id });
  const a = open(1);
  const line = session => session.execute('begin dbms_output.get_line(:line,:status);end;', [null, null], { returnBinds: true }).outBinds;
  a.execute('alter session set plsql_optimize_level=2');
  a.execute('alter session set plsql_code_type=interpreted');
  a.execute('begin if :enable=0 then sys.dbms_output.disable;else sys.dbms_output.enable(:size);end if;end;', [1n,2000n]);
  a.execute("begin dbms_output.enable(2000);dbms_output.put('გამარჯობა ');dbms_output.put_line('world');dbms_output.new_line;end;");
  assert.deepEqual(line(a), ['გამარჯობა world', 0n]);
  assert.deepEqual(line(a), [null, 0n]);
  assert.deepEqual(line(a), [null, 1n]);
  assert.throws(() => a.execute('begin dbms_output.put_line(:text);end;', ['x'.repeat(2001)]), e => e.number === 20000);
  a.execute("begin dbms_output.put_line('discard');dbms_output.disable;end;");
  assert.deepEqual(line(a), [null, 1n]);
  a.execute("begin dbms_output.enable;dbms_output.put_line('previous session');end;");
  assert.deepEqual(line(open(2)), [null, 1n]);
});

test('PL/SQL Developer GET_LINES polling block returns actual numbered OUT lines',t=>{
 const db=new Database(':memory:');t.after(()=>db.close());const s=db.openSession({user:'APP',service:'ORCLPDB1',id:1});
 s.execute("begin dbms_output.enable(null);dbms_output.put_line('first');dbms_output.new_line;end;");
 const sql="declare lines sys.dbms_output.chararr;begin :NumLines:=10;sys.dbms_output.get_lines(lines=>lines,numlines=>:NumLines);"+
 Array.from({length:10},(_,i)=>`if :NumLines>${i} then :Line${i}:=lines(${i+1});end if;`).join('')+"end;";
 const result=s.execute(sql,Array(11).fill(null),{returnBinds:true});
 assert.deepEqual(result.outBinds,[2n,'first',null,...Array(8).fill(null)]);
 assert.deepEqual(s.execute(sql,Array(11).fill(null),{returnBinds:true}).outBinds,[0n,...Array(10).fill(null)]);
});
