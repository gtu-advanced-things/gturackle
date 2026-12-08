#!/usr/bin/env node
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };
import { credentials, databaseNames, defaultDataDir, installDatabase, loadSeed, localSession, lockStore,
  openLocalDatabase, readSeed, requireInitialized, service, storePaths } from './cli-store.js';
import { decodeSql, executeScript } from './sql-script.js';
import { runningServer, serveLocal, startInBackground, stopLocalServer, superviseLocal } from './cli-server.js';
import { addAutostart, autostartFile, removeAutostart } from './cli-autostart.js';
import { backupDatabase, restoreDatabase } from './cli-backup.js';
import { MAX_DATABASES } from './server.js';

const host = '127.0.0.1';
const port = 1521;
const users = new Set(['APP', 'SYSTEM', 'SYS']);
const passwordFields = { APP: 'password', SYSTEM: 'systemPassword', SYS: 'sysPassword' };
const executable = fileURLToPath(import.meta.url);
const backgroundChild = process.env.GTURACKLE_BACKGROUND === '1' && typeof process.send === 'function';
const commands = new Map([
  ['init', ['seed', 'seed-as']],
  ['provision', ['seed', 'seed-as']],
  ['services', []],
  ['start', ['seed', 'seed-as', 'host', 'port', 'foreground', 'autostart', 'no-autostart']],
  ['stop', []],
  ['autostart', ['host', 'port']],
  ['reset', ['database', 'seed', 'seed-as', 'no-seed', 'yes']],
  ['sql', ['database', 'as']],
  ['credentials', ['database', 'user']],
  ['status', ['database']],
  ['backup', ['database']],
  ['restore', ['database', 'yes']]
]);

const help = `gturackle ${manifest.version}

  gturackle init [--seed FILE] [--seed-as APP|SYSTEM]
  gturackle provision NAME [--seed FILE] [--seed-as APP|SYSTEM]
  gturackle services
  gturackle start [--seed FILE] [--seed-as APP|SYSTEM] [--host HOST] [--port PORT] [--foreground] [--autostart | --no-autostart]
  gturackle stop
  gturackle autostart on|off|status [--host HOST] [--port PORT]
  gturackle reset [--database NAME] [--seed FILE | --no-seed] [--seed-as APP|SYSTEM] [--yes]
  gturackle sql FILE|- [--database NAME] [--as APP|SYSTEM|SYS]
  gturackle credentials [--database NAME] [--user APP|SYSTEM|SYS]
  gturackle status [--database NAME]
  gturackle backup FILE [--database NAME]
  gturackle restore FILE [--database NAME] [--yes]

All commands accept --data-dir DIR. The default is ${defaultDataDir()}.
Use --help for this reference and --version for the installed version.
Start listens in the background on ${host}:${port}/${service} and offers per-user login autostart.
Use stop to shut it down, or Ctrl+C when using --foreground.
Provision up to ${MAX_DATABASES - 1} additional databases on the same port. Connect using /NAME as the service name.
Backups can run online. Stop the listener before restore or provision. Keep backups private.
Reset replaces schema, data, accounts, and settings and replays the saved seed by default.
Run SQL files with the server stopped. Use semicolons for SQL and a line containing only / between PL/SQL units.
`;

