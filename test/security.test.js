import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Database } from '../src/database.js';

const env = { authKey: 'integration-only-key', password: 'BootstrapPass46',
  sysPassword: 'AdminSysPass35', systemPassword: 'AdminSystemPass37' };

function session(db, user = 'SYSTEM') {
  return db.openSession({ user, service: 'ORCLPDB1', id: 1, sysdba: user === 'SYS' });
}

function run(s, ...statements) {
  for (const sql of statements) s.execute(sql);
}

function rows(s, sql, expected) {
  assert.deepEqual(s.execute(sql).rows, expected, sql);
}

function ora(fn, number) {
  assert.throws(fn, { number });
}

function memory(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  return db;
}

test('v5 database migration keeps the configured owner and persists accounts, grants and password changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-security-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.db');
  const legacy = new DatabaseSync(file);
  legacy.exec("CREATE TABLE LEDGER (ID NUMBER); INSERT INTO LEDGER VALUES(27); CREATE VIEW USER_TABLES AS SELECT 'old' TABLE_NAME; PRAGMA user_version=5");
  legacy.close();

  let db = new Database(file, { bootstrap: 'DEVELOPER' });
  db.security.configure(env);
  let admin = session(db);
  run(admin, 'create user reader identified by "Temporary-ReAd#9"', 'create role read_role',
    'grant create session, read_role to reader');
  const developer = session(db, 'DEVELOPER');
  rows(developer, 'select ID from ledger', [[27n]]);
  rows(developer, 'select table_name from user_tables', [['LEDGER']]);
  run(developer, 'grant select on ledger to read_role');
  admin = session(db);
  run(admin, 'alter user reader identified by "Encoded-Reader#8"', 'alter user reader account lock',
    'alter user SYSTEM identified by "New-Admin#74"');
  db.close();
  assert.deepEqual(readdirSync(dir), ['store.db']);
  for (const secret of [env.password, env.sysPassword, env.systemPassword, 'Temporary-ReAd#9', 'Encoded-Reader#8', 'New-Admin#74']) {
    assert.equal(readFileSync(file).includes(secret), false);
  }

  db = new Database(file);
  t.after(() => db.close());
  assert.throws(() => db.security.configure({ ...env, authKey: 'wrong-integration-key' }), /does not match/);
  db.security.configure(env);
  assert.equal(db.security.credentials('reader').password, 'Encoded-Reader#8');
  assert.equal(db.security.credentials('SYSTEM').password, 'New-Admin#74');
  ora(() => db.security.logon('READER', false), 28000);
  run(session(db), 'alter user reader account unlock');
  assert.equal(db.security.logon('READER', false).user, 'READER');
  rows(session(db, 'READER'), 'select id from developer.ledger', [[27n]]);
});

test('accounts need credentials, and SYSDBA stays separate from the normal session and DBA role', t => {
  const db = memory(t);
  db.security.configure({ password: env.password });
  assert.equal(db.security.credentials('SYS'), null);
  assert.equal(db.security.credentials('SYSTEM'), null);
  rows(session(db), "select username,account_status from dba_users where username in ('SYS','SYSTEM') order by 1",
    [['SYS', 'LOCKED'], ['SYSTEM', 'LOCKED']]);
  db.security.configure({ password: env.password, sysPassword: env.sysPassword });
  const sys = session(db, 'SYS');
  run(sys, 'alter user SYSTEM identified by "A-system-Pass42" account unlock',
    'create user database_owner no authentication', 'create user delegate identified by "DelegatePass"',
    'grant DBA to delegate', 'grant SYSDBA to delegate');
  assert.equal(db.security.credentials('database_owner'), null);
  ora(() => db.security.logon('SYS', false), 28009);
  assert.deepEqual(db.security.logon('DELEGATE', true), { user: 'SYS', authenticatedUser: 'DELEGATE', sysdba: true });
  const delegate = session(db, 'DELEGATE');
  ora(() => delegate.execute('grant sysdba to APP'), 1031);
  ora(() => delegate.execute('alter user SYS identified by "NewPass42"'), 1031);
  ora(() => delegate.execute('drop user SYSTEM'), 28014);
  const admin = session(db, 'SYS');
  run(admin, 'revoke SYSDBA from delegate', 'alter user delegate password expire');
  ora(() => db.security.logon('DELEGATE', true), 1017);
  ora(() => db.security.logon('DELEGATE', false), 28001);
});

