import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MAX_DATABASES, startServer } from '../src/server.js';
import { packet, TNS } from '../src/wire.js';

const python = process.env.ORACLE_LITE_TEST_PYTHON;
const execute = promisify(execFile);
const password = 'test-password';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-lite-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'store.db') };
}

async function boot(t, file, options = {}) {
  const errors = [];
  const server = await startServer({ file, password, port: 0, onError: error => errors.push(error), ...options });
  t.after(async () => {
    await server.close();
    assert.deepEqual(errors, []);
  });
  return server;
}

function connectPacket(service = 'ORCLPDB1') {
  const head = Buffer.alloc(66);
  const descriptor = Buffer.from(`(DESCRIPTION=(CONNECT_DATA=(SERVICE_NAME=${service})) (ADDRESS=(PROTOCOL=TCP)))`);
  head.writeUInt16BE(319);
  head.writeUInt16BE(300, 2);
  head.writeUInt16BE(8192, 6);
  head.writeUInt16BE(descriptor.length, 16);
  head.writeUInt16BE(74, 18);
  return packet(TNS.CONNECT, Buffer.concat([head, descriptor]), false);
}

async function connectSocket(port) {
  const socket = net.connect({ host: '127.0.0.1', port });
  socket.on('error', error => {
    if (error.code !== 'ECONNRESET') socket.destroy();
  });
  await once(socket, 'connect');
  return socket;
}

test('fragmented CONNECT and a second socket closing the first mid-handshake', { timeout: 5000 }, async t => {
  const { file } = workspace(t);
  const server = await boot(t, file);
  const first = await connectSocket(server.address.port);
  t.after(() => first.destroy());
  const greeting = connectPacket();
  const response = once(first, 'data');
  first.write(greeting.subarray(0, 3));
  await new Promise(resolve => setImmediate(resolve));
  first.write(greeting.subarray(3));
  assert.equal((await response)[0][4], TNS.ACCEPT);
  const firstClosed = once(first, 'close');
  const second = await connectSocket(server.address.port);
  t.after(() => second.destroy());
  await firstClosed;

  const refused = once(second, 'data');
  second.write(connectPacket('NOPE'));
  const [message] = await refused;
  assert.equal(message[4], TNS.REFUSE);
  assert.match(message.toString('ascii', 12), /ERR=12514/);
});

test('malformed packet closes its connection and the next connection can negotiate', { timeout: 5000 }, async t => {
  const { file } = workspace(t);
  const server = await boot(t, file);
  const bad = await connectSocket(server.address.port);
  t.after(() => bad.destroy());
  const closed = once(bad, 'close');
  bad.write(Buffer.alloc(8));
  await closed;
  const valid = await connectSocket(server.address.port);
  t.after(() => valid.destroy());
  const accepted = once(valid, 'data');
  valid.write(connectPacket());
  assert.equal((await accepted)[0][4], TNS.ACCEPT);
  const badType = once(valid, 'close');
  valid.write(packet(TNS.DATA, Buffer.from([99])));
  await badType;
});

test('invalid configuration, listen error and idempotent shutdown', { timeout: 5000 }, async t => {
  const { dir, file } = workspace(t);
  await assert.rejects(() => startServer({file, port: 0}), /password/);
  await assert.rejects(() => startServer({file, port: 0, password, user: 'a b'}), /user or service/);
  assert.deepEqual(readdirSync(dir), []);
  const server = await boot(t, file);
  await assert.rejects(() => startServer({ file: join(dir, 'second.db'), password, port: server.address.port }), { code: 'EADDRINUSE' });
  const close = server.close();
  assert.equal(server.close(), close);
  await close;
});

