import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/database.js';

const login = { user: 'APP', service: 'ORCLPDB1', id: 1 };

test('stored program and LOB definitions and values survive single-file reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'oracle-lite-program-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'store.db');
  let database = new Database(file);
  try {
    const app = database.openSession(login);
    app.execute('create table docs (id number primary key, text clob, media blob)');
    app.execute(`create procedure save_doc(p number, t clob, b blob) as
      begin insert into docs values (p, t, b); end;`);
    app.execute(`create function read_doc(doc_id number) return clob as
      value clob; begin select text into value from docs where id=doc_id; return value; end;`);
    app.execute("begin save_doc(:id, to_clob(:text), hextoraw(:media)); end;", [2, 'déjà 😀', '00feff'], { autocommit: true });
    app.execute("begin save_doc(3, empty_clob(), empty_blob()); end;", [], { autocommit: true });
  } finally {
    database.close();
  }

  assert.deepEqual(readdirSync(directory), ['store.db']);
  database = new Database(file);
  t.after(() => database.close());
  const app = database.openSession(login);
  let result = app.execute('select read_doc(2) content from dual', [], { parseOnly: true });
  assert.equal(result.columns[0].type, 112);
  assert.deepEqual(result.rows, []);
  result = app.execute('select id,read_doc(id) content,media from docs order by id');
  assert.deepEqual(result.columns.map(({ type }) => type), [2, 112, 113]);
  assert.deepEqual(result.rows, [[2n, 'déjà 😀', Uint8Array.of(0, 254, 255)], [3n, '', new Uint8Array()]]);
  assert.deepEqual(app.execute("select object_name,status from user_objects where object_type='FUNCTION'").rows,
    [['READ_DOC', 'VALID']]);
});

test('failed PL/SQL rolls back to its outer statement boundary and preserves earlier caller work', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const app = database.openSession(login);
  app.execute('create table ledger (id number primary key)');
  app.execute('create procedure add_row(n number) as begin insert into ledger values(n); end;');
  app.execute('insert into ledger values(1)');
  assert.throws(() => app.execute(`begin add_row(2); declare n number; begin
    select id into n from ledger; end; end;`), { number: 1422 });
  assert.deepEqual(app.execute('select * from ledger').rows, [[1n]]);
  assert.equal(app.inTransaction, true);
  app.execute('rollback');
  assert.deepEqual(app.execute('select * from ledger').rows, []);
  assert.throws(() => app.execute('begin loop null; end loop; end;'), { number: 1013 });
  assert.throws(() => app.execute('declare x number; begin x:=2; end if;'), { number: 6550 });
  app.execute('create procedure recursive_test as begin recursive_test; end;');
  assert.throws(() => app.execute('call recursive_test()'), { number: 6500 });
  app.execute('call add_row(4)', [], { autocommit: true });
  assert.equal(app.inTransaction, false);
  assert.deepEqual(app.execute('select * from ledger').rows, [[4n]]);
});

test('v8 migration installs the program dictionary without restoring revoked v8 privileges', t => {
  const directory = mkdtempSync(join(tmpdir(), 'oracle-lite-program-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'store.db');
  const fixture = new Database(file);
  try {
    fixture.openSession(login).execute('create table ledger (id number primary key)');
    fixture.openSession({ ...login, user: 'SYS', sysdba: true }).execute('revoke create sequence from app');
  } finally {
    fixture.close();
  }
  const catalog = new DatabaseSync(file);
  try {
    catalog.exec(`PRAGMA user_version=8;
      DELETE FROM ORA_LITE_SYSTEM_GRANTS WHERE PRIVILEGE LIKE '%PROCEDURE';
      DROP TABLE ORA_LITE_PROGRAMS;
      DROP VIEW USER_PROCEDURES; DROP VIEW ALL_PROCEDURES; DROP VIEW DBA_PROCEDURES;
      DROP VIEW USER_SOURCE; DROP VIEW ALL_SOURCE; DROP VIEW DBA_SOURCE;
      DROP VIEW USER_ARGUMENTS; DROP VIEW ALL_ARGUMENTS; DROP VIEW DBA_ARGUMENTS;`);
  } finally {
    catalog.close();
  }
  const database = new Database(file);
  t.after(() => database.close());
  const app = database.openSession(login);
  assert.throws(() => app.execute('create sequence forbidden'), { number: 1031 });
  app.execute('create procedure valid_proc as begin null; end;');
  assert.deepEqual(app.execute('select object_name from user_procedures').rows, [['VALID_PROC']]);
  assert.deepEqual(app.execute('select table_name from user_tables').rows, [['LEDGER']]);
});

test('parse-only program commands preserve uncommitted changes and routine definitions', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const app = database.openSession(login);
  app.execute('create table ledger (id number primary key)');
  app.execute('create procedure add_row(n number) as begin insert into ledger values(n); end;');
  app.execute('insert into ledger values(1)');
  app.execute('call add_row(:1)', [2], { parseOnly: true });
  app.execute('begin add_row(:1); end;', [3], { parseOnly: true, autocommit: true });
  app.execute('create or replace procedure add_row(n number) as begin null; end;', [], { parseOnly: true });
  app.execute('drop procedure add_row', [], { parseOnly: true });
  assert.throws(() => app.execute('call add_row(:1)', [], { parseOnly: true }), { number: 1008 });
  assert.equal(app.inTransaction, true);
  assert.deepEqual(app.execute('select id from ledger').rows, [[1n]]);
  app.rollback();
  assert.deepEqual(app.execute('select id from ledger').rows, []);
  app.execute('call add_row(4)', [], { autocommit: true });
  assert.deepEqual(app.execute('select id from ledger').rows, [[4n]]);
});

test('dropping a schema with stored programs requires cascade and clears their grants', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const admin = { ...login, user: 'SYS', sysdba: true };
  const owner = { ...login, user: 'ROUTINE_OWNER' };
  let session = database.openSession(admin);
  const createOwner = () => {
    session.execute('create user routine_owner no authentication');
    session.execute('grant create procedure to routine_owner');
  };
  createOwner();
  session = database.openSession(owner);
  const createRoutine = 'create function answer return number as begin return 42; end;';
  session.execute(createRoutine);
  session.execute('grant execute on answer to app');
  session = database.openSession(login);
  assert.deepEqual(session.execute('select routine_owner.answer() from dual').rows, [[42n]]);

  session = database.openSession(admin);
  assert.throws(() => session.execute('drop user routine_owner'), { number: 1922 });
  session.execute('drop user routine_owner cascade');
  assert.deepEqual(session.execute("select object_name from dba_procedures where owner='ROUTINE_OWNER'").rows, []);
  assert.deepEqual(session.execute("select grantee from dba_tab_privs where owner='ROUTINE_OWNER'").rows, []);

  createOwner();
  database.openSession(owner).execute(createRoutine);
  session = database.openSession(login);
  assert.throws(() => session.execute('select routine_owner.answer() from dual'), { number: 904 });
  assert.deepEqual(session.execute("select object_name from all_procedures where owner='ROUTINE_OWNER'").rows, []);
});
