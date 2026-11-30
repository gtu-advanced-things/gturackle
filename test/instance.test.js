import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { Database } from '../src/database.js';
import { OracleError } from '../src/errors.js';
import { startServer } from '../src/server.js';

const code = number => error => error instanceof OracleError && error.number === number;
const open = (database, user = 'APP', sysdba = false) => database.openSession({ user, sysdba, service: 'ORCLPDB1', id: 1 });
const value = session => session.execute("SELECT value FROM v$parameter WHERE name='open_cursors'").rows[0][0];

function store(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gturackle-instance-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, file: join(directory, 'oracle.db') };
}

test('case-distinct relations remain usable when opening and modifying a legacy database', t => {
  const { directory, file } = store(t);
  const previous = new DatabaseSync(file);
  previous.exec(`CREATE TABLE "Cards"(ID NUMBER PRIMARY KEY);
    INSERT INTO "Cards" VALUES (10);
    CREATE VIEW "V$INSTANCE" AS SELECT ID FROM "Cards";`);
  previous.close();

  const database = new Database(file);
  try {
    const app = open(database);
    app.execute('CREATE TABLE cards (id NUMBER PRIMARY KEY)');
    app.execute('CREATE TABLE "cards" (id NUMBER PRIMARY KEY)');
    app.execute('CREATE TABLE audit_row (id NUMBER REFERENCES "Cards"(id))');
    app.execute('INSERT INTO audit_row VALUES (10)');
    app.execute('INSERT INTO cards VALUES (20)');
    app.execute('INSERT INTO "cards" VALUES (30)');
    assert.deepEqual(app.execute('SELECT ID FROM v$instance').rows, [[10n]]);
    assert.throws(() => app.execute('INSERT INTO audit_row VALUES (20)'), code(2291));
    app.execute('ALTER TABLE "Cards" RENAME TO "OldCards"');
    assert.deepEqual(app.execute('SELECT ID FROM v$instance').rows, [[10n]]);
    app.execute('INSERT INTO audit_row VALUES (10)');
    assert.throws(() => app.execute('INSERT INTO audit_row VALUES (30)'), code(2291));
    app.execute('DROP TABLE audit_row PURGE');
    app.execute('DROP VIEW v$instance');
    app.execute('DROP TABLE "OldCards" PURGE');
  } finally {
    database.close();
  }
  const reopened = new Database(file);
  try {
    const app = open(reopened);
    assert.deepEqual(app.execute('SELECT id FROM cards').rows, [[20n]]);
    assert.deepEqual(app.execute('SELECT id FROM "cards"').rows, [[30n]]);
    assert.throws(() => app.execute('SELECT id FROM "Cards"'), code(942));
    assert.throws(() => app.execute('SELECT logins FROM sys.v$instance'), code(942));
    assert.deepEqual(open(reopened, 'SYS', true).execute('SELECT logins FROM sys.v$instance').rows, [['ALLOWED']]);
  } finally {
    reopened.close();
  }
  assert.deepEqual(readdirSync(directory), ['oracle.db']);
});

test('ALTER SYSTEM separates runtime changes from persistent settings without committing DML', t => {
  const { directory, file } = store(t);
  const database = new Database(file);
  try {
    const admin = open(database, 'SYSTEM');
    assert.equal(value(admin), '300');
    admin.execute('CREATE TABLE progress_log(id NUMBER)');
    admin.execute('INSERT INTO progress_log VALUES (5)');
    admin.execute('ALTER SYSTEM SET OPEN_CURSORS=47 SCOPE=MEMORY');
    admin.execute("ALTER SYSTEM SET OPEN_CURSORS=53 COMMENT='next boot' SCOPE=SPFILE SID='*'");
    admin.execute('ALTER SYSTEM CHECKPOINT LOCAL');
    assert.equal(value(admin), '47');
    admin.execute('ROLLBACK');
    assert.equal(value(admin), '47');
    assert.deepEqual(admin.execute('SELECT * FROM progress_log').rows, []);
    assert.throws(() => admin.execute('ALTER SYSTEM SET OPEN_CURSORS=-1'), code(2017));
    assert.throws(() => admin.execute('ALTER SYSTEM SET OPEN_CURSORS=65536'), code(68));
    assert.throws(() => admin.execute('ALTER SYSTEM SET OPEN_CURSORS=48 SCOPE=WRONG'), code(922));
    assert.throws(() => admin.execute('ALTER SYSTEM SET MADE_UP=1'), code(2065));
    admin.execute('ALTER SYSTEM SET OPEN_CURSORS=48 SCOPE=BOTH', [], { parseOnly: true });
    assert.equal(value(admin), '47');
  } finally {
    database.close();
  }
  const reopened = new Database(file);
  try {
    const admin = open(reopened, 'SYSTEM');
    assert.equal(value(admin), '53');
    admin.execute('ALTER SYSTEM RESET OPEN_CURSORS SCOPE=BOTH');
    assert.equal(value(admin), '300');
    assert.throws(() => admin.execute('ALTER SYSTEM RESET OPEN_CURSORS SCOPE=SPFILE'), code(32010));
  } finally {
    reopened.close();
  }
  assert.deepEqual(readdirSync(directory), ['oracle.db']);
});

