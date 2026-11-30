import { decimal, numberBytes, numberText, sqliteDecimal } from './number.js';
import { isTimestampType, timestampLiteral } from './timestamps.js';
import { isLob } from './lob.js';
import { OracleError } from './errors.js';

export const TNS = Object.freeze({ CONNECT: 1, ACCEPT: 2, REFUSE: 4, DATA: 6, MARKER: 12, MORE: 32, EOF: 64 });
export const TTC = Object.freeze({ PROTOCOL: 1, TYPES: 2, CALL: 3, ERROR: 4, ROW: 7, RETURN: 8, LOB_DATA: 14, DESCRIBE: 16, PIGGYBACK: 17 });
export const FIELD_VERSION = 16;
export const AL32UTF8 = 873;
export const SDU = 8192;
export const MAX_REQUEST = 1024 * 1024;
const NULL = 255;
const LONG = 254;

export class IncompletePacket extends Error {}
export class ProtocolError extends Error {}

export class Reader {
  constructor(data) {
    this.data = data;
    this.offset = 0;
  }

  get remaining() { return this.data.length - this.offset; }

  take(length) {
    if (length > this.remaining) throw new IncompletePacket();
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  byte() { return this.take(1)[0]; }
  u16() { return this.take(2).readUInt16BE(); }

  int(max = 4) {
    const prefix = this.byte();
    const size = prefix & 127;
    if (size > max) throw new ProtocolError('invalid integer width');
    const bytes = this.take(size);
    let number = 0;
    for (const byte of bytes) number = number * 256 + byte;
    if (!Number.isSafeInteger(number)) throw new ProtocolError('integer exceeds safe range');
    return prefix & 128 ? -number : number;
  }

  bytes() {
    const length = this.byte();
    if (length === NULL) return null;
    if (length !== LONG) return this.take(length);
    const pieces = [];
    let size = 0;
    for (let length = this.int(); length !== 0; length = this.int()) {
      size += length;
      if (length < 0 || size > MAX_REQUEST) throw new ProtocolError('invalid chunk length');
      pieces.push(this.take(length));
    }
    return Buffer.concat(pieces, size);
  }

  sized() {
    const length = this.int();
    if (length === 0) return Buffer.alloc(0);
    const value = this.bytes();
    if (value?.length !== length) throw new ProtocolError('incorrect TTC byte length');
    return value;
  }
}

export const byte = (...values) => Buffer.from(values);
const zeros = count => Buffer.alloc(count);

export function int(value = 0) {
  if (!Number.isSafeInteger(value)) throw new ProtocolError('invalid integer');
  const bytes = [];
  let magnitude = Math.abs(value);
  while (magnitude > 0) {
    bytes.unshift(magnitude % 256);
    magnitude = Math.floor(magnitude / 256);
  }
  return byte(bytes.length | (value < 0 ? 128 : 0), ...bytes);
}

export function bytes(value) {
  if (value === null) return byte(NULL);
  const data = Buffer.from(value);
  if (data.length <= 252) return Buffer.concat([byte(data.length), data]);
  const parts = [byte(LONG)];
  for (let i = 0; i < data.length; i += 32767) {
    const chunk = data.subarray(i, i + 32767);
    parts.push(int(chunk.length), chunk);
  }
  return Buffer.concat([...parts, int()]);
}

export function sized(value) {
  const data = Buffer.from(value);
  return data.length === 0 ? int() : Buffer.concat([int(data.length), bytes(data)]);
}

export function packet(type, body, large = true, flags = 0) {
  const data = type === TNS.DATA && large;
  const header = zeros(data ? 10 : 8);
  const length = header.length + body.length;
  if (large) header.writeUInt32BE(length);
  else header.writeUInt16BE(length);
  header[4] = type;
  if (data) header.writeUInt16BE(flags, 8);
  return Buffer.concat([header, body]);
}

export function accept(sdu, options) {
  const body = zeros(37);
  body.writeUInt16BE(318);
  body.writeUInt16BE(options & ~0x0400, 2);
  body.writeUInt16BE(0x0100, 8);
  body.writeUInt16BE(45, 12);
  body[14] = 0x41;
  body[15] = 0x01;
  body.writeUInt32BE(sdu, 24);
  body.writeUInt32BE(sdu, 28);
  return packet(TNS.ACCEPT, body, false);
}

export function refuse(code) {
  const detail = Buffer.from(`(DESCRIPTION=(VSNNUM=352321536)(ERR=${code}))`);
  const head = byte(34, 0, detail.length >> 8, detail.length & 255);
  return packet(TNS.REFUSE, Buffer.concat([head, detail]), false);
}

export function protocolReply() {
  const format = zeros(12);
  format.writeUInt32BE(8);
  format[4] = 1;
  format.writeUInt16BE(AL32UTF8, 7);
  format.writeUInt16BE(2000, 9);
  const caps = zeros(64);
  caps[7] = FIELD_VERSION;
  return Buffer.concat([
    byte(TTC.PROTOCOL, 6, 0), Buffer.from('Oracle Lite\0'),
    byte(AL32UTF8 & 255, AL32UTF8 >> 8, 1, 0, 0, 0, format.length),
    format, bytes(caps), bytes(zeros(8))
  ]);
}

export function readTypes(reader) {
  if (reader.byte() !== TTC.TYPES) throw new ProtocolError('expected TTC datatype negotiation');
  reader.take(5);
  const caps = reader.bytes();
  reader.bytes();
  if (caps?.[7] !== FIELD_VERSION) throw new ProtocolError('unsupported TTC field version');
  while (reader.u16() !== 0) {
    if (reader.u16() !== 0) reader.take(4);
  }
}

export function typesReply() {
  const types = [[1, 1], [2, 10], [12, 10], [23, 1], [96, 1], [180, 10], [181, 10], [231, 10]];
  const result = Buffer.alloc(1 + types.length * 8 + 2);
  result[0] = TTC.TYPES;
  for (const [index, [code, representation]] of types.entries()) {
    const offset = 1 + 8 * index;
    result.writeUInt16BE(code, offset);
    result.writeUInt16BE(code, offset + 2);
    result.writeUInt16BE(representation, offset + 4);
  }
  return result;
}

export function status({ error, count = 0, cursor = 0, inTransaction = false } = {}) {
  const code = error?.number ?? 0;
  const position = Math.min(error?.offset ?? 0, 32767);
  return Buffer.concat([
    byte(TTC.ERROR), int((code ? 1 : 0) | (inTransaction ? 2 : 0)),
    int(), int(count), int(code), int(), int(), int(cursor), int(position),
    zeros(6), zeros(5), zeros(4), int(1), zeros(4),
    int(code), int(count), zeros(2),
    ...(error ? [bytes(error.message)] : [])
  ]);
}

export function returnParameters(pairs) {
  return Buffer.concat([
    byte(TTC.RETURN), int(pairs.length),
    ...pairs.flatMap(([key, value, flag = 1]) => [sized(key), sized(value), int(flag)])
  ]);
}

function describeColumn(column) {
  const text = column.type === 1 || column.type === 96 || column.type === 112;
  const form = column.charsetForm ?? Number(text);
  return Buffer.concat([
    byte(column.type, 0, column.precision ?? 0, column.scale ?? (column.type === 2 ? 129 : 0)),
    int(column.size), zeros(4), int(form === 2 ? 2000 : text ? AL32UTF8 : 0), byte(form),
    int(text ? column.charSize ?? column.size : 0), int(),
    byte(column.nullable === false ? 0 : 1, 0), sized(column.name), zeros(4)
  ]);
}

export function describe(columns) {
  return Buffer.concat([
    byte(TTC.DESCRIBE, 0), int(columns.reduce((sum, column) => sum + column.size, 0)),
    int(columns.length), byte(1), ...columns.map(describeColumn), zeros(6)
  ]);
}

export function encodeNumber(value) {
  return numberBytes(value);
}

function decodedNumberText(data) {
  try {
    return numberText(data);
  } catch (error) {
    if (error instanceof RangeError) throw new ProtocolError('invalid Oracle NUMBER');
    throw error;
  }
}

export function decodeNumber(data) {
  const text = decodedNumberText(data);
  if (!text.includes('.')) {
    const exact = BigInt(text);
    if (text !== '0' && BigInt.asIntN(64, exact) === exact) return exact;
  }
  return Number(text);
}

export function decodeNumberBind(data) {
  return sqliteDecimal(decimal(decodedNumberText(data)));
}

export function encodeDate(value) {
  const date = new Date(String(value).replace(' ', 'T') + 'Z');
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year)) throw new OracleError(1861);
  return byte(Math.floor(year / 100) + 100, year % 100 + 100, date.getUTCMonth() + 1,
    date.getUTCDate(), date.getUTCHours() + 1, date.getUTCMinutes() + 1, date.getUTCSeconds() + 1);
}

