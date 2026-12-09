import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PasswordChallenge, readAuth, PASSWORD_LOGON, SYSDBA_LOGON } from './auth.js';
import { Database } from './database.js';
import { OracleError } from './errors.js';
import { LobLocators, readLobCall } from './lob-wire.js';
import { checkOci, OciPeer } from './oci.js';
import {
  TNS, TTC, SDU, MAX_REQUEST, IncompletePacket, ProtocolError, Reader,
  accept, refuse, packet, protocolReply, readTypes, typesReply, status,
  describe, encodeRows, decodeDate, decodeTimestamp, decodeNumberBind
} from './wire.js';

const CALL = Object.freeze({
  REEXECUTE: 4, FETCH: 5, LOGOFF: 9, COMMIT: 14, ROLLBACK: 15, REEXECUTE_FETCH: 78,
  EXECUTE: 94, LOB: 96, CLOSE_CURSORS: 105, AUTH: 115, CHALLENGE: 118, PING: 147,
  SET_SCHEMA: 152
});
const EXEC = Object.freeze({ EXECUTE: 0x20, FETCH: 0x40, COMMIT: 0x100, PLSQL_BIND: 0x400, BATCH_ERRORS: 0x80000 });
const MAX_CURSOR_ID = 65535;
const MAX_FETCH = 1000;
const MAX_CACHED_ROWS = 200_000;
const CONTINUATION_TIMEOUT = 2_000;
const MAX_STANDARD_BIND_SIZE = 4000;
const MAX_WRITES = 8 * 1024 * 1024;
const HANDSHAKE_TIMEOUT = 10_000;
const MAX_PENDING_CONNECTIONS = 32;
export const MAX_DATABASES = 32;
const serviceName = /^[a-z][a-z\d_.-]{0,127}$/i;
const COLUMN_FIELDS = ['name', 'type', 'size', 'charSize', 'precision', 'scale', 'nullable', 'charsetForm'];

const transitions = Object.freeze({
  connect: { descriptor: 'descriptor', accept: 'protocol' },
  descriptor: { accept: 'protocol' },
  protocol: { negotiate: 'types' },
  types: { negotiate: 'challenge' },
  challenge: { authenticate: 'proof' },
  proof: { login: 'ready' },
  ready: { logoff: 'closing', interrupt: 'reset' },
  reset: { resume: 'ready' }
});

function connectRequest(body) {
  if (body.length < 26) throw new ProtocolError('short connect request');
  if (body.readUInt16BE() < 318 || body.readUInt16BE(2) > 318) throw new ProtocolError('unsupported TNS version');
  const offset = body.readUInt16BE(18) - 8;
  const length = body.readUInt16BE(16);
  const largeSdu = offset >= 54 ? body.readUInt32BE(50) : 0;
  const proposed = largeSdu || body.readUInt16BE(6);
  if (offset < 26 || offset > body.length || length > 4096) throw new ProtocolError('invalid connect descriptor');
  return {
    options: body.readUInt16BE(4),
    sdu: Math.min(SDU, proposed || SDU),
    length,
    descriptor: body.subarray(offset)
  };
}

function bindType(reader) {
  const type = reader.byte();
  const flags = reader.byte();
  reader.take(2);
  const size = reader.int();
  reader.int(); // Array capacity.
  reader.int(8); // Continuation flags.
  reader.sized(); // Object type identifier.
  reader.int(2);
  reader.int(2);
  const charset = reader.byte();
  reader.int(); // Maximum character count.
  reader.int(); // Column id.
  return { type, charset, size, array: Boolean(flags & 0x40) };
}

function bindValue(reader, type) {
  const value = reader.bytes();
  if (!value?.length) return null;
  if (type === 2) return decodeNumberBind(value);
  if (type === 12) return decodeDate(value);
  if (type === 23) return value;
  if ([180, 181, 231].includes(type)) return decodeTimestamp(value, type);
  return value.toString('utf8');
}

