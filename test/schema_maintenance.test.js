import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Database } from '../src/database.js';
import { OracleError } from '../src/errors.js';

const code = number => error => error instanceof OracleError && error.number === number;
const open = (db, user = 'APP') => db.openSession({ user, service: 'ORCLPDB1', id: 1 });

test('comments persist with renamed objects and disappear when those objects are removed', t => {
  const folder = mkdtempSync(join(tmpdir(), 'gturackle-comments-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'catalog.db');
  const initial = new Database(file);
  try {
    const app = open(initial);
    app.execute('CREATE TABLE register (id NUMBER, note VARCHAR2(20))');
    app.execute('INSERT INTO register VALUES (1, NULL)');
    app.execute("COMMENT ON TABLE register IS 'Student registry'");
    app.execute('ROLLBACK');
    assert.deepEqual(app.execute('SELECT id FROM register').rows, [[1n]]);
    app.execute("COMMENT ON COLUMN register.note IS 'Optional note'");
    app.execute('ALTER TABLE register RENAME TO "Register"');
    app.execute('ALTER TABLE "Register" RENAME COLUMN note TO "Note"');
  } finally {
    initial.close();
  }
  const reopened = new Database(file);
  try {
    const app = open(reopened);
    assert.deepEqual(app.execute("SELECT comments FROM user_tab_comments WHERE table_name='Register'").rows, [['Student registry']]);
    assert.deepEqual(app.execute("SELECT comments FROM user_col_comments WHERE table_name='Register' AND column_name='Note'").rows,
      [['Optional note']]);
    app.execute('ALTER TABLE "Register" DROP COLUMN "Note"');
    app.execute('ALTER TABLE "Register" ADD "Note" VARCHAR2(20)');
    assert.deepEqual(app.execute("SELECT comments FROM user_col_comments WHERE table_name='Register' AND column_name='Note'").rows, [[null]]);
    app.execute('DROP TABLE "Register" PURGE');
    app.execute('CREATE TABLE "Register" (id NUMBER)');
    assert.deepEqual(app.execute("SELECT comments FROM user_tab_comments WHERE table_name='Register'").rows, [[null]]);
  } finally {
    reopened.close();
  }
  assert.deepEqual(readdirSync(folder), ['catalog.db']);
});

test('comment visibility and updates follow ownership and system and object grants', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let admin = open(db, 'SYSTEM');
  admin.execute('CREATE USER REPORT_READER NO AUTHENTICATION');
  const app = open(db);
  app.execute('CREATE TABLE register (id NUMBER)');
  app.execute("COMMENT ON TABLE register IS 'Private documentation'");
  let reader = open(db, 'REPORT_READER');
  const comments = () => reader.execute("SELECT comments FROM all_tab_comments WHERE owner='APP' AND table_name='REGISTER'").rows;
  assert.deepEqual(comments(), []);
  assert.throws(() => reader.execute("COMMENT ON TABLE app.register IS 'Changed'"), code(1031));
  open(db).execute('GRANT SELECT ON register TO report_reader');
  reader = open(db, 'REPORT_READER');
  assert.deepEqual(comments(), [['Private documentation']]);
  admin = open(db, 'SYSTEM');
  assert.deepEqual(admin.execute("SELECT comments FROM dba_tab_comments WHERE owner='APP' AND table_name='REGISTER'").rows,
    [['Private documentation']]);
  admin.execute('GRANT COMMENT ANY TABLE TO report_reader');
  reader = open(db, 'REPORT_READER');
  reader.execute("COMMENT ON TABLE app.register IS 'Shared documentation'");
  assert.deepEqual(comments(), [['Shared documentation']]);
});

test('materialized view comments are tracked independently from table comments', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const app = open(db);
  app.execute('CREATE TABLE register (id NUMBER)');
  app.execute('CREATE MATERIALIZED VIEW totals AS SELECT id FROM register');
  assert.throws(() => app.execute("COMMENT ON TABLE totals IS 'Wrong object type'"), code(12098));
  assert.throws(() => app.execute("COMMENT ON MATERIALIZED VIEW missing IS 'Missing object'"), code(942));
  app.execute("COMMENT ON MATERIALIZED VIEW register IS 'Table comment'");
  assert.deepEqual(app.execute("SELECT comments FROM user_tab_comments WHERE table_name='REGISTER'").rows, [['Table comment']]);
  assert.deepEqual(app.execute("SELECT comments FROM user_tab_comments WHERE table_name='TOTALS'").rows, []);
  app.execute("COMMENT ON MATERIALIZED VIEW totals IS 'Report snapshot'");
  app.execute("COMMENT ON COLUMN totals.id IS 'Selected identifier'");
  assert.deepEqual(app.execute('SELECT mview_name,comments FROM user_mview_comments').rows, [['TOTALS', 'Report snapshot']]);
  assert.deepEqual(app.execute("SELECT comments FROM user_col_comments WHERE table_name='TOTALS'").rows, [['Selected identifier']]);
  app.execute('DROP MATERIALIZED VIEW totals');
  app.execute('CREATE MATERIALIZED VIEW totals AS SELECT id FROM register');
  assert.deepEqual(app.execute('SELECT comments FROM user_mview_comments').rows, [[null]]);
});

test('schema changes keep referenced rows, unrelated keys, and indexes intact', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const app = open(db);
  app.execute('CREATE TABLE classes(id NUMBER CONSTRAINT class_pk PRIMARY KEY)');
  app.execute('CREATE TABLE people(id NUMBER PRIMARY KEY)');
  app.execute('CREATE TABLE enrollment(class_id NUMBER, person_id NUMBER REFERENCES people(id))');
  app.execute('CREATE INDEX enrollment_ix ON enrollment(person_id)');
  app.execute('INSERT INTO classes VALUES (1)');
  app.execute('INSERT INTO people VALUES (2)');
  app.execute('INSERT INTO enrollment VALUES (1,2)');
  app.execute('ALTER TABLE classes RENAME CONSTRAINT class_pk TO course_pk');
  app.execute('ALTER TABLE enrollment ADD CONSTRAINT fk_enroll FOREIGN KEY(class_id) REFERENCES classes(id) ON DELETE CASCADE');
  assert.throws(() => app.execute('ALTER TABLE enrollment ADD CONSTRAINT fk_enroll CHECK(class_id>0)'), code(2264));
  assert.throws(() => app.execute('ALTER TABLE enrollment ADD CONSTRAINT both_chk CHECK(class_id>0) UNIQUE(person_id)'), code(1735));
  assert.throws(() => app.execute('DROP TABLE classes'), code(2449));
  app.execute('DROP TABLE classes CASCADE CONSTRAINTS PURGE');
  assert.deepEqual(app.execute('SELECT * FROM enrollment').rows, [[1n, 2n]]);
  assert.deepEqual(app.execute("SELECT index_name FROM user_indexes WHERE table_name='ENROLLMENT'").rows, [['ENROLLMENT_IX']]);
  assert.throws(() => app.execute('INSERT INTO enrollment VALUES (100,100)'), code(2291));
  app.execute('INSERT INTO enrollment VALUES (100,2)');
  app.execute('ROLLBACK');
  assert.deepEqual(app.execute('SELECT * FROM enrollment').rows, [[1n, 2n]]);
});
