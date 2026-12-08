import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { credentialKey, credentials, localSession, openLocalDatabase, parseCredentials } from './cli-store.js';

const snapshotKey = 'cli.snapshot';
const read = (database, key) => database.prepare('SELECT VALUE FROM ORA_LITE_SECURITY WHERE NAME=?').get(key)?.VALUE;
const set = (database, key, value) => database.prepare('INSERT OR REPLACE INTO ORA_LITE_SECURITY VALUES (?,?)')
  .run(key, JSON.stringify(value));

async function stagedCopy(source, directory, readOnly, publish) {
  const staging = mkdtempSync(join(directory, '.backup-'));
  try {
    const copy = join(staging, 'snapshot.db');
    closeSync(openSync(copy, 'wx', 0o600));
    const database = new DatabaseSync(source, { readOnly, timeout: 2000 });
    try {
      // A read transaction pins the committed snapshot throughout the copy.
      database.exec('BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
      await backup(database, copy, { rate: 1024 });
    } finally {
      database.close();
    }
    publish(copy);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function check(database) {
  localSession(database, 'SYS');
  if (database.connection.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
    throw new Error('Database snapshot failed the SQLite integrity check.');
  }
}

export async function backupDatabase(paths, destination, online) {
  if (existsSync(destination)) throw new Error('Backup destination already exists. Choose a new file.');
  await stagedCopy(paths.file, dirname(destination), online, copy => {
    const image = new DatabaseSync(copy);
    let data;
    try {
      data = read(image, credentialKey);
    } finally {
      image.close();
    }
    const config = data ? parseCredentials(data) : credentials(paths);
    openLocalDatabase(copy, config, database => {
      check(database);
      database.security.atomic(() => {
        set(database.connection, credentialKey, config);
        set(database.connection, snapshotKey, { version: 1, service: paths.name });
      });
    });
    // Publish the complete file atomically without replacing an existing backup.
    linkSync(copy, destination);
  });
}

export async function restoreDatabase(paths, source) {
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  await stagedCopy(source, paths.directory, true, copy => {
    const image = new DatabaseSync(copy);
    let config;
    try {
      const metadata = JSON.parse(read(image, snapshotKey) ?? 'null');
      if (metadata?.version !== 1 || metadata.service !== paths.name) {
        throw new Error(`Expected a gturackle backup for service ${paths.name}.`);
      }
      config = parseCredentials(read(image, credentialKey));
      image.prepare('DELETE FROM ORA_LITE_SECURITY WHERE NAME=?').run(snapshotKey);
    } finally {
      image.close();
    }
    openLocalDatabase(copy, config, check);
    // Recover a hot journal before replacement so it can never replay onto the restored file.
    if (existsSync(paths.file + '-journal') || existsSync(paths.file + '-wal')) {
      const previous = new DatabaseSync(paths.file);
      try {
        previous.exec('PRAGMA journal_mode=DELETE; SELECT 1 FROM sqlite_schema LIMIT 1');
      } finally {
        previous.close();
      }
      if (existsSync(paths.file + '-journal') || existsSync(paths.file + '-wal')) {
        throw new Error('Could not recover the current database journal before restore.');
      }
    }
    renameSync(copy, paths.file);
  });
}
