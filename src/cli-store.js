import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database } from './database.js';
import { decodeSql, executeScript } from './sql-script.js';

const seedKey = 'cli.seed';
export const credentialKey = 'cli.credentials';
export const service = 'ORCLPDB1';
const classroomName = /^[A-Z][A-Z0-9_-]{0,31}$/i;

export function defaultDataDir() {
  const base = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'gturackle', 'data');
}

export function storePaths(root, name = service) {
  if (!classroomName.test(name)) throw new Error('Use a database name of up to 32 letters, digits, hyphens or underscores, starting with a letter.');
  name = name.toUpperCase();
  const directory = name === service ? root : join(root, 'databases', `db-${name}`);
  return { root, name, directory, file: join(directory, 'classroom.db'), config: join(directory, 'credentials.json'),
    lock: join(root, 'runtime.lock'), runtime: join(root, 'server.json'), log: join(root, 'server.log') };
}

export function databaseNames(root) {
  const folder = join(root, 'databases');
  const entries = existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : [];
  return [service, ...entries.filter(entry => entry.isDirectory() && entry.name.startsWith('db-'))
    .map(entry => entry.name.slice(3)).filter(name => name !== service && name === name.toUpperCase() && classroomName.test(name)
      && existsSync(storePaths(root, name).file)).sort()];
}

function acquireLock(file) {
  // A separate SQLite handle holds an OS lock across database replacement.
  // The operating system releases it even if a CLI process is killed.
  const lock = new DatabaseSync(file, { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
  return () => lock.close();
}

export function lockWorker(paths) {
  return acquireLock(join(paths.root, 'worker.lock'));
}

export function lockStore(paths) {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const release = acquireLock(paths.lock);
  if (!release) return null;
  try {
    // The worker keeps its own lock until it shuts down after supervisor loss.
    const worker = lockWorker(paths);
    if (worker) {
      worker();
      return release;
    }
  } catch (error) {
    release();
    throw error;
  }
  release();
  return null;
}

export function requireInitialized(paths) {
  if (!existsSync(paths.file)) throw new Error('Database is missing. Run gturackle init or gturackle start.');
}

export function parseCredentials(data) {
  const config = JSON.parse(data);
  if (!config || !['authKey', 'password', 'systemPassword', 'sysPassword']
    .every(key => typeof config[key] === 'string' && config[key].length >= 16 && Buffer.byteLength(config[key]) <= 128)) {
    throw new Error('The database credentials are invalid.');
  }
  return config;
}

export function credentials(paths, create = false) {
  if (existsSync(paths.file)) {
    // Opening normally permits recovery of a hot rollback journal after a crash.
    const database = new DatabaseSync(paths.file, { timeout: 2000 });
    try {
      const row = database.prepare('SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME=?').get(credentialKey);
      if (row) return parseCredentials(row.VALUE);
    } finally {
      database.close();
    }
  }
  if (existsSync(paths.config)) return parseCredentials(readFileSync(paths.config, 'utf8'));
  if (!create) throw new Error('Database credentials are missing. Restore the credentials file or a complete backup.');
  const secret = () => randomBytes(24).toString('base64url');
  return { authKey: secret(), password: secret(), systemPassword: secret(), sysPassword: secret() };
}

export function loadSeed(file, user) {
  return { name: basename(file), source: decodeSql(readFileSync(file)), user };
}

export function openLocalDatabase(file, config, work) {
  const database = new Database(file);
  try {
    database.security.configure(config);
    return work(database);
  } finally {
    database.close();
  }
}

export function localSession(database, user, name = service) {
  return database.openSession({ user, sysdba: user === 'SYS', service: name, id: 1 });
}

export function readSeed(file) {
  // Opening this SQLite file normally lets SQLite replay a hot journal left
  // by an interrupted run before we replace the database.
  const database = new DatabaseSync(file);
  try {
    const row = database.prepare('SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME=?').get(seedKey);
    return row ? JSON.parse(row.VALUE) : null;
  } finally {
    database.close();
  }
}

export function installDatabase(paths, config, seed) {
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(paths.directory, '.database-'));
  try {
    const file = join(staging, 'classroom.db');
    closeSync(openSync(file, 'wx', 0o600));
    openLocalDatabase(file, config, database => {
      database.security.run('INSERT INTO ORA_LITE_SECURITY VALUES (?,?)', credentialKey, JSON.stringify(config));
      if (seed) {
        executeScript(localSession(database, seed.user, paths.name), seed.source, seed.name);
        database.security.run('INSERT INTO ORA_LITE_SECURITY VALUES (?,?)', seedKey, JSON.stringify(seed));
      }
    });
    renameSync(file, paths.file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
