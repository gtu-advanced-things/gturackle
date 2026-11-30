import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Database } from '../src/database.js';

const info = { user: 'APP', service: 'ORCLPDB1', id: 1 };

test('abrupt process termination preserves the last commit', {
  timeout: 5000,
  skip: process.platform === 'win32' && 'POSIX signal semantics'
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-recovery-'));
  const file = join(dir, 'recovery.db');
  const databaseModule = new URL('../src/database.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { Database } from ${JSON.stringify(databaseModule)};
    const db = new Database(process.argv[1]);
    const session = db.openSession(${JSON.stringify(info)});
    session.execute('CREATE TABLE ledger (id NUMBER PRIMARY KEY, details VARCHAR2(4000))');
    session.execute("INSERT INTO ledger VALUES (1, 'initial')");
    session.commit();
    session.execute("UPDATE ledger SET details='discarded' WHERE id=1");
    session.executeMany('INSERT INTO ledger VALUES (:1,:2)',
      Array.from({ length: 1000 }, (_, i) => [i + 2, 'x'.repeat(4000)]), {});
    console.log('pending');
    setInterval(() => {}, 1000);
  `, file], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const exited = once(child, 'exit');
  const ready = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString().trim()),
    exited.then(([code]) => `early exit ${code}`)
  ]);
  assert.equal(ready, 'pending');
  assert.equal(child.kill('SIGKILL'), true);
  assert.deepEqual(await exited, [null, 'SIGKILL']);

  const db = new Database(file);
  try {
    const session = db.openSession(info);
    assert.deepEqual(session.execute('SELECT id, details FROM ledger').rows, [[1n, 'initial']]);
  } finally {
    db.close();
  }
  assert.deepEqual(readdirSync(dir), ['recovery.db']);
});

test('a crash rolls back identity rows and never reissues their reserved values', {
  timeout: 5000,
  skip: process.platform === 'win32' && 'POSIX signal semantics'
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-sequence-recovery-'));
  const file = join(dir, 'recovery.db');
  const databaseModule = new URL('../src/database.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { Database } from ${JSON.stringify(databaseModule)};
    const db = new Database(process.argv[1]);
    const session = db.openSession(${JSON.stringify(info)});
    session.execute('CREATE TABLE ledger (id NUMBER GENERATED AS IDENTITY (NOCACHE), note VARCHAR2(20))');
    session.execute('CREATE SEQUENCE checkout START WITH 40 NOCACHE');
    session.execute("INSERT INTO ledger (note) VALUES ('kept')");
    session.commit();
    session.execute("INSERT INTO ledger (note) VALUES ('uncommitted')");
    const next = session.execute('SELECT checkout.NEXTVAL FROM dual').rows[0][0];
    console.log(String(next));
    setInterval(() => {}, 1000);
  `, file], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const exited = once(child, 'exit');
  const ready = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString().trim()),
    exited.then(([code]) => `early exit ${code}`)
  ]);
  assert.equal(ready, '40');
  assert.equal(child.kill('SIGKILL'), true);
  assert.deepEqual(await exited, [null, 'SIGKILL']);

  const db = new Database(file);
  try {
    const session = db.openSession(info);
    assert.deepEqual(session.execute('SELECT * FROM ledger').rows, [[1n, 'kept']]);
    assert.throws(() => session.execute('SELECT checkout.CURRVAL FROM dual'), { number: 8002 });
    assert.ok(session.execute('SELECT checkout.NEXTVAL FROM dual').rows[0][0] > 40n);
    session.execute("INSERT INTO ledger (note) VALUES ('recovered')");
    const recovered = session.execute("SELECT id FROM ledger WHERE note='recovered'").rows[0][0];
    assert.ok(recovered > 2n);
    session.commit();
  } finally {
    db.close();
  }
  assert.deepEqual(readdirSync(dir), ['recovery.db']);
});