function bindRows(reader, params, count, procedural = false) {
  if (count < 0 || count > 1000 || params.length > 256) throw new ProtocolError('too many bind values');
  if (params.some(param => param.array || (param.charset === 2) || ![1, 2, 12, 23, 96, 180, 181, 231].includes(param.type))) {
    reader.take(reader.remaining);
    return null;
  }
  // In SQL, binds with large buffers come last on the wire. Their descriptor order is unchanged.
  const indices = params.map((_, index) => index);
  const order = procedural ? indices : [
    ...indices.filter(index => params[index].size <= MAX_STANDARD_BIND_SIZE),
    ...indices.filter(index => params[index].size > MAX_STANDARD_BIND_SIZE)
  ];
  return Array.from({ length: count }, () => {
    if (reader.byte() !== TTC.ROW) throw new ProtocolError('expected bind row');
    const values = new Array(params.length);
    for (const index of order) values[index] = bindValue(reader, params[index].type);
    return values;
  });
}

function readExecute(reader) {
  const options = reader.int();
  const cursor = reader.int();
  reader.byte(); // SQL pointer.
  const sqlLength = reader.int();
  reader.byte();
  const vectorLength = reader.int();
  if (vectorLength !== 13) throw new ProtocolError('invalid execution vector');
  reader.take(2);
  reader.int(); // Prefetch buffer size.
  const prefetch = reader.int();
  reader.int(); // Maximum LONG length.
  reader.byte();
  const bindCount = reader.int();
  reader.take(5);
  reader.byte();
  const defines = reader.int();
  reader.int(); // Registration id.
  reader.take(3);
  reader.int(); // Bind list length.
  reader.byte();
  reader.int(); // Name length.
  reader.int(); // Registration id, high bits.
  reader.byte();
  reader.int(); // Requested DML row counts.
  reader.byte();
  reader.byte();
  reader.int(); // SQL signature length.
  reader.byte();
  reader.int(); // SQL ID length.
  reader.take(2);
  reader.int(); // Chunk id count.
  const sql = sqlLength ? reader.bytes() : null;
  if (sqlLength < 0 || (sql && sql.length !== sqlLength)) throw new ProtocolError('incorrect SQL length');
  const vector = Array.from({ length: vectorLength }, () => reader.int());
  const iterations = vector[1];
  const isQuery = Boolean(vector[7]);
  if (bindCount < 0 || bindCount > 256 || defines < 0 || defines > 1000) throw new ProtocolError('invalid bind or define count');
  const metadata = Array.from({ length: defines || bindCount }, () => bindType(reader));
  const procedural = Boolean(options & EXEC.PLSQL_BIND);
  const unsupported = Boolean(defines || (procedural && isQuery) || (options & EXEC.BATCH_ERRORS) || (vector[9] & 0x4082) || vector[10]);
  let rows = [[]];
  if (unsupported) reader.take(reader.remaining);
  else if (bindCount) rows = bindRows(reader, metadata, isQuery ? 1 : iterations, procedural);
  return { cursor, sql: sql?.toString('utf8'), metadata, rows, iterations, query: isQuery, unsupported,
    parseOnly: !(options & EXEC.EXECUTE), autocommit: Boolean(options & EXEC.COMMIT),
    prefetch: options & EXEC.FETCH ? prefetch : 0 };
}

function columnsChanged(previous, current) {
  return previous.length !== current.length
    || current.some((column, index) => COLUMN_FIELDS.some(field => previous[index][field] !== column[field]));
}

class Peer {
  constructor(socket, options, id, onClose) {
    this.socket = socket;
    this.options = options;
    this.id = id;
    this.onClose = onClose;
    this.state = 'connect';
    this.lobs = new LobLocators();
    this.large = false;
    this.sdu = SDU;
    this.pending = Buffer.alloc(0);
    this.request = Buffer.alloc(0);
    this.cursors = new Map();
    this.cursorId = 0;
    this.cachedRows = 0;
    this.lobs.clear();
    socket.setNoDelay(true);
    this.handshakeTimer = setTimeout(() => this.close(), HANDSHAKE_TIMEOUT);
    socket.on('data', data => this.receive(data));
    socket.on('error', () => this.close());
    socket.once('close', () => this.close());
  }

  transition(event) {
    const next = transitions[this.state]?.[event];
    if (!next) throw new ProtocolError(`invalid transition ${this.state} → ${event}`);
    this.state = next;
  }

