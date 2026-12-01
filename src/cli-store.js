import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database } from './database.js';
import { decodeSql, executeScript } from './sql-script.js';

const seedKey = 'cli.seed';
export const service = 'ORCLPDB1';

export function defaultDataDir() {
  const base = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'gturackle', 'data');
}

export function storePaths(directory) {
  return { directory, file: join(directory, 'classroom.db'), config: join(directory, 'credentials.json'),
    lock: join(directory, 'runtime.lock'), runtime: join(directory, 'server.json'), log: join(directory, 'server.log') };
}

export function lockStore(paths) {
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  // A separate SQLite handle holds an OS lock across database replacement.
  // The operating system releases it even if a CLI process is killed.
  const lock = new DatabaseSync(paths.lock, { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
  return () => lock.close();
}

export function requireInitialized(paths) {
  if (!existsSync(paths.file)) throw new Error('Database is missing. Run gturackle init or gturackle start.');
}

export function credentials(paths, create = false) {
  if (existsSync(paths.config)) {
    const config = JSON.parse(readFileSync(paths.config, 'utf8'));
    if (!['authKey', 'password', 'systemPassword', 'sysPassword'].every(key => typeof config[key] === 'string' && config[key].length >= 16)) {
      throw new Error('The database credentials file is invalid.');
    }
    return config;
  }
  if (!create || existsSync(paths.file)) {
    throw new Error('The database credentials file is missing. Restore it before opening the database.');
  }
  const secret = () => randomBytes(24).toString('base64url');
  const config = { authKey: secret(), password: secret(), systemPassword: secret(), sysPassword: secret() };
  const staging = mkdtempSync(join(paths.directory, '.credentials-'));
  try {
    const file = join(staging, 'credentials.json');
    writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(file, paths.config);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return config;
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

export function localSession(database, user) {
  return database.openSession({ user, sysdba: user === 'SYS', service, id: 1 });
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
  const staging = mkdtempSync(join(paths.directory, '.database-'));
  try {
    const file = join(staging, 'classroom.db');
    closeSync(openSync(file, 'wx', 0o600));
    openLocalDatabase(file, config, database => {
      if (seed) {
        executeScript(localSession(database, seed.user), seed.source, seed.name);
        database.security.run('INSERT INTO ORA_LITE_SECURITY VALUES (?,?)', seedKey, JSON.stringify(seed));
      }
    });
    renameSync(file, paths.file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
