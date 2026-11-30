import { randomBytes } from 'node:crypto';
import { fail } from './errors.js';
import { byte, bytes, int, ProtocolError, TTC } from './wire.js';

const operation = Object.freeze({ LENGTH: 1, READ: 2, CHUNK_SIZE: 0x4000 });
const CHUNK_SIZE = 8132;
const LOCATOR_LENGTH = 38;
const MAX_LOCATORS = 8192;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

export function readLobCall(reader) {
  const sourcePresent = reader.byte();
  const size = reader.int();
  const destination = reader.byte();
  const destinationLength = reader.int();
  reader.int(); // Legacy source offset.
  reader.int(); // Legacy destination offset.
  const charsetPresent = reader.byte();
  reader.take(2); // Legacy amount and null-indicator pointers.
  const method = reader.int();
  const scnPointer = reader.byte();
  const scnLength = reader.int();
  const offset = reader.int(8);
  reader.int(8); // Destination offset.
  const hasAmount = reader.byte();
  const array = Array.from({ length: 3 }, () => [reader.byte(), reader.int()]);
  if (!sourcePresent || size < 0 || size > 256) throw new ProtocolError('invalid LOB source locator');
  const locator = reader.take(size);
  if (charsetPresent) reader.int(2);
  const amount = hasAmount ? reader.int(8) : null;
  if (![operation.READ, operation.LENGTH, operation.CHUNK_SIZE].includes(method)
      || destination || destinationLength || charsetPresent || scnPointer || scnLength || array.some(slot => slot.some(Boolean))) {
    // Mutation requests may have a payload after the header.
    reader.take(reader.remaining);
    return { unsupported: true };
  }
  return { locator, method, offset, amount };
}

export class LobLocators {
  constructor() {
    this.entries = new Map();
    this.total = 0;
  }

  encode(value, type) {
    if (value === null || value === undefined) return int();
    const locator = Buffer.alloc(LOCATOR_LENGTH);
    // The locator's charset flag tells the client that a CLOB is sent as UTF-16BE.
    locator[6] = type === 112 ? 0x80 : 0;
    randomBytes(24).copy(locator, 8);
    const size = type === 112 ? value.length * 2 : value.length;
    if (size > MAX_CACHE_BYTES) fail(4030, 'LOB exceeds the supported result size');
    while (this.entries.size >= MAX_LOCATORS || this.total + size > MAX_CACHE_BYTES) {
      const oldest = this.entries.keys().next().value;
      this.total -= this.entries.get(oldest).size;
      this.entries.delete(oldest);
    }
    this.entries.set(locator.toString('hex'), { type, size, value });
    this.total += size;
    return Buffer.concat([int(locator.length), int(value.length), int(CHUNK_SIZE), bytes(locator)]);
  }

  answer({ locator, method, offset, amount, unsupported }) {
    if (unsupported) fail(22275, 'invalid LOB locator specified for this operation');
    const key = locator.toString('hex');
    const entry = this.entries.get(key);
    if (!entry) fail(22275, 'invalid LOB locator specified');
    this.entries.delete(key);
    this.entries.set(key, entry);
    const { type, value } = entry;
    const echo = Buffer.concat([byte(TTC.RETURN), locator]);
    if (method === operation.LENGTH) return Buffer.concat([echo, int(value.length)]);
    if (method === operation.CHUNK_SIZE) return Buffer.concat([echo, int(CHUNK_SIZE)]);
    if (offset < 1 || amount === null || amount < 0) fail(21560, 'argument is null, invalid, or out of range');
    const index = offset - 1;
    let end = index + Math.min(amount, value.length);
    if (type === 112) {
      const high = pos => value.charCodeAt(pos) >= 0xD800 && value.charCodeAt(pos) <= 0xDBFF;
      if (index > 0 && high(index - 1)) fail(22831, 'offset or offset+amount does not land on character boundary');
      if (high(end - 1)) end--;
    }
    const data = type === 112 ? Buffer.from(value.slice(index, end), 'utf16le').swap16() : value.subarray(index, end);
    return Buffer.concat([byte(TTC.LOB_DATA), bytes(data), echo, int(type === 112 ? data.length / 2 : data.length)]);
  }

  clear() {
    this.entries.clear();
    this.total = 0;
  }
}
