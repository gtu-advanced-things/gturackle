import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { credentials, databaseNames, lockStore, service, storePaths } from './cli-store.js';
import { startServer } from './server.js';

const workerFile = fileURLToPath(new URL('./cli-worker.js', import.meta.url));
const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
const startupTimeout = 30000;
const shutdownTimeout = 5000;
const logSize = 1024 * 1024;
const logHistory = 3;

export function runningServer(paths) {
  try {
    const state = JSON.parse(readFileSync(paths.runtime, 'utf8'));
    if (!/^[a-f0-9]{32}$/.test(state.token) || (state.endpoint !== null && typeof state.endpoint !== 'string')) {
      throw new Error('Invalid local server state.');
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const stopFile = (paths, token) => join(paths.root, 'stop-' + token);

export async function stopLocalServer(paths) {
  if (!existsSync(paths.root)) return false;
  const release = lockStore(paths);
  if (release) {
    try {
      rmSync(paths.runtime, { force: true });
    } finally {
      release();
    }
    return false;
  }
  const state = runningServer(paths);
  if (!state) throw new Error('Database is busy. Wait for the current operation to finish.');
  const request = stopFile(paths, state.token);
  writeFileSync(request, '', { flag: 'a', mode: 0o600 });
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const current = runningServer(paths);
      if (current && current.token !== state.token) return true;
      const unlock = lockStore(paths);
      if (unlock) {
        unlock();
        return true;
      }
      await delay(100);
    }
  } finally {
    if (runningServer(paths)?.token !== state.token) rmSync(request, { force: true });
  }
  throw new Error('Stop requested. The server is still busy.');
}

export async function listenLocal(root, host, port, signal, ready) {
  const onDatabaseError = (name, error) => console.error(`Service ${name} unavailable: ${error.message}`);
  const configs = [];
  for (const name of databaseNames(root)) {
    const paths = storePaths(root, name);
    try {
      configs.push({ file: paths.file, service: name, ...credentials(paths) });
    } catch (error) {
      if (name === service) throw error;
      onDatabaseError(name, error);
    }
  }
  const [primary, ...databases] = configs;
  let failed;
  const failure = new Promise(resolve => { failed = resolve; });
  const server = await startServer({ ...primary, databases, host, port, onListenerError: failed, onDatabaseError });
  try {
    const address = server.address.address.includes(':') ? `[${server.address.address}]` : server.address.address;
    if (signal.aborted) return;
    ready(`${address}:${server.address.port}/${service}`, server.address.port, server.services);
    const stop = new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    const error = await Promise.race([stop, failure]);
    if (error) throw error;
  } finally {
    await server.close();
  }
}

async function manage(paths, run) {
  const token = randomBytes(16).toString('hex');
  const staged = join(paths.root, 'server-' + token + '.json');
  const request = stopFile(paths, token);
  const controller = new AbortController();
  const stop = () => controller.abort();
  const persist = (endpoint, workerPid, state, services = []) => {
    const runtime = { token, endpoint, supervisorPid: process.pid, workerPid, state, services };
    writeFileSync(staged, JSON.stringify(runtime), { mode: 0o600 });
    renameSync(staged, paths.runtime);
  };
  for (const signal of signals) process.once(signal, stop);
  const poll = setInterval(() => { if (existsSync(request)) stop(); }, 100);
  try {
    persist(null, null, 'starting');
    await run(controller.signal, persist);
  } finally {
    clearInterval(poll);
    for (const signal of signals) process.off(signal, stop);
    for (const file of [staged, paths.runtime, request]) rmSync(file, { force: true });
  }
}

export function serveLocal(paths, address, port, ready) {
  return manage(paths, (signal, persist) => listenLocal(paths.root, address, port, signal, (endpoint, _port, services) => {
    persist(endpoint, process.pid, 'running', services);
    ready(endpoint);
  }));
}

function rotatingLog(file) {
  let size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  return data => {
    const chunk = Buffer.from(data);
    try {
      for (let offset = 0; offset < chunk.length;) {
        if (size >= logSize) {
          rmSync(file + '.' + logHistory, { force: true });
          for (let number = logHistory - 1; number >= 0; number--) {
            const previous = number ? file + '.' + number : file;
            if (existsSync(previous)) renameSync(previous, file + '.' + (number + 1));
          }
          size = 0;
        }
        const count = Math.min(chunk.length - offset, logSize - size);
        appendFileSync(file, chunk.subarray(offset, offset + count), { mode: 0o600 });
        offset += count;
        size += count;
      }
    } catch (error) {
      // A full disk or unavailable log directory must not terminate the listener.
      console.error(error.message);
    }
  };
}

function workerRun(paths, address, port, signal, log, ready) {
  const child = spawn(process.execPath, [workerFile, paths.root, address, String(port)], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  return new Promise((resolve, reject) => {
    let startupError;
    let killTimer;
    const stop = () => {
      // Disconnect propagates even if the supervisor itself is killed.
      if (child.connected) child.disconnect();
      killTimer ??= setTimeout(() => child.kill('SIGKILL'), shutdownTimeout);
    };
    const startup = setTimeout(() => {
      startupError = new Error('Database worker startup timed out.');
      stop();
    }, startupTimeout);
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', error => {
      startupError = error;
      if (!child.pid) finish();
    });
    child.on('message', message => {
      if (message.error) startupError = new Error(message.error);
      if (!message.endpoint || signal.aborted) return;
      clearTimeout(startup);
      try {
        ready(message.endpoint, message.port, child.pid, message.services);
      } catch (error) {
        startupError = error;
        stop();
      }
    });
    child.once('exit', finish);
    function finish(code, cause) {
      signal.removeEventListener('abort', stop);
      clearTimeout(startup);
      clearTimeout(killTimer);
      if (signal.aborted) return resolve();
      reject(startupError ?? new Error(`Database worker exited (${cause ?? code}).`));
    }
  });
}

