import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Reader, ProtocolError, IncompletePacket, bytes, sized, int, TNS, packet, accept,
  encodeNumber, decodeNumber, encodeDate, decodeDate
} from '../src/wire.js';

test('TTC integer encodings, widths and packet truncation', () => {
  for (const value of [0, 1, 127, 128, 255, 256, 65536, -1, -256, 4294967295, Number.MAX_SAFE_INTEGER]) {
    const reader = new Reader(int(value));
    assert.equal(reader.int(8), value);
    assert.equal(reader.remaining, 0);
  }
  assert.throws(() => new Reader(Buffer.from([9])).int(8), ProtocolError);
  assert.throws(() => new Reader(Buffer.from([2, 5])).int(), IncompletePacket);
  assert.throws(() => int(1.1), ProtocolError);
});

test('short, NULL, long, multi-chunk, and double-length strings', () => {
  for (const length of [0, 1, 252, 253, 254, 8192, 32767, 32768, 66666]) {
    const value = Buffer.alloc(length, 0xaa);
    const reader = new Reader(bytes(value));
    assert.deepEqual(reader.bytes(), value);
    assert.equal(reader.remaining, 0);
    assert.deepEqual(new Reader(sized(value)).sized(), value);
  }
  assert.equal(new Reader(bytes(null)).bytes(), null);
  assert.throws(() => new Reader(Buffer.from([1, 2, 1, 0])).sized(), ProtocolError);
  assert.throws(() => new Reader(Buffer.from([254, 129, 2])).bytes(), ProtocolError);
  assert.throws(() => new Reader(Buffer.from([254, 1, 2, 5])).bytes(), IncompletePacket);
});

test('classic CONNECT framing and large SDU DATA framing', () => {
  const greeting = accept(8192, 0x0401);
  assert.equal(greeting.readUInt16BE(), greeting.length);
  assert.equal(greeting[4], TNS.ACCEPT);
  assert.equal(greeting.readUInt16BE(8), 318);
  assert.equal(greeting.readUInt16BE(10), 1);
  assert.equal(greeting.readUInt32BE(32), 8192);
  const data = packet(TNS.DATA, Buffer.from([5, 6, 7]), true, TNS.MORE);
  assert.equal(data.readUInt32BE(), 13);
  assert.equal(data[4], TNS.DATA);
  assert.equal(data.readUInt16BE(8), TNS.MORE);
  assert.deepEqual([...data.subarray(10)], [5, 6, 7]);
});

test('Oracle base-100 NUMBER examples and signed decimal round trips', () => {
  assert.deepEqual([...encodeNumber(0)], [128]);
  assert.deepEqual([...encodeNumber(1)], [193, 2]);
  assert.deepEqual([...encodeNumber(100)], [194, 2]);
  assert.deepEqual([...encodeNumber(-1)], [62, 100, 102]);
  assert.deepEqual([...encodeNumber(123.45)], [194, 2, 24, 46]);
  for (const value of [0, 1, -1, 100, -100, 1.25, -1.25, 0.001, -0.001, 12345,
    1e-130, -1e-130, 1e125, -1e125, 10n ** 18n, -(10n ** 18n), 9223372036854775807n]) {
    const result = decodeNumber(encodeNumber(value));
    assert.equal(typeof value === 'bigint' ? result : Number(result), value);
  }
  assert.throws(() => encodeNumber(1e126), { number: 1426 });
  assert.throws(() => decodeNumber(Buffer.from([193, 255])), ProtocolError);
});

test('Oracle DATE values use seven bytes and preserve seconds', () => {
  const date = '2024-02-29 23:58:57';
  const data = encodeDate(date);
  assert.deepEqual([...data], [120, 124, 2, 29, 24, 59, 58]);
  assert.equal(decodeDate(data), date);
  assert.throws(() => decodeDate(Buffer.alloc(8)), ProtocolError);
});
