import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/database.js';
import { decodeTimestamp, encodeTimestamp, ProtocolError } from '../src/wire.js';

const login = { user: 'APP', service: 'ORCLPDB1', id: 1 };

test('row triggers and on-commit snapshots coexist in a single file across restarts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.db');
  const now = () => new Date('2024-05-20T12:34:56.127Z');
  let database = new Database(file, { now });
  try {
    const session = database.openSession(login);
    session.execute('create table readings (id number primary key, measured timestamp(9) not null)');
    session.execute('create table audit (id number primary key)');
    session.execute(`create trigger reading_time before insert on readings for each row
      begin :new.measured:=localtimestamp(9); end;`);
    session.execute(`create trigger reading_audit after insert on readings for each row
      begin insert into audit values(:new.id); end;`);
    session.execute('create materialized view snapshot refresh complete on commit as select * from readings');
    session.execute('insert into readings(id) values(1)', [], { autocommit: true });
    session.execute('insert into readings(id) values(2)');
  } finally {
    database.close();
  }
  assert.deepEqual(readdirSync(dir), ['store.db']);

  database = new Database(file, { now });
  t.after(() => database.close());
  const session = database.openSession(login);
  assert.deepEqual(session.execute('select measured from snapshot where id=1').rows, [['2024-05-20 12:34:56.127000000']]);
  assert.deepEqual(session.execute('select id from audit').rows, [[1n]]);
  assert.deepEqual(session.execute("select count(*) from user_objects where object_type='TRIGGER'").rows, [[2n]]);
  session.execute('insert into readings(id) values(2)', [], { autocommit: true });
  assert.deepEqual(session.execute('select id from snapshot order by id').rows, [[1n], [2n]]);
  assert.deepEqual(session.execute('select id from audit order by id').rows, [[1n], [2n]]);
  session.execute('alter trigger reading_time disable');
  assert.throws(() => session.execute('insert into readings(id) values(3)'), { number: 1400 });
  assert.deepEqual(session.execute('select id from snapshot order by id').rows, [[1n], [2n]]);
});

test('a failed materialized view refresh preserves every snapshot and prior caller changes', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const session = database.openSession(login);
  session.execute('create table b (id number primary key)');
  session.execute('create table doomed (id number primary key)');
  session.execute('insert into b values(1)');
  session.execute('insert into doomed values(2)');
  session.execute('create materialized view first_mv as select id from b');
  session.execute('create materialized view lost_mv as select id from doomed');
  session.execute('drop table doomed');
  session.execute('insert into b values(3)');
  assert.throws(() => session.execute("begin dbms_mview.refresh('FIRST_MV,LOST_MV','CC'); end;"), { number: 12008 });
  assert.deepEqual(session.execute('select id from first_mv').rows, [[1n]]);
  assert.deepEqual(session.execute('select id from lost_mv').rows, [[2n]]);
  assert.deepEqual(session.execute('select id from b order by id').rows, [[1n], [3n]]);
  assert.equal(session.inTransaction, true);
  session.rollback();
  assert.deepEqual(session.execute('select id from b').rows, [[1n]]);
});

test('statement trigger failure rolls back its writes and every changed row in the same statement', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const session = database.openSession(login);
  session.execute('create table ledger (id number primary key)');
  session.execute('create table audit (id number primary key)');
  session.execute('create trigger ledger_pre before update on ledger begin insert into audit values(1); end;');
  session.execute(`create trigger ledger_post after update on ledger
    begin insert into audit values(2); raise_application_error(-20043,'failed statement'); end;`);
  session.execute('insert into ledger values(69)');
  session.execute('insert into audit values(69)');
  assert.throws(() => session.execute('update ledger set id=70'), { number: 20043 });
  assert.deepEqual(session.execute('select id from ledger').rows, [[69n]]);
  assert.deepEqual(session.execute('select id from audit').rows, [[69n]]);
  session.rollback();
  assert.deepEqual(session.execute('select id from audit').rows, []);
});

test('timestamp wire payloads preserve nanosecond precision and signed sub-hour offsets', () => {
  for (const [type, value, size] of [
    [180, '2024-02-29 23:59:59.123456789', 11],
    [181, '2024-02-29 23:59:59.999999999-00:30', 13],
    [181, '2024-02-29 23:59:59.001000999+05:45', 13],
    [231, '2024-02-29 23:59:59.000000000Z', 11]
  ]) {
    const bytes = encodeTimestamp(value, type);
    assert.equal(bytes.length, size);
    assert.equal(decodeTimestamp(bytes, type), value);
    assert.throws(() => decodeTimestamp(bytes.subarray(0, size - 1), type), ProtocolError);
  }
  const plain = '2024-02-29 23:59:59.000000000';
  const full = encodeTimestamp(plain, 180);
  assert.equal(decodeTimestamp(full.subarray(0, 7), 180), plain);
  full.writeUInt32BE(1_000_000_000, 7);
  assert.throws(() => decodeTimestamp(full, 180), ProtocolError);
});

test('v9 migration installs new schema privileges without restoring revoked routine privileges', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-schema-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.db');
  const first = new Database(file);
  try {
    first.openSession(login).execute('create table readings (id number primary key)');
    first.openSession({ ...login, user: 'SYS', sysdba: true }).execute('revoke create procedure from app');
  } finally {
    first.close();
  }
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`PRAGMA user_version=9;
      DELETE FROM ORA_LITE_SYSTEM_GRANTS WHERE PRIVILEGE LIKE '%TRIGGER' OR PRIVILEGE LIKE '%MATERIALIZED VIEW';
      DROP TABLE ORA_LITE_TRIGGERS;
      DROP TABLE ORA_LITE_MVIEW_BASES;
      DROP TABLE ORA_LITE_MVIEWS;
      DROP VIEW USER_TRIGGERS; DROP VIEW ALL_TRIGGERS; DROP VIEW DBA_TRIGGERS;
      DROP VIEW USER_MVIEWS; DROP VIEW ALL_MVIEWS; DROP VIEW DBA_MVIEWS;`);
  } finally {
    legacy.close();
  }
  const migrated = new Database(file);
  t.after(() => migrated.close());
  const session = migrated.openSession(login);
  assert.throws(() => session.execute('create procedure forbidden as begin null; end;'), { number: 1031 });
  session.execute('create trigger readings_update after update on readings begin null; end;');
  session.execute('create materialized view grouped as select count(*) n from readings');
  assert.deepEqual(session.execute('select n from grouped').rows, [[0n]]);
  assert.deepEqual(session.execute('select trigger_name from user_triggers').rows, [['READINGS_UPDATE']]);
});