export function decodeDate(data) {
  if (data.length !== 7) throw new ProtocolError('invalid Oracle DATE');
  const year = (data[0] - 100) * 100 + data[1] - 100;
  const pad = value => String(value).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${pad(data[2])}-${pad(data[3])} ${pad(data[4] - 1)}:${pad(data[5] - 1)}:${pad(data[6] - 1)}`;
}

export function encodeTimestamp(value, type) {
  const result = Buffer.alloc(type === 181 ? 13 : 11);
  encodeDate(value.slice(0, 19)).copy(result);
  result.writeUInt32BE(Number(value.slice(20, 29)), 7);
  if (type === 181) {
    const offset = value.slice(29) || '+00:00';
    const direction = offset[0] === '-' ? -1 : 1;
    result[11] = 20 + direction * Number(offset.slice(1, 3));
    result[12] = 60 + direction * Number(offset.slice(4, 6));
  }
  return result;
}

export function decodeTimestamp(data, type) {
  if (type === 181 ? data.length !== 13 : data.length !== 7 && data.length !== 11) {
    throw new ProtocolError('invalid Oracle TIMESTAMP');
  }
  const wall = decodeDate(data.subarray(0, 7));
  const nanos = data.length >= 11 ? data.readUInt32BE(7) : 0;
  if (nanos > 999999999) throw new ProtocolError('invalid Oracle TIMESTAMP fraction');
  const value = timestampLiteral(wall + '.' + String(nanos).padStart(9, '0'));
  if (type !== 181) return type === 231 ? value + 'Z' : value;
  if (data[11] & 128) throw new ProtocolError('unsupported Oracle TIMESTAMP timezone region');
  const hour = (data[11] & 63) - 20;
  const minute = data[12] - 60;
  if (hour < -12 || hour > 14 || Math.abs(minute) > 59) throw new ProtocolError('invalid Oracle TIMESTAMP offset');
  const pad = number => String(Math.abs(number)).padStart(2, '0');
  return value + (hour < 0 || minute < 0 ? '-' : '+') + pad(hour) + ':' + pad(minute);
}

function valueBytes(value, type) {
  if (value === null || value === '') return bytes(null);
  if (type === 2) return bytes(encodeNumber(value));
  if (type === 12) return bytes(encodeDate(value));
  if (isTimestampType(type)) return bytes(encodeTimestamp(value, type));
  if (type === 23) return bytes(value);
  return bytes(String(value));
}

export function encodeRows(columns, rows, lob) {
  return Buffer.concat(rows.flatMap(row => [
    byte(TTC.ROW), ...row.map((value, index) => {
      const { type } = columns[index];
      return isLob(type) ? lob(value, type) : valueBytes(value, type);
    })
  ]));
}
