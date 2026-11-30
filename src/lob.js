import { fail } from './errors.js';
import { isPackedNumber, exactOutput, decimal, scaleTo } from './number.js';

export const lobTypes = Object.freeze({ CLOB: 112, NCLOB: 112, BLOB: 113 });
export const isLob = type => type === 112 || type === 113;

export function lobType(name) {
  if (!Object.hasOwn(lobTypes, name)) return null;
  return { name, type: lobTypes[name], size: 4000, ...(name === 'NCLOB' ? { charsetForm: 2 } : {}) };
}

export function toCharacterLob(value) {
  if (value === null) return null;
  if (isPackedNumber(value)) return String(exactOutput(value));
  if (value instanceof Uint8Array) fail(932, 'inconsistent datatypes');
  return String(value);
}

export function toBinaryLob(value) {
  if (value === null) return null;
  if (value instanceof Uint8Array && !isPackedNumber(value)) return value;
  if (typeof value !== 'string') fail(932, 'inconsistent datatypes');
  if (!/^[\da-f]+$/i.test(value)) fail(1465, 'invalid hex number');
  const hex = value.length % 2 ? '0' + value : value;
  return Buffer.from(hex, 'hex');
}

export function lobLength(value) {
  return value?.length ?? null;
}

export function lobSubstring(value, amount = 32767, offset = 1) {
  if ([value, amount, offset].includes(null)) return null;
  const count = scaleTo(decimal(amount), 0);
  const start = scaleTo(decimal(offset), 0) - 1n;
  if (count < 1n || count > 32767n || start < 0n || start >= value.length) return null;
  if (value instanceof Uint8Array) {
    const raw = value.subarray(Number(start), Number(start + count));
    if (raw.length > 2000) fail(6502);
    return raw;
  }
  const first = Number(start);
  let last = Number(start + count);
  const highSurrogate = code => code >= 0xD800 && code <= 0xDBFF;
  if (first && highSurrogate(value.charCodeAt(first - 1))) fail(22831, 'offset or offset+amount does not land on character boundary');
  if (highSurrogate(value.charCodeAt(last - 1))) last--;
  const out = value.slice(first, last);
  if (Buffer.byteLength(out) > 4000) fail(6502);
  return out || null;
}
