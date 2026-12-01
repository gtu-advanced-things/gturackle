#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { credentials, defaultDataDir, installDatabase, loadSeed, localSession, lockStore,
  openLocalDatabase, readSeed, requireInitialized, service, storePaths } from './cli-store.js';
import { startServer } from './server.js';
import { decodeSql, executeScript } from './sql-script.js';

const host = '127.0.0.1';
const port = 1521;
const users = new Set(['APP', 'SYSTEM', 'SYS']);
const passwordFields = { APP: 'password', SYSTEM: 'systemPassword', SYS: 'sysPassword' };
const commands = new Map([
  ['init', ['seed', 'seed-as']],
  ['start', ['seed', 'seed-as', 'host', 'port']],
  ['reset', ['seed', 'seed-as', 'no-seed', 'yes']],
  ['sql', ['as']],
  ['credentials', ['user']],
  ['status', []]
]);

const help = `gturackle ${manifest.version}

  gturackle init [--seed FILE] [--seed-as APP|SYSTEM]
  gturackle start [--seed FILE] [--seed-as APP|SYSTEM] [--host HOST] [--port PORT]
  gturackle reset [--seed FILE | --no-seed] [--seed-as APP|SYSTEM] [--yes]
  gturackle sql FILE|- [--as APP|SYSTEM|SYS]
  gturackle credentials [--user APP|SYSTEM|SYS]
  gturackle status

All commands accept --data-dir DIR. The default is ${defaultDataDir()}.
Use --help for this reference and --version for the installed version.
Start listens on ${host}:${port}/${service} by default and stops with Ctrl+C.
Reset replaces schema, data, accounts, and settings and replays the saved seed by default.
Run SQL files with the server stopped. Use semicolons for SQL and a line containing only / between PL/SQL units.
`;

function readCommand() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      'data-dir': { type: 'string' }, seed: { type: 'string' }, 'seed-as': { type: 'string' },
      'no-seed': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, as: { type: 'string' },
      user: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' }
    }
  });
  const [command, input] = positionals;
  if (values.version) return { version: true };
  if (values.help || !command) return { help: true };
  const options = commands.get(command);
  if (!options) throw new Error(`Unknown command: ${command}. Run gturackle --help.`);
  if (positionals.length !== (command === 'sql' ? 2 : 1)) {
    throw new Error(command === 'sql' ? 'Usage: gturackle sql FILE|- [--as APP|SYSTEM|SYS]' : `Unexpected argument: ${input}`);
  }
  for (const name of Object.keys(values)) {
    if (name !== 'data-dir' && !options.includes(name)) throw new Error(`--${name} is unavailable for ${command}.`);
  }
  if (values['seed-as'] && !values.seed) throw new Error('--seed-as requires --seed FILE.');
  if (values.seed && values['no-seed']) throw new Error('Choose either --seed FILE or --no-seed.');
  const seedUser = (values['seed-as'] ?? 'APP').toUpperCase();
  if (seedUser !== 'APP' && seedUser !== 'SYSTEM') throw new Error('--seed-as expects APP or SYSTEM.');
  const user = (values.as ?? values.user ?? 'APP').toUpperCase();
  if (!users.has(user)) throw new Error('Choose APP, SYSTEM, or SYS.');
  const portNumber = values.port ?? String(port);
  if (!/^\d+$/.test(portNumber) || Number(portNumber) > 65535) throw new Error('--port expects an integer from 0 through 65535.');
  if (values.host === '') throw new Error('--host expects a hostname or address.');
  return {
    command, input, user, values, seedUser, address: values.host ?? host, portNumber: Number(portNumber),
    paths: storePaths(resolve(values['data-dir'] ?? defaultDataDir()))
  };
}

async function confirmReset() {
  if (!process.stdin.isTTY) throw new Error('Reset replaces the local database. Pass --yes to confirm.');
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question('Replace this database and discard its current contents? [y/N] ');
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

async function serve(paths, config, address, portNumber) {
  const server = await startServer({ file: paths.file, ...config, host: address, port: portNumber, service });
  let stop;
  const stopping = new Promise(resolve => { stop = resolve; });
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
  for (const signal of signals) process.once(signal, stop);
  try {
    const endpoint = server.address.address.includes(':') ? `[${server.address.address}]` : server.address.address;
    console.log(`gturackle listening at ${endpoint}:${server.address.port}/${service}`);
    console.log('Connect as APP. Use gturackle credentials to display its initial password.');
    await stopping;
  } finally {
    for (const signal of signals) process.off(signal, stop);
    await server.close();
  }
}

async function main() {
  const { command, input, user, values, seedUser, paths, address, portNumber, ...early } = readCommand();
  if (early.help) return console.log(help.trimEnd());
  if (early.version) return console.log(manifest.version);
  if (command === 'credentials') {
    requireInitialized(paths);
    return console.log(credentials(paths)[passwordFields[user]]);
  }
  if (command === 'status') {
    const release = existsSync(paths.directory) ? lockStore(paths) : null;
    try {
      console.log(`Database: ${paths.file}`);
      console.log(`State: ${!existsSync(paths.file) ? 'not initialized' : release ? 'ready, stopped' : 'in use'}`);
      if (!release || !existsSync(paths.file)) return;
      const seed = readSeed(paths.file);
      console.log(`Seed: ${seed ? `${seed.name} (${seed.user})` : 'none'}`);
      return;
    } finally {
      release?.();
    }
  }
  const release = lockStore(paths);
  if (!release) throw new Error('Database is in use. Stop the server or wait for the other command to finish.');
  try {
    const exists = existsSync(paths.file);
    if (command === 'sql') {
      requireInitialized(paths);
      const source = decodeSql(readFileSync(input === '-' ? 0 : input));
      return openLocalDatabase(paths.file, credentials(paths), database =>
        executeScript(localSession(database, user), source, input, printResult));
    }
    if (exists && command === 'init') throw new Error('Database already exists. Use reset to replace it.');
    if (exists && command === 'start' && values.seed) throw new Error('Database already exists. Supply a new seed with reset.');
    if (exists && command === 'reset' && !values.yes && !await confirmReset()) {
      return console.log('Reset cancelled.');
    }
    const config = credentials(paths, !exists);
    if (!exists || command === 'reset') {
      const previous = exists ? readSeed(paths.file) : null;
      const seed = values.seed ? loadSeed(values.seed, seedUser) : values['no-seed'] ? null : previous;
      installDatabase(paths, config, seed);
      console.log(command === 'reset' ? 'Database reset.' : 'Database initialized.');
    }
    if (command === 'start') await serve(paths, config, address, portNumber);
  } finally {
    release();
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
