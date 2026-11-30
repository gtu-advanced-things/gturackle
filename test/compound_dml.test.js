import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../src/database.js';

const info = { user: 'APP', service: 'ORCLPDB1', id: 1 };

test('compound DML snapshots its source and retains prior statements on failure', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const session = db.openSession(info);
  session.execute('create table ledger (id number primary key, score number)');
  session.execute('create table notes (id number)');
  session.execute('insert into ledger values(1,2)');
  session.commit();

  const apply = `merge into ledger t using (select :1 id, :2 n from dual) s on(t.id=s.id)
    when matched then update set score=s.n when not matched then insert values(s.id,s.n)`;
  session.execute(apply, [1, 9], { parseOnly: true });
  assert.equal(session.inTransaction, false);
  assert.equal(session.executeMany(apply, [[1, 9], [2, 8]], {}), 2);

  const copy = `insert all into ledger values(id+2,score) into notes values(id)
    select id,score from ledger`;
  assert.equal(session.execute(copy).count, 4);
  assert.deepEqual(session.execute('select * from ledger order by id').rows, [[1n,9n],[2n,8n],[3n,9n],[4n,8n]]);
  assert.throws(() => session.execute(`insert all into notes values(99) into ledger values (1,0) select dummy from dual`), { number: 1 });
  assert.deepEqual(session.execute('select * from notes order by id').rows, [[1n],[2n]]);
  session.rollback();
  assert.deepEqual(session.execute('select * from ledger').rows, [[1n,2n]]);
});

test('single-session transaction modes apply to all DML and reset on replacement', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let session = db.openSession(info);
  session.execute('create table ledger (id number primary key)');
  session.execute('insert into ledger values(1)', [], { autocommit: true });
  session.execute('set transaction read only');
  assert.throws(() => session.execute('begin insert into ledger values(2); end;'), { number: 1456 });
  assert.throws(() => session.execute('select id from ledger for update'), { number: 1456 });
  assert.deepEqual(session.execute('select * from ledger').rows, [[1n]]);
  session = db.openSession({ ...info, id: 2 });
  session.execute('select id from ledger for update of id nowait', [], { parseOnly: true });
  assert.equal(session.inTransaction, false);
  session.execute('select id from ledger for update of id nowait');
  assert.equal(session.inTransaction, true);
  assert.throws(() => session.execute('set transaction isolation level serializable'), { number: 1453 });
  session.rollback();
  session.execute('select id from ledger for update of id nowait', [], { autocommit: true });
  assert.equal(session.inTransaction, false);
});