test('shared listener bounds pending handshakes and rejects overlapping database identities', { timeout: 8000 }, async t => {
  const { dir, file } = workspace(t);
  const additional = { file: join(dir, 'second.db'), service: 'ROOM2', password };
  await assert.rejects(startServer({ file, password, port: 0, databases: [{ ...additional, service: 'orclpdb1' }] }), /Duplicate/);
  await assert.rejects(startServer({ file, password, port: 0, databases: [{ ...additional, file }] }), /separate database file/);
  await assert.rejects(startServer({ file, password, port: 0, databases: Array(MAX_DATABASES).fill(additional) }), /at most 32/);
  assert.deepEqual(readdirSync(dir), []);
  const server = await boot(t, file, { databases: [additional] });
  const sockets = [];
  t.after(() => sockets.forEach(socket => socket.destroy()));
  for (let i = 0; i < 32; i++) sockets.push(await connectSocket(server.address.port));
  const overflow = net.connect(server.address.port, '127.0.0.1');
  await once(overflow, 'close');
  const reply = once(sockets[0], 'data');
  sockets[0].write(connectPacket('room2'));
  assert.equal((await reply)[0][4], TNS.ACCEPT);
});

test('the CLI reads environment settings and exits cleanly on SIGTERM', {
  timeout: 5000,
  skip: process.platform === 'win32' && 'POSIX signal semantics'
}, async t => {
  const { dir, file } = workspace(t);
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const config = { ORACLE_LITE_FILE: file, ORACLE_LITE_HOST: '127.0.0.1', ORACLE_LITE_PORT: '0',
    ORACLE_LITE_USER: 'DEV', ORACLE_LITE_SERVICE: 'DEVPDB', ORACLE_LITE_PASSWORD: password };
  const child = spawn(process.execPath, [main], { env: { ...process.env, ...config }, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  const ready = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString()),
    exited.then(([code]) => `early exit ${code}`)
  ]);
  const port = /listening at 127\.0\.0\.1:(\d+)\/DEVPDB/.exec(ready)?.[1];
  assert.ok(port, ready);
  const socket = await connectSocket(Number(port));
  t.after(() => socket.destroy());
  const accepted = once(socket, 'data');
  socket.write(connectPacket('DEVPDB'));
  assert.equal((await accepted)[0][4], TNS.ACCEPT);
  assert.equal(child.kill('SIGTERM'), true);
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(readdirSync(dir), ['store.db']);
});

test('real python-oracledb Thin interoperability and committed data after restart', {
  timeout: 25000,
  skip: !python && 'Set ORACLE_LITE_TEST_PYTHON to a Python interpreter with oracledb installed'
}, async t => {
  const { dir, file } = workspace(t);
  const script = fileURLToPath(new URL('./thin_client.py', import.meta.url));
  const first = await boot(t, file);
  const run = async (scenario, server) => {
    const { stdout, stderr } = await execute(python, [script, scenario, String(server.address.port)], { timeout: 10000 });
    t.diagnostic(stdout.trim());
    assert.equal(stderr, '');
  };
  await run('round_trip', first);
  await first.close();
  assert.deepEqual(readdirSync(dir), ['store.db']);
  const second = await boot(t, file);
  await run('restarted', second);
});

test('Oracle 21c SQL behavior corpus over the Thin wire protocol', {
  timeout: 60000,
  skip: !python && 'Set ORACLE_LITE_TEST_PYTHON to a Python interpreter with oracledb installed'
}, async t => {
  const { file } = workspace(t);
  const server = await boot(t, file);
  const script = fileURLToPath(new URL('./parity_client.py', import.meta.url));
  const report = process.env.ORACLE_LITE_PARITY_REPORT ? ['--report'] : [];
  try {
    const { stdout, stderr } = await execute(python, [script, String(server.address.port), ...report], {
      timeout: 50000
    });
    t.diagnostic(stdout.trim());
    assert.equal(stderr, '');
  } catch (error) {
    if (!('stdout' in error)) throw error;
    for (const output of [error.stdout, error.stderr]) {
      if (output?.trim()) t.diagnostic(output.trim());
    }
    assert.fail(`Oracle comparison exited with ${error.code ?? error.signal ?? 'an error'}`);
  }
});