  close(graceful = false) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.challenge = null;
    this.cursors.clear();
    clearTimeout(this.handshakeTimer);
    clearTimeout(this.continuationTimer);
    try {
      this.session?.close();
    } catch (error) {
      this.options.onError(error);
      graceful = false;
    } finally {
      if (graceful) this.socket.destroySoon();
      else this.socket.destroy();
      this.onClose(this);
    }
  }

  write(data) {
    if (this.socket.writableLength + data.length > MAX_WRITES) throw new ProtocolError('reply buffer too large');
    this.socket.write(data);
  }

  reply(data) {
    const capacity = this.sdu - 10;
    for (let offset = 0; offset < data.length; offset += capacity) {
      const end = Math.min(data.length, offset + capacity);
      this.write(packet(TNS.DATA, data.subarray(offset, end), true, end < data.length ? TNS.MORE : 0));
    }
  }

  status(fields = {}) {
    return status({ ...fields, inTransaction: this.session?.inTransaction });
  }

  receive(data) {
    if (this.state === 'closed') return;
    this.pending = Buffer.concat([this.pending, data]);
    try {
      while (this.pending.length >= 8 && this.state !== 'closed') {
        const length = this.large ? this.pending.readUInt32BE() : this.pending.readUInt16BE();
        if (length < 8 || length > (this.large ? this.sdu : 65535)) throw new ProtocolError('invalid TNS length');
        if (length > this.pending.length) return;
        const type = this.pending[4];
        const body = this.pending.subarray(8, length);
        this.pending = this.pending.subarray(length);
        this.frame(type, body);
      }
    } catch (error) {
      if (!(error instanceof ProtocolError) && !(error instanceof IncompletePacket)) this.options.onError(error);
      this.close();
    }
  }

  frame(type, body) {
    if (this.state === 'connect' && type === TNS.CONNECT) {
      this.connect = connectRequest(body);
      if (this.connect.length > this.connect.descriptor.length) this.transition('descriptor');
      else this.finishConnect(this.connect.descriptor);
      return;
    }
    if (this.state === 'descriptor' && type === TNS.DATA) {
      this.finishConnect(Buffer.concat([this.connect.descriptor, body.subarray(2)]));
      return;
    }
    if (type === TNS.MARKER && (this.state === 'ready' || this.state === 'reset')) {
      const marker = body[2];
      if (body.length !== 3 || ![1, 2, 3].includes(marker)) throw new ProtocolError('invalid TNS marker');
      if (this.state === 'ready') {
        this.transition('interrupt');
        this.write(packet(TNS.MARKER, Buffer.from([1, 0, 2])));
      }
      this.clearRequest();
      if (marker === 2) {
        this.transition('resume');
        this.reply(this.status({ error: new OracleError(1013) }));
      }
      return;
    }
    if (this.state === 'reset' && type === TNS.DATA) return;
    if (type !== TNS.DATA || body.length < 2 || !this.large) throw new ProtocolError('unexpected TNS packet');
    const flags = body.readUInt16BE();
    if (flags & TNS.EOF) return this.close();
    this.request = Buffer.concat([this.request, body.subarray(2)]);
    if (this.request.length > MAX_REQUEST) throw new ProtocolError('request too large');
    if (flags & TNS.MORE) return this.waitForContinuation();
    try {
      this.message(new Reader(this.request));
      this.clearRequest();
    } catch (error) {
      if (error instanceof IncompletePacket) return this.waitForContinuation();
      if (!(error instanceof OracleError)) throw error;
      this.clearRequest();
      this.reply(this.status({ error, count: error.rowcount ?? 0 }));
      if (this.state !== 'ready') this.close(true);
    }
  }

  clearRequest() {
    this.request = Buffer.alloc(0);
    clearTimeout(this.continuationTimer);
    this.continuationTimer = undefined;
  }

  waitForContinuation() {
    this.continuationTimer ??= setTimeout(() => this.close(), CONTINUATION_TIMEOUT);
  }

  finishConnect(data) {
    const { length, sdu, options } = this.connect;
    if (data.length !== length || sdu < 512) throw new ProtocolError('invalid connect options');
    const descriptor = data.toString('utf8');
    const service = /\(\s*SERVICE_NAME\s*=\s*([^()]+)\)/i.exec(descriptor)?.[1].trim();
    const sid = /\(\s*SID\s*=\s*([^()]+)\)/i.exec(descriptor)?.[1].trim();
    const instance = /\(\s*INSTANCE_NAME\s*=\s*([^()]+)\)/i.exec(descriptor)?.[1].trim();
    let code;
    if ((!service && !sid) || !this.options.select(service)) code = 12514;
    else if (!service && sid?.toUpperCase() !== 'ORCL') code = 12505;
    else if (instance && instance.toUpperCase() !== 'ORCL') code = 12521;
    else if (/\(\s*SERVER\s*=\s*(?:POOLED|SHARED)\s*\)/i.test(descriptor)) code = 12520;
    if (code) {
      this.write(refuse(code));
      this.close(true);
      return;
    }
    this.sdu = sdu;
    this.write(accept(sdu, options));
    this.large = true;
    this.transition('accept');
  }

  message(reader) {
    if (this.state === 'protocol') {
      if (reader.byte() !== TTC.PROTOCOL || reader.byte() !== 6) throw new ProtocolError('unsupported protocol');
      reader.byte();
      while (reader.byte() !== 0) { /* Client identification string. */ }
      this.done(reader);
      this.transition('negotiate');
      this.reply(protocolReply());
    } else if (this.state === 'types') {
      readTypes(reader);
      this.done(reader);
      this.transition('negotiate');
      this.reply(typesReply());
    } else if (this.state === 'challenge' || this.state === 'proof') {
      this.authenticate(reader);
    } else if (this.state === 'ready') {
      this.call(reader);
    } else {
      throw new ProtocolError('unexpected message in current state');
    }
  }

  done(reader) {
    if (reader.remaining !== 0) throw new ProtocolError('unexpected trailing TTC data');
  }

  authenticate(reader) {
    if (reader.byte() !== TTC.CALL) throw new ProtocolError('expected authentication call');
    const operation = reader.byte();
    reader.byte(); // Client call sequence.
    const request = readAuth(reader);
    this.done(reader);
    const { username, mode, values } = request;
    if (this.state === 'challenge' && operation === CALL.CHALLENGE) this.options.selectUser?.(username);
    const { database, service } = this.options.route;
    if (this.state === 'challenge' && operation === CALL.CHALLENGE) {
      this.login = database.security.credentials(username);
      const secret = this.login?.password ?? randomBytes(32).toString('hex');
      this.login = this.login?.name;
      this.challenge = new PasswordChallenge(secret);
      this.challengeUser = username;
      this.transition('authenticate');
      this.reply(Buffer.concat([this.challenge.response(), this.status()]));
      return;
    }
    if (this.state !== 'proof' || operation !== CALL.AUTH) throw new ProtocolError('unexpected authentication call');
    const proof = this.challenge.verify(values);
    this.challenge = null;
    const login = this.login;
    this.login = null;
    if (!proof || !login || username !== this.challengeUser || (mode & ~(PASSWORD_LOGON | SYSDBA_LOGON)) || values.has('PROXY_CLIENT_NAME')) {
      throw new OracleError(1017);
    }
    const logon = database.security.logon(login, Boolean(mode & SYSDBA_LOGON));
    const timeZone = /TIME_ZONE\s*=\s*'([+-]\d{2}:\d{2})'/i.exec(values.get('AUTH_ALTER_SESSION') ?? '')?.[1];
    this.options.claim();
    this.session = database.openSession({ ...logon, service, id: this.id });
    if (timeZone) this.session.setTimeZone(timeZone);
    this.transition('login');
    clearTimeout(this.handshakeTimer);
    this.reply(Buffer.concat([PasswordChallenge.finish(proof, this.id, service), this.status()]));
  }

  piggybacks(reader) {
    const closed = [];
    let schema;
    let marker = reader.byte();
    while (marker === TTC.PIGGYBACK) {
      const op = reader.byte();
      reader.byte();
      if (op === CALL.CLOSE_CURSORS) {
        reader.byte();
        const count = reader.int();
        if (count < 0 || count > MAX_CURSOR_ID) throw new ProtocolError('invalid close cursor count');
        for (let i = 0; i < count; i++) closed.push(reader.int());
      } else if (op === CALL.SET_SCHEMA) {
        reader.byte();
        schema = reader.sized().toString('utf8');
      } else {
        throw new ProtocolError('unsupported piggyback');
      }
      marker = reader.byte();
    }
    if (marker !== TTC.CALL) throw new ProtocolError('expected TTC function call');
    return () => {
      if (schema) this.session.setSchema(schema);
      for (const cursor of closed) this.removeCursor(cursor);
    };
  }

  call(reader) {
    const applyPiggybacks = this.piggybacks(reader);
    const operation = reader.byte();
    reader.byte();
    let command;
    if (operation === CALL.EXECUTE) {
      const request = readExecute(reader);
      command = () => this.execute(request);
    } else if (operation === CALL.REEXECUTE || operation === CALL.REEXECUTE_FETCH) {
      const cursor = reader.int();
      const iterations = reader.int();
      reader.int(); // Execute flags.
      const flags = reader.int();
      const statement = this.cursors.get(cursor);
      const query = operation === CALL.REEXECUTE_FETCH || statement?.query;
      const metadata = statement?.metadata ?? [];
      // A missing cursor has no bind metadata to decode its payload with.
      if (!statement) reader.take(reader.remaining);
      const rows = metadata.length ? bindRows(reader, metadata, query ? 1 : iterations) : [[]];
      command = () => this.execute({
        cursor, query, iterations: query ? 1 : iterations, rows,
        prefetch: operation === CALL.REEXECUTE_FETCH ? iterations : 0,
        autocommit: Boolean(flags & 1)
      });
    } else if (operation === CALL.LOB) {
      const request = readLobCall(reader);
      command = () => this.reply(Buffer.concat([this.lobs.answer(request), this.status()]));
    } else if (operation === CALL.FETCH) {
      const cursor = reader.int();
      const size = reader.int();
      command = () => this.sendRows(cursor, size, false);
    } else if (operation === CALL.COMMIT || operation === CALL.ROLLBACK) {
      command = () => {
        if (operation === CALL.COMMIT) this.session.commit();
        else this.session.rollback();
        this.reply(this.status());
      };
    } else if (operation === CALL.PING || operation === CALL.LOGOFF) {
      command = () => {
        if (operation === CALL.LOGOFF) {
          this.session.close();
          this.transition('logoff');
        }
        this.reply(this.status());
        if (operation === CALL.LOGOFF) this.close(true);
      };
    } else {
      reader.take(reader.remaining);
      command = () => { throw new OracleError(900); };
    }
    this.done(reader);
    applyPiggybacks();
    command();
  }

  removeCursor(id) {
    const statement = this.cursors.get(id);
    if (statement) this.cachedRows -= statement.rows.length;
    this.cursors.delete(id);
  }

  execute(request) {
    const previous = this.cursors.get(request.cursor);
    const sql = request.sql ?? previous?.sql;
    if (sql === undefined) throw new OracleError(1001);
    if (request.unsupported || request.rows === null || request.iterations < 0 || request.iterations > 1000) {
      throw new OracleError(902, 'unsupported bind type or execution mode');
    }
    const batch = !request.query && (request.rows.length > 1 || request.iterations > 1);
    if (batch) {
      const parameters = request.rows.length > 1 ? request.rows : Array.from({ length: request.iterations }, () => []);
      this.reply(this.status({ count: this.session.executeMany(sql, parameters, request) }));
      return;
    }

    const result = this.session.execute(sql, request.rows[0] ?? [], { ...request, localTimestamp: false });
    if (result.columns.length) {
      let id = request.cursor;
      if (id) this.removeCursor(id);
      else id = this.allocateCursor();
      if (result.rows.length + this.cachedRows > MAX_CACHED_ROWS) throw new OracleError(4030, 'too many pending result rows');
      this.cursors.set(id, { sql, query: true, metadata: request.metadata ?? previous?.metadata ?? [],
        columns: result.columns, rows: result.rows, offset: 0 });
      this.cachedRows += result.rows.length;
      if (request.parseOnly) {
        this.reply(Buffer.concat([describe(result.columns), this.status({ cursor: id })]));
      } else {
        const describeResult = Boolean(request.sql) || !previous || columnsChanged(previous.columns, result.columns);
        this.sendRows(id, request.prefetch, describeResult);
      }
    } else {
      // DML and DDL are kept uncached on the wire so each request carries its SQL and bind definitions.
      this.reply(this.status({ count: result.count }));
    }
  }

  allocateCursor() {
    if (this.cursors.size >= this.options.route.database.security.instance.openCursors) {
      throw new OracleError(1000, 'maximum open cursors exceeded');
    }
    do { this.cursorId = this.cursorId % MAX_CURSOR_ID + 1; } while (this.cursors.has(this.cursorId));
    return this.cursorId;
  }

  sendRows(id, requested, includeDescription) {
    const cursor = this.cursors.get(id);
    if (!cursor?.query || requested < 0) throw new OracleError(1001);
    const rows = cursor.rows.slice(cursor.offset, cursor.offset + Math.min(requested, MAX_FETCH));
    const end = cursor.offset + rows.length;
    const exhausted = end >= cursor.rows.length;
    const data = encodeRows(cursor.columns, rows, (value, type) => this.lobs.encode(value, type));
    this.reply(Buffer.concat([
      ...(includeDescription ? [describe(cursor.columns)] : []), data,
      this.status({ cursor: id, error: exhausted ? new OracleError(1403) : undefined })
    ]));
    cursor.offset = end;
    if (exhausted) {
      this.cachedRows -= cursor.rows.length;
      cursor.rows = [];
      cursor.offset = 0;
    }
  }
}