function readCommand() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      'data-dir': { type: 'string' }, database: { type: 'string' }, seed: { type: 'string' }, 'seed-as': { type: 'string' },
      'no-seed': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, as: { type: 'string' },
      user: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' },
      foreground: { type: 'boolean' }, autostart: { type: 'boolean' }, 'no-autostart': { type: 'boolean' }
    }
  });
  const [command, input] = positionals;
  if (values.version) return { version: true };
  if (values.help || !command) return { help: true };
  const options = commands.get(command);
  if (!options) throw new Error(`Unknown command: ${command}. Run gturackle --help.`);
  const needsInput = ['sql', 'autostart', 'provision', 'backup', 'restore'].includes(command);
  if (positionals.length !== (needsInput ? 2 : 1)) throw new Error(`Invalid arguments for ${command}. Run gturackle --help.`);
  if (command === 'autostart' && !['on', 'off', 'status'].includes(input)) throw new Error('Choose autostart on, off, or status.');
  if (command === 'autostart' && input !== 'on' && (values.host || values.port)) throw new Error('--host and --port require autostart on.');
  for (const name of Object.keys(values)) {
    if (name !== 'data-dir' && !options.includes(name)) throw new Error(`--${name} is unavailable for ${command}.`);
  }
  if (values['seed-as'] && !values.seed) throw new Error('--seed-as requires --seed FILE.');
  if (values.seed && values['no-seed']) throw new Error('Choose either --seed FILE or --no-seed.');
  if (values.autostart && values['no-autostart']) throw new Error('Choose either --autostart or --no-autostart.');
  const seedUser = (values['seed-as'] ?? 'APP').toUpperCase();
  if (seedUser !== 'APP' && seedUser !== 'SYSTEM') throw new Error('--seed-as expects APP or SYSTEM.');
  const user = (values.as ?? values.user ?? 'APP').toUpperCase();
  if (!users.has(user)) throw new Error('Choose APP, SYSTEM, or SYS.');
  const portNumber = values.port ?? String(port);
  if (!/^\d+$/.test(portNumber) || Number(portNumber) > 65535) throw new Error('--port expects an integer from 0 through 65535.');
  if (values.host === '') throw new Error('--host expects a hostname or address.');
  return {
    command, input, user, values, seedUser, address: values.host ?? host, portNumber: Number(portNumber),
    paths: storePaths(resolve(values['data-dir'] ?? defaultDataDir()),
      command === 'provision' ? input : values.database ?? service)
  };
}