export function superviseLocal(paths, address, requestedPort, ready) {
  const log = rotatingLog(paths.log);
  const report = message => log(`[${new Date().toISOString()}] ${message}\n`);
  return manage(paths, async (signal, persist) => {
    let endpoint;
    let port = requestedPort;
    let failures = 0;
    let available = [];
    while (!signal.aborted) {
      let started;
      try {
        await workerRun(paths, address, port, signal, log, (listening, actualPort, pid, services) => {
          persist(listening, pid, 'running', services);
          available = services;
          started = Date.now();
          port = actualPort;
          report(`Database worker ${pid} listening at ${listening}`);
          if (!endpoint) ready(listening);
          endpoint = listening;
        });
      } catch (error) {
        report(error.message);
        if (!endpoint) throw error;
        if (started && Date.now() - started >= 60000) failures = 0;
        if (++failures > 5) {
          report('Stopped after five unsuccessful restart attempts.');
          throw error;
        }
        const wait = 500 * 2 ** (failures - 1);
        persist(endpoint, null, 'restarting', available);
        report(`Restarting database worker in ${wait / 1000}s (attempt ${failures} of 5).`);
        await delay(wait, undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    }
    report('Database server stopped.');
  });
}

export function startInBackground(cli, { paths, address, portNumber, values, seedUser }) {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const args = [cli, 'start', '--foreground', '--no-autostart',
    '--data-dir', paths.root, '--host', address, '--port', String(portNumber)];
  if (values.seed) args.push('--seed', values.seed, '--seed-as', seedUser);
  const child = spawn(process.execPath, args, {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, GTURACKLE_BACKGROUND: '1' }
  });
  return new Promise((resolve, reject) => {
    const exited = () => reject(new Error(`Server exited before startup. See ${paths.log}.`));
    child.once('error', reject);
    child.once('exit', exited);
    child.once('message', message => {
      child.off('exit', exited);
      child.unref();
      if (message.error) reject(new Error(message.error));
      else resolve(message.endpoint);
    });
  });
}
