import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lockStore, service } from './cli-store.js';
import { startServer } from './server.js';

export function runningServer(paths) {
  try {
    const state = JSON.parse(readFileSync(paths.runtime, 'utf8'));
    if (!/^[a-f0-9]{32}$/.test(state.token) || typeof state.endpoint !== 'string') {
      throw new Error('Invalid local server state.');
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const stopFile = (paths, token) => join(paths.directory, 'stop-' + token);

export async function stopLocalServer(paths) {
  if (!existsSync(paths.directory)) return false;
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
  const deadline = Date.now() + 15000;
  try {
    while (Date.now() < deadline) {
      const unlock = lockStore(paths);
      if (unlock) {
        unlock();
        return true;
      }
      const current = runningServer(paths);
      if (current && current.token !== state.token) return true;
      await delay(100);
    }
  } finally {
    if (runningServer(paths)?.token !== state.token) rmSync(request, { force: true });
  }
  throw new Error('Stop requested. The server is still busy.');
}

export async function serveLocal(paths, config, address, portNumber, ready) {
  const server = await startServer({ file: paths.file, ...config, host: address, port: portNumber, service });
  const token = randomBytes(16).toString('hex');
  const staged = join(paths.directory, 'server-' + token + '.json');
  const request = stopFile(paths, token);
  const host = server.address.address.includes(':') ? `[${server.address.address}]` : server.address.address;
  const endpoint = `${host}:${server.address.port}/${service}`;
  let stop;
  const stopping = new Promise(resolve => { stop = resolve; });
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
  for (const signal of signals) process.once(signal, stop);
  const poll = setInterval(() => {
    if (existsSync(request)) stop();
  }, 200);
  try {
    writeFileSync(staged, JSON.stringify({ token, endpoint }), { mode: 0o600, flag: 'wx' });
    renameSync(staged, paths.runtime);
    await ready(endpoint);
    await stopping;
  } finally {
    clearInterval(poll);
    for (const signal of signals) process.off(signal, stop);
    try {
      await server.close();
    } finally {
      for (const file of [staged, paths.runtime, request]) rmSync(file, { force: true });
    }
  }
}

export function startInBackground(cli, { paths, address, portNumber, values, seedUser }) {
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const args = [cli, 'start', '--foreground', '--no-autostart',
    '--data-dir', paths.directory, '--host', address, '--port', String(portNumber)];
  if (values.seed) args.push('--seed', values.seed, '--seed-as', seedUser);
  const log = openSync(paths.log, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, args, {
      detached: true, windowsHide: true, stdio: ['ignore', log, log, 'ipc'],
      env: { ...process.env, GTURACKLE_BACKGROUND: '1' }
    });
  } finally {
    closeSync(log);
  }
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
