import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Database } from '../src/database.js';
import { decodeNumberBind, encodeNumber } from '../src/wire.js';
import { exactOutput } from '../src/number.js';

const root = 99999999999999999999999999999999999999n;

function session(database, user = 'APP') {
  return database.openSession({ user, id: 1, service: 'ORCLPDB1' });
}

test('wide numeric columns and synonyms retain exact values after reopening a single file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-exact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.db');
  let db = new Database(file);
  let s = session(db);
  s.execute('create table original (n number(38) primary key, decimal_value number(38,12), required varchar2(8 char) not null)');
  s.execute('create synonym versioned for original');
  const insert = 'insert into versioned values (:1, :2, :3)';
  const high = decodeNumberBind(encodeNumber(root));
  const fraction = decodeNumberBind(encodeNumber('-12345678901234567890123456.987654321001'));
  assert.equal(exactOutput(fraction), '-12345678901234567890123456.987654321001');
  s.execute(insert, [high, fraction, 'თბილისი'], { autocommit: true });
  assert.throws(() => s.execute(insert, [high, fraction, 'again']), { number: 1 });
  s.execute('create table copied as select * from versioned');
  db.close();
  assert.deepEqual(readdirSync(dir), ['store.db']);

  db = new Database(file);
  t.after(() => db.close());
  s = session(db);
  for (const object of ['copied', 'versioned']) {
    assert.deepEqual(s.execute(`select * from ${object} where n=:1`, [high]).rows,
      [[root, '-12345678901234567890123456.987654321001', 'თბილისი']]);
  }
  assert.deepEqual(s.execute(`select column_name, nullable, char_used
    from user_tab_columns where table_name='COPIED' order by column_id`).rows,
  [['N', 'Y', null], ['DECIMAL_VALUE', 'Y', null], ['REQUIRED', 'N', 'C']]);
  s.execute("update versioned set n=n - 2 where required='თბილისი'");
  s.rollback();
  assert.deepEqual(s.execute('select n from original').rows, [[root]]);
  s.execute('drop synonym versioned');
  assert.throws(() => s.execute('select * from versioned'), { number: 942 });
});

test('a synonym preserves object and grant-option checks when it is replaced', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let admin = session(db, 'SYSTEM');
  admin.execute('create user report_owner no authentication');
  admin.execute('create user reader no authentication');
  admin.execute('grant create synonym, create view to report_owner');
  admin.execute('create public synonym public_report for APP.public_source');

  let app = session(db);
  app.execute('create table public_source (id number)');
  app.execute('create table internal_source(id number)');
  app.execute('insert into public_source values(31)');
  app.execute('insert into internal_source values(77)');
  app.execute('grant select on public_source to report_owner with grant option');
  app.execute('grant select on internal_source to report_owner');

  let author = session(db, 'REPORT_OWNER');
  author.execute('create synonym origin for app.public_source');
  author.execute('create view published as select id from origin');
  author.execute('grant select on published to reader');
  let reader = session(db, 'READER');
  assert.throws(() => reader.execute('select id from public_report'), { number: 942 });
  assert.deepEqual(reader.execute('select id from report_owner.published').rows, [[31n]]);

  author = session(db, 'REPORT_OWNER');
  author.execute('create or replace synonym origin for app.internal_source');
  reader = session(db, 'READER');
  assert.throws(() => reader.execute('select id from report_owner.published'), { number: 4063 });
  app = session(db);
  app.execute('grant select on internal_source to report_owner with grant option');
  reader = session(db, 'READER');
  assert.deepEqual(reader.execute('select id from report_owner.published').rows, [[77n]]);
  assert.throws(() => reader.execute('select id from public_report'), { number: 942 });
  assert.deepEqual(reader.execute("select table_owner, table_name from all_synonyms where synonym_name='PUBLIC_REPORT'").rows,
    [['APP', 'PUBLIC_SOURCE']]);
});