test('schema and role checks apply inside nested queries, dictionary CTEs, views and bound DML', t => {
  const db = memory(t);
  const admin = session(db);
  run(admin, 'create user client identified by "ClientPass_1" quota unlimited on users',
    'grant create session, create table, create view to client', 'create role lp_read',
    'grant lp_read to client');
  const app = session(db, 'APP');
  run(app, 'create table d (id number primary key, note varchar2(20))', 'insert into d values (1,\'private\')',
    'create table second (id number)', 'insert into second values(98)', 'commit',
    'grant select on d to lp_read', 'grant update(note) on d to client');
  const client = session(db, 'CLIENT');
  run(client, 'create table d (id number)', 'insert into d values (29)', 'commit');
  rows(client, 'select c.id, a.id from d c join app.d a on 1=1', [[29n, 1n]]);
  rows(client, 'select table_name from user_tables order by 1', [['D']]);
  rows(client, "select owner from all_tables where table_name='D' order by 1", [['APP'], ['CLIENT']]);
  rows(client, 'with dba_users as (select 42 as n from dual) select n from dba_users', [[42n]]);
  for (const sql of [
    'select count(*) from ora_lite_users',
    'select count(*) from "ORA_LITE_USERS"',
    "select count(*) from (('ORA_LITE_USERS'))",
    'with dba_users as (select username from sys.dba_users) select * from dba_users',
    'select * from app.second',
    'select (select id from app.second) from dual',
    'insert into d select id from app.second'
  ]) assert.throws(() => client.execute(sql), { name: 'OracleError' }, sql);
  assert.equal(client.executeMany('update app.d set note=:1 where id=:2', [['public', 1]], { autocommit: true }), 1);
  ora(() => client.execute('update app.d set id=7'), 1031);
  run(client, 'set role none');
  ora(() => client.execute('select * from app.d'), 1031);
  ora(() => client.execute("update app.d set note='hidden' where id=1"), 1031);
  run(client, 'alter session set current_schema=app');
  ora(() => client.execute('select id from second'), 942);
  ora(() => client.execute('create table new_object(id number)'), 1031);
});

test('grant chains, PUBLIC and direct privileges are independently checked and revoked', t => {
  const db = memory(t);
  const system = session(db);
  run(system, 'create user first_grantee identified by AcountTest21 quota unlimited on users',
    'create user last_grantee identified by AcountTest21', 'create role priv_admin',
    'grant create view, create table to first_grantee', 'grant priv_admin to first_grantee with admin option');
  let app = session(db, 'APP');
  run(app, 'create table secrets (id number)', 'insert into secrets values (36)', 'commit',
    'grant select on secrets to first_grantee with grant option', 'grant insert(id) on secrets to PUBLIC');
  const first = session(db, 'FIRST_GRANTEE');
  run(first, 'grant priv_admin to last_grantee', 'grant select on app.secrets to last_grantee',
    'create view permitted as with hidden as (select id from app.secrets) select id from hidden',
    'grant select on permitted to last_grantee');
  let last = session(db, 'LAST_GRANTEE');
  rows(last, 'select id from app.secrets', [[36n]]);
  rows(last, 'select count(*) from first_grantee.permitted', [[1n]]);
  run(last, 'insert into app.secrets(id) values (42)', 'commit');
  app = session(db, 'APP');
  run(app, 'revoke select on secrets from first_grantee', 'revoke insert on secrets from PUBLIC');
  last = session(db, 'LAST_GRANTEE');
  ora(() => last.execute('select id from app.secrets'), 942);
  ora(() => last.execute('select * from first_grantee.permitted'), 1031);
  ora(() => last.execute('insert into app.secrets(id) values (40)'), 1031);
});

