import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function environment(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gturackle-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const args = [cli, '--data-dir', join(directory, 'classroom data')];
  const run = (options, input) => {
    const env = { ...process.env, XDG_CONFIG_HOME: join(directory, 'login settings') };
    const result = spawnSync(process.execPath, [...args, ...options], { input, encoding: 'utf8', timeout: 12000, env });
    if (result.error) throw result.error;
    return result;
  };
  const succeeds = (options, input) => {
    const result = run(options, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const sql = source => succeeds(['sql', '-'], source);
  const script = (name, text) => {
    const file = join(directory, name);
    writeFileSync(file, text);
    return file;
  };
  return { args, run, succeeds, sql, script };
}

test('CLI initialization and reset replay the saved SQL and discard classroom changes', t => {
  const { run, succeeds, sql, script } = environment(t);
  const source = `-- semicolons ; and slashes /
CREATE TABLE class_list (id NUMBER PRIMARY KEY, name VARCHAR2(60));
INSERT INTO class_list VALUES (1, q'[ნინა; /]');
CREATE OR REPLACE FUNCTION doubled(n NUMBER) RETURN NUMBER AS
BEGIN
  RETURN n * 2;
END;
/
BEGIN UPDATE class_list SET id=doubled(id); END;
/
`.replaceAll('\n', '\r\n');
  const seed = script('classroom seed.sql', Buffer.from('\uFEFF' + source, 'utf16le'));
  succeeds(['init', '--seed', seed]);
  const password = succeeds(['credentials']).trim();
  assert.match(password, /^[\w-]{32}$/);
  assert.match(succeeds(['status']), /Seed: classroom seed.sql \(APP\)/);
  assert.match(sql('SELECT id,name FROM class_list;'), /2\tნინა; \//);
  sql("INSERT INTO class_list VALUES (9, 'new row');");
  rmSync(seed);
  assert.match(run(['reset']).stderr, /Pass --yes/);
  assert.match(sql('SELECT count(*) AS n FROM class_list;'), /N\n2/);
  succeeds(['reset', '--yes']);
  assert.match(sql('SELECT id,name FROM class_list;'), /2\tნინა; \//);
  assert.match(sql('SELECT count(*) AS n FROM class_list;'), /N\n1/);
  assert.equal(succeeds(['credentials']).trim(), password);
  succeeds(['reset', '--no-seed', '-y']);
  assert.match(succeeds(['status']), /Seed: none/);
  assert.match(run(['sql', '-'], 'SELECT * FROM class_list;').stderr, /ORA-00942/);
  assert.match(sql('SELECT dummy FROM dual;'), /DUMMY\nX/);
});

test('CLI reset preserves the active database when a replacement seed fails', t => {
  const { run, succeeds, sql, script } = environment(t);
  const original = script('original.sql', "CREATE TABLE scores (id NUMBER);\nINSERT INTO scores VALUES (3);");
  succeeds(['init', '--seed', original]);
  sql('INSERT INTO scores VALUES (4);');
  const replacement = script('broken.sql', "CREATE TABLE scores (id NUMBER);\n\nINSERT INTO absent VALUES (7);");
  const failure = run(['reset', '--seed', replacement, '--yes']);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /broken\.sql:3: ORA-00942/);
  assert.match(sql('SELECT id FROM scores ORDER BY id;'), /ID\n3\n4/);
  assert.match(succeeds(['status']), /Seed: original.sql \(APP\)/);

  const admin = script('admin.sql', "CREATE USER demo NO AUTHENTICATION;\nGRANT CREATE SESSION TO demo;");
  succeeds(['reset', '--seed', admin, '--seed-as', 'SYSTEM', '--yes']);
  assert.match(sql("SELECT username FROM all_users WHERE username='DEMO';"), /USERNAME\nDEMO/);
  assert.match(succeeds(['status']), /Seed: admin.sql \(SYSTEM\)/);
  succeeds(['reset', '--yes']);
  assert.match(sql("SELECT username FROM all_users WHERE username='DEMO';"), /USERNAME\nDEMO/);
});

test('CLI excludes concurrent writes while serving and releases its lock when killed', { timeout: 20000 }, async t => {
  const { args, run, succeeds, script, sql } = environment(t);
  const source = script('first.sql', 'CREATE TABLE first_run (id NUMBER); INSERT INTO first_run VALUES (7);');
  const service = spawn(process.execPath, [...args, 'start', '--foreground', '--no-autostart', '--seed', source, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const finished = once(service, 'exit');
  t.after(async () => {
    if (service.exitCode === null && service.signalCode === null) service.kill('SIGKILL');
    await finished;
  });
  let stdout = '';
  let stderr = '';
  service.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const endpoint = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${stderr}`)), 5000);
    service.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      const match = /listening at (127\.0\.0\.1:[0-9]+\/ORCLPDB1)/.exec(stdout);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    service.once('exit', () => {
      clearTimeout(timeout);
      reject(new Error(`Server exited: ${stderr}`));
    });
  });
  assert.match(succeeds(['status']), /State: in use/);
  assert.match(run(['reset', '--yes']).stderr, /Database is in use/);
  assert.match(run(['sql', '-'], 'SELECT * FROM dual;').stderr, /Database is in use/);

  const python = process.env.ORACLE_LITE_TEST_PYTHON;
  if (python) {
    execFileSync(python, ['-c', `import os, oracledb
with oracledb.connect(user="APP", password=os.environ["GTURACKLE_TEST_CREDENTIAL"], dsn=os.environ["GTURACKLE_TEST_DSN"]) as c:
    assert c.cursor().execute("SELECT id FROM first_run").fetchall() == [(7,)]
`], { timeout: 6000, env: { ...process.env, GTURACKLE_TEST_DSN: endpoint, GTURACKLE_TEST_CREDENTIAL: succeeds(['credentials']).trim() } });
  }
  service.kill('SIGKILL');
  await finished;
  assert.match(succeeds(['status']), /State: ready, stopped/);
  succeeds(['reset', '--yes']);
  assert.match(sql('SELECT id FROM first_run;'), /ID\n7/);
});

test('start detaches by default, manages login autostart, and stops cleanly', { timeout: 30000 }, t => {
  const { run, succeeds, script, sql } = environment(t);
  const file = script('start.sql', 'CREATE TABLE demo (id NUMBER); INSERT INTO demo VALUES (8);');
  try {
    const output = succeeds(['start', '--autostart', '--seed', file, '--port', '0']);
    const endpoint = /127\.0\.0\.1:\d+\/ORCLPDB1/.exec(output)?.[0];
    assert.ok(endpoint, output);
    assert.match(output, /Background log:/);
    assert.match(succeeds(['autostart', 'status']), /enabled/);
    assert.ok(succeeds(['status']).includes(endpoint));
    assert.match(run(['start', '--port', '0']).stderr, /Database is in use/);
    assert.match(succeeds(['stop']), /Database server stopped/);
    assert.match(succeeds(['stop']), /already stopped/);
    assert.match(sql('SELECT id FROM demo;'), /ID\n8/);
    succeeds(['start', '--no-autostart', '--port', '0']);
    assert.match(succeeds(['autostart', 'status']), /enabled/);
    succeeds(['stop']);
    assert.match(succeeds(['autostart', 'off']), /disabled/);
    succeeds(['start', '--port', '0']);
    assert.match(succeeds(['autostart', 'status']), /disabled/);
    succeeds(['stop']);
  } finally {
    run(['stop']);
    run(['autostart', 'off']);
  }
});