async function confirm(message) {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question(message + ' [y/N] ');
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

function cell(value) {
  if (value === null) return 'NULL';
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex').toUpperCase();
  return String(value).replaceAll('\\', '\\\\').replaceAll('\t', '\\t').replaceAll('\r', '\\r').replaceAll('\n', '\\n');
}

function printResult({ rows, columns, count }) {
  if (columns.length) {
    console.log(columns.map(column => cell(column.name)).join('\t'));
    for (const row of rows) console.log(row.map(cell).join('\t'));
  } else console.log(`OK (${count} rows affected)`);
}

function replyToParent(message) {
  if (backgroundChild && process.connected) process.send(message, () => {
    if (process.connected) process.disconnect();
  });
}

async function offerAutostart(options) {
  const { paths, values } = options;
  if (values['no-autostart'] || !values.autostart && !process.stdin.isTTY) return;
  const file = autostartFile(paths.directory);
  if (values.autostart || !existsSync(file) && await confirm('Start gturackle automatically when you sign in?')) {
    addAutostart(file, executable, options);
    console.log('Login autostart enabled for your account.');
  }
}

function announce(endpoint) {
  console.log(`gturackle listening at ${endpoint}`);
  console.log('Connect as APP. Use gturackle credentials to display its initial password.');
}

function databaseEndpoint(endpoint, name) {
  return endpoint.slice(0, endpoint.lastIndexOf('/') + 1) + name;
}

function hasService(state, name) {
  return state.services?.includes(name) ?? name === service;
}

function ensureCapacity(paths) {
  if (paths.name !== service && !existsSync(paths.file) && databaseNames(paths.root).length >= MAX_DATABASES) {
    throw new Error(`The listener supports at most ${MAX_DATABASES} databases.`);
  }
}

async function confirmReplacement(paths, command, values) {
  if (!existsSync(paths.file) || values.yes) return true;
  if (!process.stdin.isTTY) throw new Error(`${command} replaces the local database. Pass --yes to confirm.`);
  return confirm(`Replace ${paths.name} and discard its current contents?`);
}

async function main() {
  const options = readCommand();
  const { command, input, user, values, seedUser, paths, address, portNumber, ...early } = options;
  if (early.help) return console.log(help.trimEnd());
  if (early.version) return console.log(manifest.version);
  if (command === 'stop') {
    const stopped = await stopLocalServer(paths);
    return console.log(stopped ? 'Database server stopped.' : 'Database server is already stopped.');
  }
  if (command === 'autostart') {
    const file = autostartFile(paths.directory);
    if (input === 'on') addAutostart(file, executable, options);
    if (input === 'off') removeAutostart(file);
    return console.log(`Login autostart is ${existsSync(file) ? 'enabled' : 'disabled'}.`);
  }
  if (command === 'credentials') {
    requireInitialized(paths);
    return console.log(credentials(paths)[passwordFields[user]]);
  }
  if (command === 'services') {
    if (!existsSync(paths.root)) return;
    const release = lockStore(paths);
    try {
      const state = !release && runningServer(paths);
      for (const name of databaseNames(paths.root)) {
        if (!existsSync(storePaths(paths.root, name).file)) continue;
        if (!state?.endpoint) console.log(name);
        else console.log(`${name}\t${hasService(state, name) ? databaseEndpoint(state.endpoint, name) : 'unavailable'}`);
      }
    } finally {
      release?.();
    }
    return;
  }
  if (command === 'backup') {
    requireInitialized(paths);
    const release = lockStore(paths);
    try {
      if (!release && !runningServer(paths)?.endpoint) throw new Error('Database is busy. Wait for the current operation to finish.');
      const destination = resolve(input);
      await backupDatabase(paths, destination, !release);
      console.log(`Backup created: ${destination}`);
      return;
    } finally {
      release?.();
    }
  }
  if (command === 'status') {
    const release = existsSync(paths.root) ? lockStore(paths) : null;
    try {
      console.log(`Database: ${paths.file}`);
      console.log(`State: ${!existsSync(paths.file) ? 'not initialized' : release ? 'ready, stopped' : 'in use'}`);
      if (!release) {
        const server = runningServer(paths);
        if (server?.endpoint && existsSync(paths.file)) {
          if (hasService(server, paths.name)) console.log(`Endpoint: ${databaseEndpoint(server.endpoint, paths.name)}`);
          else console.log('Service unavailable. See the listener log.');
        }
        if (server?.state === 'restarting') console.log('Listener is restarting.');
      }
      if (!release || !existsSync(paths.file)) return;
      const seed = readSeed(paths.file);
      console.log(`Seed: ${seed ? `${seed.name} (${seed.user})` : 'none'}`);
      return;
    } finally {
      release?.();
    }
  }
  if (command === 'start' && !values.foreground) {
    const endpoint = await startInBackground(executable, options);
    announce(endpoint);
    console.log(`Background log: ${paths.log}`);
    await offerAutostart(options);
    return;
  }
  const release = lockStore(paths);
  if (!release) throw new Error('Database is in use. Stop the server or wait for the other command to finish.');
  try {
    rmSync(paths.runtime, { force: true });
    const exists = existsSync(paths.file);
    if (command === 'restore') {
      ensureCapacity(paths);
      if (!await confirmReplacement(paths, 'Restore', values)) return console.log('Restore cancelled.');
      await restoreDatabase(paths, resolve(input));
      return console.log(`Database restored: ${paths.name}`);
    }
    if (command === 'sql') {
      requireInitialized(paths);
      const source = decodeSql(readFileSync(input === '-' ? 0 : input));
      return openLocalDatabase(paths.file, credentials(paths), database =>
        executeScript(localSession(database, user, paths.name), source, input, printResult));
    }
    if (command === 'provision' && paths.name === service) throw new Error(`${service} is reserved for the default database. Run gturackle init.`);
    if (exists && (command === 'init' || command === 'provision')) throw new Error('Database already exists. Use reset to replace it.');
    if (!exists && command === 'reset' && paths.name !== service) requireInitialized(paths);
    if (exists && command === 'start' && values.seed) throw new Error('Database already exists. Supply a new seed with reset.');
    if (command === 'reset' && !await confirmReplacement(paths, 'Reset', values)) return console.log('Reset cancelled.');
    if (!exists || command === 'reset') {
      ensureCapacity(paths);
      const config = credentials(paths, !exists);
      const previous = exists ? readSeed(paths.file) : null;
      const seed = values.seed ? loadSeed(values.seed, seedUser) : values['no-seed'] ? null : previous;
      installDatabase(paths, config, seed);
      console.log(command === 'reset' ? 'Database reset.' : 'Database initialized.');
    }
    if (command === 'start') {
      if (!backgroundChild) await offerAutostart(options);
      const start = backgroundChild ? superviseLocal : serveLocal;
      await start(paths, address, portNumber, endpoint => {
        announce(endpoint);
        replyToParent({ endpoint });
      });
    }
  } finally {
    release();
  }
}

try {
  await main();
} catch (error) {
  replyToParent({ error: error.message });
  console.error(error.message);
  process.exitCode = 1;
}