test('restricted sessions require the relevant privilege and allow SYSDBA', t => {
  const database = new Database(':memory:');
  t.after(() => database.close());
  database.security.configure({ password: 'app-test-password', systemPassword: 'system-test-password' });
  const app = open(database);
  assert.throws(() => app.execute('ALTER SYSTEM ENABLE RESTRICTED SESSION'), code(1031));
  assert.throws(() => app.execute('SELECT logins FROM v$instance'), code(942));

  const admin = open(database, 'SYSTEM');
  admin.execute('ALTER SYSTEM ENABLE RESTRICTED SESSION');
  assert.deepEqual(admin.execute('SELECT logins FROM v$instance').rows, [['RESTRICTED']]);
  assert.throws(() => database.security.logon('APP', false), code(1035));
  assert.equal(database.security.logon('SYSTEM', false).user, 'SYSTEM');
  assert.equal(database.security.logon('SYS', true).sysdba, true);
  admin.execute('GRANT RESTRICTED SESSION TO APP');
  assert.equal(database.security.logon('APP', false).user, 'APP');
  admin.execute('REVOKE RESTRICTED SESSION FROM APP');
  admin.execute('ALTER SYSTEM DISABLE RESTRICTED SESSION');
  assert.equal(database.security.logon('APP', false).user, 'APP');
});

const python = process.env.ORACLE_LITE_TEST_PYTHON;
test('Oracle Thin observes cursor limits and restricted logons', {
  skip: !python && 'Set ORACLE_LITE_TEST_PYTHON to enable the Thin client',
  timeout: 15000
}, async t => {
  const { file } = store(t);
  const server = await startServer({ file, port: 0, password: 'app-test-password', systemPassword: 'system-test-password' });
  try {
    const script = `
import sys
import oracledb

def connect(user, password):
    return oracledb.connect(user=user, password=password, dsn=f"127.0.0.1:{sys.argv[1]}/ORCLPDB1", stmtcachesize=0)

def rejects(code, run):
    try:
        run()
    except oracledb.DatabaseError as error:
        assert error.args[0].code == code, error
    else:
        raise AssertionError(f"expected ORA-{code:05}")

with connect("SYSTEM", "system-test-password") as admin:
    with admin.cursor() as control:
        control.execute("ALTER SYSTEM SET OPEN_CURSORS=1 SCOPE=MEMORY")
        control.execute("ALTER SYSTEM ENABLE RESTRICTED SESSION")
    with admin.cursor() as first, admin.cursor() as second:
        first.execute("SELECT value FROM v$parameter WHERE name='open_cursors'")
        assert first.fetchone() == ("1",)
        rejects(1000, lambda: second.execute("SELECT 1 FROM dual"))
    with admin.cursor() as again:
        again.execute("SELECT logins FROM v$instance")
        assert again.fetchone() == ("RESTRICTED",)

rejects(1035, lambda: connect("APP", "app-test-password"))
with connect("SYSTEM", "system-test-password") as admin, admin.cursor() as cursor:
    cursor.execute("ALTER SYSTEM DISABLE RESTRICTED SESSION")
    cursor.execute("ALTER SYSTEM RESET OPEN_CURSORS SCOPE=MEMORY")
with connect("APP", "app-test-password") as student, student.cursor() as cursor:
    cursor.execute("SELECT 1 FROM dual")
    assert cursor.fetchone() == (1,)
`;
    await promisify(execFile)(python, ['-c', script, String(server.address.port)], { timeout: 12000 });
  } finally {
    await server.close();
  }
});