test('CASCADE CONSTRAINTS removes only linked keys and DROP USER CASCADE preserves external rows', t => {
  const db = memory(t);
  const admin = session(db);
  run(admin, 'create user owner1 identified by AcountTest21 quota unlimited on users',
    'create user owner2 identified by AcountTest21 quota unlimited on users',
    'grant create table to owner1, owner2');
  let parent = session(db, 'OWNER1');
  run(parent, 'create table parent(id number primary key)', 'insert into parent values(1)', 'commit',
    'grant references on parent to owner2');
  let child = session(db, 'OWNER2');
  run(child, 'create table children (id number primary key, p number constraint fk_p references owner1.parent(id) on delete cascade, q number, constraint fk_q foreign key(q) references owner1.parent(id), constraint positive check (p > 0))',
    'insert into children values(1,1,1)', 'commit');
  parent = session(db, 'OWNER1');
  ora(() => parent.execute('revoke references on parent from owner2'), 1981);
  run(parent, 'revoke references on parent from owner2 cascade constraints', 'grant references on parent to owner2');
  child = session(db, 'OWNER2');
  run(child, 'insert into children values(2,777,999)', 'commit',
    'create table other_children (id number constraint linked references owner1.parent(id))',
    'insert into other_children values(1)', 'commit');
  ora(() => child.execute('insert into children values(3,-1,999)'), 2290);
  const system = session(db);
  run(system, 'drop user owner1 cascade');
  child = session(db, 'OWNER2');
  rows(child, 'select * from children order by id', [[1n, 1n, 1n], [2n, 777n, 999n]]);
  rows(child, 'select id from other_children', [[1n]]);
  run(child, 'insert into other_children values(777)');
  rows(child, 'select constraint_name from user_constraints order by 1',
    child.execute('select constraint_name from user_constraints where constraint_type <> \'R\' order by 1').rows);
});

test('protected dictionary grants cannot be delegated through a definer view without grant option', t => {
  const db = memory(t);
  const sys = session(db, 'SYS');
  run(sys, 'create user inspector identified by AcountTest21',
    'grant create view to inspector', 'grant select on sys.dba_users to inspector');
  const inspector = session(db, 'INSPECTOR');
  rows(inspector, "select username from dba_users where username='SYS'", [['SYS']]);
  run(inspector, 'create view published as with accounts as (select username from dba_users) select username from accounts');
  ora(() => inspector.execute('grant select on published to PUBLIC'), 1720);
  const app = session(db, 'APP');
  ora(() => app.execute('select * from inspector.published'), 942);
  run(session(db, 'SYS'), 'grant select on sys.dba_users to inspector with grant option');
  run(session(db, 'INSPECTOR'), 'grant select on published to PUBLIC');
  rows(session(db, 'APP'), "select username from inspector.published where username='SYS'", [['SYS']]);
});

test('direct ANY privileges, finite quotas, and object grant option remain scoped', t => {
  const db = memory(t);
  const system = session(db);
  run(system, 'create user operator1 identified by AcountTest21 quota 64k on users',
    'create user operator2 identified by AcountTest21', 'create role writer',
    'grant create any table, create table, select any table to operator1',
    'grant writer to operator2', 'alter role writer identified by "Role#Password9"');
  const app = session(db, 'APP');
  run(app, 'create table sample_table(id number)', 'insert into sample_table values(4)', 'commit',
    'grant select on sample_table to operator1 with grant option');
  const first = session(db, 'OPERATOR1');
  run(first, 'create table app.created_by_operator (id number)', 'create table first_tab(id number)',
    'create table second_tab(id number)', 'insert into first_tab values(1)', 'insert into first_tab values(2)', 'commit');
  rows(first, 'select max_bytes from user_ts_quotas', [[65536n]]);
  ora(() => first.execute('insert into second_tab values(1)'), 1536);
  ora(() => first.execute('select username from dba_users'), 942);
  run(first, 'grant all on app.sample_table to operator2');
  const second = session(db, 'OPERATOR2');
  rows(second, 'select id from app.sample_table', [[4n]]);
  ora(() => second.execute('insert into app.sample_table values(5)'), 1031);
  ora(() => second.execute('set role writer'), 1979);
  run(second, 'set role writer identified by "Role#Password9"');
  rows(second, 'select role from session_roles', [['WRITER']]);
});
