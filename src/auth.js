import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { ProtocolError, returnParameters } from './wire.js';

const VGEN = 4096;
const SDER = 3;
const VERIFIER_12C = 0x4815;
const IV = Buffer.alloc(16);
const hex = value => value.toString('hex').toUpperCase();

function crypt(key, value, encrypt, padding = false) {
  const cipher = encrypt
    ? createCipheriv('aes-256-cbc', key, IV)
    : createDecipheriv('aes-256-cbc', key, IV);
  cipher.setAutoPadding(padding);
  return Buffer.concat([cipher.update(value), cipher.final()]);
}

export const PASSWORD_LOGON = 0x101;
export const SYSDBA_LOGON = 0x20;

export function readAuth(reader) {
  const hasUser = reader.byte();
  const userLength = reader.int();
  const mode = reader.int();
  reader.byte();
  const count = reader.int();
  reader.take(2);
  if (count > 128 || count < 0) throw new ProtocolError('invalid authentication parameter count');
  const username = hasUser ? reader.bytes()?.toString('utf8') ?? '' : '';
  if (Buffer.byteLength(username) !== userLength) throw new ProtocolError('invalid username length');
  const values = new Map();
  for (let index = 0; index < count; index++) {
    const key = reader.sized().toString('utf8');
    const value = reader.sized().toString('utf8');
    reader.int();
    values.set(key, value);
  }
  return { username, mode, values };
}

export class PasswordChallenge {
  constructor(password) {
    this.password = Buffer.from(password);
    this.salt = randomBytes(16);
    this.sessionSalt = randomBytes(16);
    this.serverKey = randomBytes(32);
    const speedySalt = Buffer.concat([this.salt, Buffer.from('AUTH_PBKDF2_SPEEDY_KEY')]);
    const speedy = pbkdf2Sync(this.password, speedySalt, VGEN, 64, 'sha512');
    this.encryptionKey = createHash('sha512').update(speedy).update(this.salt).digest().subarray(0, 32);
  }

  response() {
    return returnParameters([
      ['AUTH_SESSKEY', hex(crypt(this.encryptionKey, this.serverKey, true))],
      ['AUTH_VFR_DATA', hex(this.salt), VERIFIER_12C],
      ['AUTH_PBKDF2_CSK_SALT', hex(this.sessionSalt)],
      ['AUTH_PBKDF2_VGEN_COUNT', String(VGEN)],
      ['AUTH_PBKDF2_SDER_COUNT', String(SDER)]
    ]);
  }

  verify(values) {
    const client = values.get('AUTH_SESSKEY') ?? '';
    const encrypted = values.get('AUTH_PASSWORD') ?? '';
    if (!/^[0-9a-f]{64}$/i.test(client) || !/^(?:[0-9a-f]{32}){2,18}$/i.test(encrypted)) return null;
    const clientKey = crypt(this.encryptionKey, Buffer.from(client, 'hex'), false);
    const material = hex(Buffer.concat([clientKey, this.serverKey]));
    const key = pbkdf2Sync(material, this.sessionSalt, SDER, 32, 'sha512');
    try {
      const plain = crypt(key, Buffer.from(encrypted, 'hex'), false, true).subarray(16);
      if (plain.length === this.password.length && timingSafeEqual(plain, this.password)) return key;
    } catch (error) {
      if (error.code !== 'ERR_OSSL_BAD_DECRYPT') throw error;
    }
    return null;
  }

  static finish(key, id, service) {
    const proof = crypt(key, Buffer.concat([randomBytes(16), Buffer.from('SERVER_TO_CLIENT')]), true, true);
    return returnParameters([
      ['AUTH_SVR_RESPONSE', hex(proof)],
      ['AUTH_VERSION_NO', String((21 << 24) | (3 << 16))],
      ['AUTH_SESSION_ID', String(id)],
      ['AUTH_SERIAL_NUM', String(id)],
      ['AUTH_MAX_OPEN_CURSORS', '300'],
      ['AUTH_MAX_IDEN_LENGTH', '128'],
      ['AUTH_INSTANCENAME', 'ORCL'],
      ['AUTH_SC_DBUNIQUE_NAME', 'ORCL'],
      ['AUTH_SC_REAL_DBUNIQUE_NAME', 'ORCL'],
      ['AUTH_SC_SERVICE_NAME', service],
      ['AUTH_SC_DB_DOMAIN', '']
    ]);
  }
}