test('OCI startup reports a missing interpreter without opening a database', async t => {
  const { dir, file } = workspace(t);
  await assert.rejects(() => startServer({
    file, password, port: 0, oci: { python: join(dir, 'no-python'), port: 0 }
  }), /OCI listener could not load its Python adapter/);
  assert.deepEqual(readdirSync(dir), []);
});

const ociPython = process.env.ORACLE_LITE_TEST_OCI_PYTHON;
for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`isolated databases share a ${label} listener and replace only an authenticated service session`, {
    timeout: 25000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { dir, file } = workspace(t);
    const server = await boot(t, file, {
      databases: [{ file: join(dir, 'second.db'), service: 'ROOM2', password: 'other-password' }],
      oci: native ? { python: interpreter, port: 0 } : undefined
    });
    const port = (native ? server.ociAddress : server.address).port;
    const { stderr } = await execute(interpreter, ['-c', `
import oracledb, sys
if sys.argv[1] == 'OCI':
    oracledb.init_oracle_client()
def connect(service, password):
    return oracledb.connect(user='APP', password=password, stmtcachesize=0,
                            dsn=f'127.0.0.1:{sys.argv[2]}/{service}')
def bad_login(service, password, code):
    try:
        connect(service, password)
    except oracledb.Error as exc:
        assert code in str(exc), exc
    else:
        raise AssertionError('unexpected successful login')
def rows(c):
    return c.cursor().execute('SELECT n FROM lesson ORDER BY n').fetchall()

with connect('ORCLPDB1', 'test-password') as first, connect('room2', 'other-password') as second:
    for c, value in [(first, 10), (second, 20)]:
        cur = c.cursor()
        cur.execute('CREATE TABLE lesson (n NUMBER)')
        cur.execute('INSERT INTO lesson VALUES (:1)', [value])
        c.commit()
    bad_login('ROOM2', 'test-password', 'ORA-01017')
    bad_login('unknown', 'test-password', 'ORA-12514' if sys.argv[1] == 'OCI' else 'DPY-6001')
    assert rows(first) == [(10,)]
    assert rows(second) == [(20,)]
    first.cursor().execute('INSERT INTO lesson VALUES (11)')
    with connect('ORCLPDB1', 'test-password') as replacement:
        assert rows(replacement) == [(10,)]
        assert rows(second) == [(20,)]
        try:
            first.ping()
        except oracledb.Error:
            pass
        else:
            raise AssertionError('old connection survived')
`, label, String(port)], { timeout: 20000 });
    assert.equal(stderr, '');
  });
}

test('real Oracle Instant Client interoperability and eviction across the OCI and Thin listeners', {
  timeout: 55000,
  skip: !ociPython && 'Set ORACLE_LITE_TEST_OCI_PYTHON and make Oracle Instant Client available'
}, async t => {
  const { dir, file } = workspace(t);
  const server = await boot(t, file, { oci: { python: ociPython, port: 0 } });
  const script = fileURLToPath(new URL('./oci_client.py', import.meta.url));
  const { stdout, stderr } = await execute(ociPython, [script, 'thick',
    String(server.address.port), String(server.ociAddress.port)
  ], { timeout: 50000 });
  assert.equal(stderr, '');
  t.diagnostic(stdout.trim());
  await server.close();
  assert.deepEqual(readdirSync(dir), ['store.db']);
});

