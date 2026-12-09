import { decimal, sqliteDecimal } from './number.js';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PASSWORD_LOGON, SYSDBA_LOGON } from './auth.js';
import { OracleError } from './errors.js';
import { timestampLiteral } from './timestamps.js';
import { createHash } from 'node:crypto';

const worker = fileURLToPath(new URL('./oci-worker.py', import.meta.url));
const MAX_LINE = 4 * 1024 * 1024;
const transitions = Object.freeze({
  login: { open: 'ready', close: 'closed' },
  ready: { close: 'closed' }
});

function environment() {
  const env = { ...process.env };
  for (const key of ['PASSWORD', 'SYS_PASSWORD', 'SYSTEM_PASSWORD', 'AUTH_KEY']) delete env['ORACLE_LITE_' + key];
  return env;
}

export async function checkOci(python) {
  try {
    await promisify(execFile)(python, ['-B', '-u', worker, '--check'], { timeout: 15000, env: environment() });
  } catch (error) {
    const detail = error.stderr?.trim().split('\n').at(-1) || error.code || error.message;
    throw new Error(`OCI listener could not load its Python adapter: ${detail}`, { cause: error });
  }
}

function encode(_key, value) {
  if (typeof value === 'bigint') return { integer: String(value) };
  if (value instanceof Uint8Array) return { raw: Buffer.from(value).toString('base64') };
  return value;
}

function decode(value) {
  if (value === null || typeof value !== 'object') return value;
  if ('integer' in value) return BigInt(value.integer);
  if ('decimal' in value) return sqliteDecimal(decimal(value.decimal));
  if ('timestamp' in value) {
    const date = timestampLiteral(value.timestamp);
    return value.type === 231 ? date.slice(0, 29) + 'Z' : date;
  }
  if ('raw' in value) return Buffer.from(value.raw, 'base64');
  throw new OracleError(902);
}

export class OciPeer {
  constructor(socket, options, id, onClose) {
    this.socket = socket;
    this.options = options;
    this.id = id;
    this.onClose = onClose;
    this.state = 'login';
    this.pending = '';
    const child = this.child = spawn(options.oci.python, ['-B', '-u', worker], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: environment()
    });
    const transport = child.stdio[3];
    const close = () => this.close();
    socket.setNoDelay(true);
    this.handshakeTimer = setTimeout(() => {
      options.diagnostic?.({event:'handshake_timeout'});
      close();
    }, 20000);
    socket.on('error', close);
    socket.once('close', close);
    child.on('error', error => {
      if (this.state !== 'closed') options.onError(error);
      close();
    });
    child.stdin.on('error', () => socket.destroySoon());
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', message => {
      if (this.state === 'closed') return;
      try {
        const diagnostic = JSON.parse(message.trim());
        if (diagnostic.event === 'native_protocol_error') {
          options.diagnostic?.({...diagnostic,session_state:this.state});
          return;
        }
      } catch { /* Unexpected adapter errors retain their original diagnostic. */ }
      options.onError(new Error(message.trimEnd()));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.receive(chunk));
    transport.on('error', () => socket.destroySoon());
    socket.pipe(transport);
    transport.pipe(socket, { end: false });
    transport.once('end', () => socket.destroySoon());
    child.stdin.write(JSON.stringify({ id }) + '\n');
  }

  transition(event) {
    const next = transitions[this.state]?.[event];
    if (!next) throw new OracleError(1012, 'not logged on');
    this.state = next;
  }

  receive(chunk) {
    if (this.state === 'closed') return;
    this.pending += chunk;
    if (this.pending.length > MAX_LINE) return this.close();
    let end;
    while ((end = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, end);
      this.pending = this.pending.slice(end + 1);
      let request;
      try {
        request = JSON.parse(line);
        const result = this.dispatch(request);
        this.child.stdin.write(JSON.stringify({ result }, encode) + '\n');
      } catch (error) {
        if (!(error instanceof OracleError)) {
          this.options.onError(error);
          this.close();
          return;
        }
        if ((this.reportedErrors ?? 0) < 12) {
          this.reportedErrors = (this.reportedErrors ?? 0) + 1;
          const verb = request?.sql?.trim().split(/\s+/)[0]?.toUpperCase();
          const statement = ['SELECT','WITH','BEGIN','DECLARE','ALTER','CREATE','DROP','INSERT','UPDATE','DELETE','CALL','COMMIT','ROLLBACK','SET','GRANT','REVOKE'].includes(verb) ? verb : 'OTHER';
          this.options.diagnostic?.({ event:'oracle_error', operation:request?.op, code:error.number,
            statement:request?.sql ? statement : undefined,
            sql_sha256:request?.sql ? createHash('sha256').update(request.sql).digest('hex') : undefined });
        }
        const detail = {
          code: error.number,
          message: error.message.replace(/^ORA-\d+: /, ''),
          offset: error.offset ? error.offset - 1 : null,
          rowcount: error.rowcount ?? 0
        };
        this.child.stdin.write(JSON.stringify({ error: detail }) + '\n');
      }
    }
  }

  dispatch({ op, sql, binds, rows, username, mode, timeZone, service: requestedService }) {
    if (op === 'route' && this.state === 'login' && !this.options.route) {
      return this.options.select(requestedService);
    }
    if (op === 'credentials' && this.state === 'login') this.options.selectUser?.(username);
    const { service, database } = this.options.route;
    if (op === 'credentials' && this.state === 'login') {
      const account = database.security.credentials(username);
      this.login = account?.name;
      return account?.password;
    }
    if (op === 'open' && this.state === 'login') {
      if (!this.login || !Number.isInteger(mode) || (mode & ~(PASSWORD_LOGON | SYSDBA_LOGON))) throw new OracleError(1017);
      const logon = database.security.logon(this.login, Boolean(mode & SYSDBA_LOGON));
      this.options.claim();
      this.session = database.openSession({ ...logon, service, id: this.id });
      this.ociTimeZone = timeZone ?? '+00:00';
      this.session.setTimeZone(this.ociTimeZone);
      this.login = undefined;
      this.transition('open');
      clearTimeout(this.handshakeTimer);
      return;
    }
    if (this.state !== 'ready') throw new OracleError(1012, 'not logged on');
    switch (op) {
      case 'open_cursor_limit':
        return database.security.instance.openCursors;
      case 'execute': case 'parse':
        return this.session.execute(sql, binds.map(decode), { parseOnly: op === 'parse',
          returnBinds: op === 'execute', ociTimeZone: this.ociTimeZone });
      case 'batch':
        if (rows.length > 1000) throw new OracleError(902, 'too many batch iterations');
        return this.session.executeMany(sql, rows.map(row => row.map(decode)), { autocommit: false });
      case 'commit':
        return this.session.commit();
      case 'rollback':
        return this.session.rollback();
      default:
        throw new OracleError(900);
    }
  }

  close() {
    if (this.state === 'closed') return;
    this.transition('close');
    clearTimeout(this.handshakeTimer);
    try {
      this.session?.close();
    } catch (error) {
      this.options.onError(error);
    } finally {
      this.pending = '';
      this.socket.destroy();
      for (const stream of this.child.stdio) stream.destroy();
      this.child.kill();
      this.onClose(this);
    }
  }
}
