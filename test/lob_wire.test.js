import assert from 'node:assert/strict';
import test from 'node:test';
import { LobLocators, readLobCall } from '../src/lob-wire.js';
import { byte, bytes, IncompletePacket, int, ProtocolError, Reader, TTC } from '../src/wire.js';

const length = 1;
const read = 2;
const write = 0x40;
const chunkSize = 0x4000;
const clob = 112;
const blob = 113;

function describeLocator(cache, value, type) {
  const description = new Reader(cache.encode(value, type));
  const width = description.int();
  if (width === 0) {
    assert.equal(description.remaining, 0);
    return null;
  }
  const size = description.int(8);
  const chunk = description.int();
  const locator = description.bytes();
  assert.equal(locator.length, width);
  assert.equal(description.remaining, 0);
  return { size, chunk, locator };
}

function readValue(cache, locator, offset, amount, expectedAmount) {
  const reply = new Reader(cache.answer({ locator, method: read, offset, amount }));
  assert.equal(reply.byte(), TTC.LOB_DATA);
  const value = reply.bytes();
  assert.equal(reply.byte(), TTC.RETURN);
  assert.deepEqual(reply.take(locator.length), locator);
  assert.equal(reply.int(8), expectedAmount);
  assert.equal(reply.remaining, 0);
  return value;
}

function lobCall({ locator, method, offset = 0, amount = null, source = 1, scn = false, payload = Buffer.alloc(0) }) {
  return Buffer.concat([
    byte(source), int(locator.length), byte(0), int(), int(), int(), byte(0, 0, 0), int(method),
    byte(Number(scn)), int(), int(offset), int(), byte(Number(amount !== null)),
    byte(0), int(), byte(0), int(), byte(0), int(), locator,
    ...(amount === null ? [] : [int(amount)]), payload
  ]);
}

test('LOB calls decode exact lengths and reject incomplete or unsupported requests', () => {
  const locator = Buffer.from('locator');
  const packet = lobCall({ locator, method: read, offset: 257, amount: 65536 });
  for (let length = 0; length < packet.length; length++) {
    assert.throws(() => readLobCall(new Reader(packet.subarray(0, length))), IncompletePacket, `truncated at byte ${length}`);
  }
  const reader = new Reader(packet);
  assert.deepEqual(readLobCall(reader), { locator, method: read, offset: 257, amount: 65536 });
  assert.equal(reader.remaining, 0);
  assert.throws(() => readLobCall(new Reader(lobCall({ locator, method: read, source: 0 }))), ProtocolError);
  assert.throws(() => readLobCall(new Reader(lobCall({ locator: Buffer.alloc(257), method: read }))), ProtocolError);
  for (const unsupported of [
    { locator, method: write, offset: 1, amount: 4, payload: Buffer.concat([byte(TTC.LOB_DATA), bytes('data')]) },
    { locator, method: read, scn: true }
  ]) {
    const rejected = new Reader(lobCall(unsupported));
    const request = readLobCall(rejected);
    assert.deepEqual(request, { unsupported: true });
    assert.equal(rejected.remaining, 0);
    assert.throws(() => new LobLocators().answer(request), { number: 22275 });
  }
});

test('LOB locators distinguish null, empty and nonempty values across repeated reads', () => {
  const cache = new LobLocators();
  assert.equal(describeLocator(cache, null, clob), null);
  for (const [value, type] of [['', clob], [Buffer.alloc(0), blob]]) {
    const { size, locator } = describeLocator(cache, value, type);
    assert.equal(size, 0);
    assert.deepEqual(readValue(cache, locator, 1, 100, 0), Buffer.alloc(0));
  }
  const character = describeLocator(cache, 'A😀Z', clob);
  const binary = describeLocator(cache, Buffer.of(255, 0, 254, 0), blob);
  const calls = [
    [character, length, 4], [binary, length, 4], [character, chunkSize, character.chunk]
  ];
  for (const [{ locator }, method, expected] of calls) {
    const reply = new Reader(cache.answer({ locator, method }));
    assert.equal(reply.byte(), TTC.RETURN);
    assert.deepEqual(reply.take(locator.length), locator);
    assert.equal(reply.int(), expected);
    assert.equal(reply.remaining, 0);
  }
  assert.deepEqual(readValue(cache, character.locator, 2, 2, 2), Buffer.from('😀', 'utf16le').swap16());
  assert.deepEqual(readValue(cache, binary.locator, 2, 2, 2), Buffer.of(0, 254));
  assert.deepEqual(readValue(cache, character.locator, 1, 2, 1), Buffer.of(0, 65));
  assert.deepEqual(readValue(cache, binary.locator, 5, 1, 0), Buffer.alloc(0));
  assert.deepEqual(readValue(cache, character.locator, 5, 1, 0), Buffer.alloc(0));
  assert.throws(() => cache.answer({ locator: character.locator, method: read, offset: 3, amount: 1 }), { number: 22831 });
  for (const [offset, amount] of [[0, 2], [1, -1], [1, null]]) {
    assert.throws(() => cache.answer({ locator: binary.locator, method: read, offset, amount }), { number: 21560 });
  }
  const forged = Buffer.from(binary.locator);
  forged[forged.length - 1] ^= 1;
  assert.throws(() => cache.answer({ locator: forged, method: length }), { number: 22275 });
  assert.throws(() => new LobLocators().answer({ locator: binary.locator, method: length }), { number: 22275 });
  cache.clear();
  assert.throws(() => cache.answer({ locator: binary.locator, method: length }), { number: 22275 });
});

test('LOB cache evicts least recently used locators at its count and byte limits', () => {
  const cache = new LobLocators();
  const { locator: retained } = describeLocator(cache, '', clob);
  const { locator: expired } = describeLocator(cache, '', clob);
  for (let index = 2; index < 8192; index++) describeLocator(cache, '', clob);
  assert.deepEqual(readValue(cache, retained, 1, 1, 0), Buffer.alloc(0));
  describeLocator(cache, '', clob);
  assert.throws(() => cache.answer({ locator: expired, method: length }), { number: 22275 });
  assert.doesNotThrow(() => cache.answer({ locator: retained, method: length }));

  cache.clear();
  const budget = 16 * 1024 * 1024;
  const { locator: atLimit } = describeLocator(cache, Buffer.alloc(budget), blob);
  assert.throws(() => cache.encode(Buffer.alloc(budget + 1), blob), { number: 4030 });
  assert.deepEqual(readValue(cache, atLimit, budget, 1, 1), Buffer.alloc(1));
  const { locator: newEntry } = describeLocator(cache, 'ok', clob);
  assert.throws(() => cache.answer({ locator: atLimit, method: length }), { number: 22275 });
  assert.doesNotThrow(() => cache.answer({ locator: newEntry, method: length }));
});