const ociHome = process.env.ORACLE_LITE_TEST_OCI_HOME;
test('Oracle OCI describes, executes and reparses a statement on the same handle', {
  timeout: 26000,
  skip: !(ociPython && ociHome) && 'Set ORACLE_LITE_TEST_OCI_PYTHON and ORACLE_LITE_TEST_OCI_HOME'
}, async t => {
  const { dir, file } = workspace(t);
  const source = fileURLToPath(new URL('./oci_describe.c', import.meta.url));
  const client = join(dir, 'oci-describe');
  const libraryPath = [ociHome, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  const env = { ...process.env, LD_LIBRARY_PATH: libraryPath };
  await execute('cc', ['-std=c17', '-Wall', '-Wextra', '-Werror', '-I', join(ociHome, 'sdk', 'include'),
    source, '-L', ociHome, '-lclntsh', '-Xlinker', '-rpath-link', '-Xlinker', libraryPath, '-o', client
  ], { timeout: 5000, env });
  const server = await boot(t, file, { oci: { python: ociPython, port: 0 } });
  const { stdout, stderr } = await execute(client, [String(server.ociAddress.port)], { timeout: 10000, env });
  assert.equal(stderr, '');
  t.diagnostic(stdout.trim());
});

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`Oracle account and privilege behavior over ${label}`, {
    timeout: 75000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const systemPassword = 'IntegrationSystem21';
    const sysPassword = 'IntegrationSys21';
    const server = await boot(t, file, { systemPassword, sysPassword,
      oci: native ? { python: interpreter, port: 0 } : undefined });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./security_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 65000,
        env: { ...process.env, OLT_SECURITY_SYSTEM_PASSWORD: systemPassword, OLT_SECURITY_SYS_PASSWORD: sysPassword }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`Exact NUMBER, synonym and CTAS behavior over ${label}`, {
    timeout: 55000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const systemPassword = 'IntegrationSystem21';
    const server = await boot(t, file, {
      systemPassword, oci: native ? { python: interpreter, port: 0 } : undefined
    });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./storage_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 45000,
        env: { ...process.env, OLT_STORAGE_PASSWORD: password, OLT_STORAGE_SYSTEM_PASSWORD: systemPassword }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`Sequence and identity behavior over ${label}`, {
    timeout: 55000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const systemPassword = 'IntegrationSystem21';
    const server = await boot(t, file, {
      systemPassword, oci: native ? { python: interpreter, port: 0 } : undefined
    });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./sequences_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 45000,
        env: { ...process.env, OLT_SEQUENCE_PASSWORD: password, OLT_SEQUENCE_SYSTEM_PASSWORD: systemPassword }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`Compound DML and transaction behavior over ${label}`, {
    timeout: 55000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const systemPassword = 'IntegrationSystem21';
    const server = await boot(t, file, {
      systemPassword, oci: native ? { python: interpreter, port: 0 } : undefined
    });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./compound_dml_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 45000,
        env: { ...process.env, OLT_COMPOUND_PASSWORD: password, OLT_COMPOUND_SYSTEM_PASSWORD: systemPassword }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`Standalone PL/SQL over ${label}`, {
    timeout: 55000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const systemPassword = 'IntegrationSystem21';
    const server = await boot(t, file, {
      systemPassword, oci: native ? { python: interpreter, port: 0 } : undefined
    });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./plsql_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 45000,
        env: { ...process.env, OLT_PLSQL_PASSWORD: password, OLT_PLSQL_SYSTEM_PASSWORD: systemPassword }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`LOB storage and reads over ${label}`, {
    timeout: 55000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const server = await boot(t, file, { oci: native ? { python: interpreter, port: 0 } : undefined });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./lob_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 45000,
        env: { ...process.env, OLT_LOB_PASSWORD: password }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}

for (const [label, interpreter, native] of [['Thin', python, false], ['OCI', ociPython, true]]) {
  test(`Triggers, materialized views and timestamps over ${label}`, {
    timeout: 55000,
    skip: !interpreter && `Configure the ${label} integration interpreter`
  }, async t => {
    const { file } = workspace(t);
    const server = await boot(t, file, { oci: native ? { python: interpreter, port: 0 } : undefined });
    const port = (native ? server.ociAddress : server.address).port;
    const script = fileURLToPath(new URL('./schema_features_client.py', import.meta.url));
    const { stdout, stderr } = await execute(interpreter,
      [script, `127.0.0.1:${port}/ORCLPDB1`, ...(native ? ['--thick'] : [])], {
        timeout: 45000,
        env: { ...process.env, OLT_SCHEMA_FEATURES_PASSWORD: password }
      });
    assert.equal(stderr, '');
    t.diagnostic(stdout.trim());
  });
}
