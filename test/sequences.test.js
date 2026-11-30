import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../src/database.js';

const info = { user: 'APP', service: 'ORCLPDB1', id: 1 };

test('sequence description and unsuccessful statements preserve allocation rules', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const s = db.openSession(info);
  const large = 1234567890123456789012345678n;
  s.execute(`create sequence exact_seq start with ${large} nocache`);
  const statement = 'select exact_seq.nextval as generated_key from dual';
  assert.equal(s.execute(statement, [], { parseOnly: true }).columns[0].type, 2);
  assert.throws(() => s.execute('select exact_seq.currval from dual'), { number: 8002 });
  assert.deepEqual(s.execute(statement).rows, [[large]]);
  assert.deepEqual(s.execute('select exact_seq.nextval from dual where 1=0').rows, []);
  assert.deepEqual(s.execute(statement).rows, [[large + 1n]]);
  s.execute('create table entries (id number primary key, n number(38), m number(38))');
  s.execute('insert into entries values(1, exact_seq.nextval, exact_seq.currval)');
  assert.throws(() => s.execute('insert into entries values(1, exact_seq.nextval, exact_seq.currval)'), { number: 1 });
  s.rollback();
  assert.deepEqual(s.execute('select exact_seq.currval from dual').rows, [[large + 3n]]);
  assert.deepEqual(s.execute(statement).rows, [[large + 4n]]);
  assert.deepEqual(s.execute('select count(*) from entries').rows, [[0n]]);
});

test('adding an identity to populated data and removing it preserves its rows and catalog', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let s = db.openSession(info);
  s.execute('create table counts (n number)');
  s.execute('insert into counts values(1)');
  s.execute('insert into counts values(2)');
  s.execute('alter table counts add id number generated always as identity (start with 7 nocache)');
  s = db.openSession({ ...info, id: 2 });
  s.execute('insert into counts (n) values(3)');
  assert.deepEqual(s.execute('select id,n from counts order by n').rows, [[7n,1n],[8n,2n],[9n,3n]]);
  s.execute('alter table counts rename to observations');
  assert.deepEqual(s.execute("select table_name,column_name from user_tab_identity_cols").rows, [['OBSERVATIONS','ID']]);
  const name = s.execute("select sequence_name from user_tab_identity_cols").rows[0][0];
  assert.throws(() => s.execute(`drop sequence ${name}`), { number: 32794 });
  s.execute('alter table observations modify id drop identity');
  assert.throws(() => s.execute(`select ${name}.nextval from dual`), { number: 2289 });
  s.execute('insert into observations (n) values(4)');
  assert.deepEqual(s.execute('select id,n from observations order by n').rows, [[7n,1n],[8n,2n],[9n,3n],[null,4n]]);
});