function validateDatabase({ password, sysPassword, systemPassword, authKey, user, service }) {
  if (typeof password !== 'string' || !password.trim() || Buffer.byteLength(password) > 255) {
    throw new Error('Set a database password of 1 to 255 bytes.');
  }
  if (['SYS', 'SYSTEM', 'PUBLIC'].includes(user.toUpperCase()) || !/^[a-z][a-z\d_$#]{0,127}$/i.test(user) || !serviceName.test(service)) {
    throw new Error('Invalid database user or service name.');
  }
  for (const [name, value] of [['SYS', sysPassword], ['SYSTEM', systemPassword]]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 128)) {
      throw new Error(`Set a ${name} password of 1 to 128 bytes.`);
    }
  }
  if (authKey !== undefined && (typeof authKey !== 'string' || authKey.length < 16)) {
    throw new Error('Set an authentication key of at least 16 characters.');
  }
}

function openDatabase({ file, user, ...config }) {
  const database = new Database(file, { bootstrap: user.toUpperCase() });
  try {
    database.security.configure(config);
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

function databaseFileIdentity(file) {
  if (file === ':memory:' || file === '') return;
  const path = file instanceof URL ? fileURLToPath(file) : file;
  const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
  return stat?.ino ? `${stat.dev}:${stat.ino}` : resolve(path.toString());
}

export async function startServer({
  file, user = 'APP', service = 'ORCLPDB1', password, sysPassword, systemPassword, authKey,
  databases = [], serviceAliases = {}, maxSessionsPerDatabase = 1, idleTimeoutMs = 0,
  host = '127.0.0.1',
  port = 1521,
  oci,
  onDiagnostic = () => {},
  onError = error => console.error(error),
  onListenerError = onError,
  onDatabaseError
}) {
  if (!Number.isInteger(maxSessionsPerDatabase) || maxSessionsPerDatabase < 1 || maxSessionsPerDatabase > 8) {
    throw new Error('maxSessionsPerDatabase must be between 1 and 8.');
  }
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 0) throw new Error('idleTimeoutMs must be a nonnegative integer.');
  const configs = [
    { file, user, service, password, sysPassword, systemPassword, authKey },
    ...databases.map(config => ({ user: 'APP', ...config }))
  ];
  if (configs.length > MAX_DATABASES) throw new Error(`The listener supports at most ${MAX_DATABASES} databases.`);
  const names = new Set();
  const files = new Set();
  for (const config of configs) {
    validateDatabase(config);
    const name = config.service.toUpperCase();
    if (names.has(name)) throw new Error(`Duplicate database service: ${name}.`);
    names.add(name);
    const identity = databaseFileIdentity(config.file);
    if (identity && files.has(identity)) throw new Error('Each database service needs a separate database file.');
    if (identity) files.add(identity);
  }
  if (oci) await checkOci(oci.python);
  const defaultService = service.toUpperCase();
  const aliases = new Map();
  for (const [alias, accounts] of Object.entries(serviceAliases)) {
    const name = alias.toUpperCase();
    if (!serviceName.test(name) || names.has(name)) throw new Error('Invalid or duplicate service alias.');
    const mapping = new Map(Object.entries(accounts).map(([account, target]) => [account.toUpperCase(), target.toUpperCase()]));
    if (!mapping.size || [...mapping.values()].some(target => !names.has(target))) throw new Error('Unknown alias database.');
    aliases.set(name, mapping);
  }
  const routes = new Map();
  const peers = new Set();
  const shared = configs.length > 1;
  let nextId = 0;
  let activeCount = 0;
  let closing;
  const createListener = PeerType => net.createServer(socket => {
    if (closing || peers.size - activeCount >= MAX_PENDING_CONNECTIONS) return socket.destroy();
    if (!shared && maxSessionsPerDatabase === 1) for (const peer of peers) peer.close();
    const connectionId = ++nextId;
    const options = { onError, oci,
      diagnostic(event) {
        onDiagnostic({ connection: connectionId, remote: socket.remoteAddress, service: options.requestedService,
          username: options.username, ...event });
      },
      select(name) {
        options.requestedService = name ? name.toUpperCase() : defaultService;
        options.alias = aliases.get(options.requestedService);
        options.route = routes.get(options.alias ? options.alias.values().next().value : options.requestedService);
        options.diagnostic({ event: 'connect_service', accepted: Boolean(options.route) });
        if (options.alias && options.route) return options.requestedService;
        return options.route?.service;
      },
      selectUser(username) {
        options.username = username.slice(0,128);
        options.diagnostic({ event: 'authentication_started' });
        const target = options.alias ? routes.get(options.alias.get(username.toUpperCase())) : options.route;
        if (!target) throw new OracleError(1017);
        if (maxSessionsPerDatabase > 1) {
          // A separate SQLite connection keeps transactions and session state independent.
          const database = new Database(target.config.file, { bootstrap: target.config.user.toUpperCase(), instance: target.database.security.instance });
          database.security.key = target.database.security.key;
          options.ownedDatabase = database;
          options.route = { database, service: options.requestedService, target };
        } else if (options.alias) {
          options.route = { database: target.database, service: options.requestedService, target };
        }
      },
      claim() {
        const route = options.route.target ?? options.route;
        if (maxSessionsPerDatabase > 1) {
          if (route.activePeers.size >= maxSessionsPerDatabase) throw new OracleError(18, 'maximum number of sessions exceeded');
          route.activePeers.add(peer);
          activeCount++;
          options.authenticated = true;
          options.diagnostic({ event: 'authenticated', concurrent_sessions: route.activePeers.size });
          return;
        }
        if (route.active) options.diagnostic({ event: 'previous_student_session_replaced',
          rolled_back_transaction: Boolean(route.active.session?.inTransaction) });
        route.active?.close();
        route.active = peer;
        activeCount++;
        options.authenticated = true;
        options.diagnostic({ event: 'authenticated' });
      }
    };
    const peer = new PeerType(socket, options, connectionId, closed => {
      peers.delete(closed);
      options.diagnostic({ event: 'session_closed', authenticated: Boolean(options.authenticated) });
      const route = options.route?.target ?? options.route;
      if (route?.activePeers.delete(closed)) activeCount--;
      options.ownedDatabase?.close();
      if (route?.active === closed) {
        route.active = undefined;
        activeCount--;
      }
    });
    peers.add(peer);
    if (idleTimeoutMs) socket.setTimeout(idleTimeoutMs, () => {
      options.diagnostic({ event: 'idle_session_closed', rolled_back_transaction: Boolean(peer.session?.inTransaction) });
      peer.close();
    });
  });
  const server = createListener(Peer);
  const ociServer = oci ? createListener(OciPeer) : undefined;
  const listeners = [];
  const listen = (listener, port) => new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen({ host, port }, () => {
      listener.off('error', reject);
      listener.on('error', onListenerError);
      listeners.push(listener);
      resolve();
    });
  });
  async function shutdown() {
    for (const peer of peers) peer.close();
    try {
      await Promise.all(listeners.map(listener => new Promise((resolve, reject) => {
        listener.close(error => error ? reject(error) : resolve());
      })));
    } finally {
      for (const route of routes.values()) route.database.close();
    }
  }
  try {
    files.clear();
    for (const config of configs) {
      const name = config.service.toUpperCase();
      const identity = databaseFileIdentity(config.file);
      if (identity && files.has(identity)) throw new Error('Each database service needs a separate database file.');
      try {
        routes.set(name, { database: openDatabase(config), service: name, config, activePeers: new Set() });
      } catch (error) {
        if (!onDatabaseError || name === defaultService) throw error;
        onDatabaseError(name, error);
        continue;
      }
      if (identity) files.add(databaseFileIdentity(config.file));
    }
    await listen(server, port);
    if (ociServer) await listen(ociServer, oci.port);
  } catch (error) {
    closing = shutdown();
    await closing;
    throw error;
  }
  return {
    address: server.address(),
    ociAddress: ociServer?.address(),
    services: [...routes.keys(), ...aliases.keys()],
    close() {
      closing ??= shutdown();
      return closing;
    }
  };
}
