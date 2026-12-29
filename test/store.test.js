import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import * as Y from 'yjs';

import { deriveStoreId, fromBase64Url } from '../src/crypto.js';
import { EncryptedProvider } from '../src/provider.js';
import { LIMITS, Rooms } from '../src/server/rooms.js';
import { STORE_LIMITS, SessionStore } from '../src/server/store.js';
import { waitFor, world } from '../test-support/helpers.js';

const id = (n) => new Uint8Array(32).fill(n);
const frame = (s) => Buffer.from(s);
const texts = (log) => log.read().map((f) => f.toString());

function tempStore(t, limits = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => new SessionStore(dir, { ...STORE_LIMITS, ...limits });
  return { dir, open };
}

test('a log survives reopening, and a torn final record costs only itself', (t) => {
  const { open } = tempStore(t);
  let store = open();
  store.saveRoom({ owner: 'a', session: 's', allow: ['b'] });
  const log = store.openLog('a', 's', id(1), { create: true });
  log.append(frame('one'));
  log.append(frame('two'));
  fs.appendFileSync(log.file, Buffer.from([0, 0, 0, 99, 0, 0]));

  store = open();
  assert.deepEqual(store.loadRoom('a', 's').allow, ['b']);
  const again = store.openLog('a', 's', id(1));
  again.append(frame('three'));
  assert.deepEqual(texts(open().openLog('a', 's', id(1))), ['one', 'two', 'three']);
});

test('compaction keeps what arrived since, and concurrent compactions keep each other', (t) => {
  const { open } = tempStore(t);
  const store = open();
  store.saveRoom({ owner: 'a', session: 's' });
  const log = store.openLog('a', 's', id(1), { create: true });
  log.append(frame('one'));
  log.append(frame('two'));
  const covered = log.lastSeq;
  log.append(frame('three'));
  log.compact(covered, frame('first snapshot'));
  log.compact(covered, frame('second snapshot'));
  assert.deepEqual(texts(open().openLog('a', 's', id(1))).sort(), [
    'first snapshot',
    'second snapshot',
    'three',
  ]);
});

test('only the owner can start a log, and only within the limits', (t) => {
  const { open } = tempStore(t, { roomsPerUser: 1, bytesPerRoom: 100 });
  const rooms = new Rooms(LIMITS, open());
  const room = rooms.create({ owner: 'a', session: 's' });
  assert.equal(rooms.openLog(room, id(1)), null);
  const log = rooms.openLog(room, id(1), { create: true });
  assert.equal(rooms.openLog(room, id(1)), log, 'a guest with the key can use it');
  assert.equal(rooms.openLog(room, id(2)), null, 'one without it cannot');

  assert.equal(rooms.appendTo(room, log, Buffer.alloc(60)), null);
  assert.equal(rooms.appendTo(room, log, Buffer.alloc(60)), 'storedBytesPerRoom');

  const second = rooms.create({ owner: 'a', session: 'other' });
  assert.equal(second.stored, false, 'still usable, but not kept');
  assert.equal(rooms.openLog(second, id(1), { create: true }), null);
});

test('sessions are forgotten after the retention period, unless in use', (t) => {
  const { open } = tempStore(t);
  const store = open();
  store.saveRoom({ owner: 'a', session: 'old' });
  store.saveRoom({ owner: 'a', session: 'live' });
  const later = Date.now() + STORE_LIMITS.retentionMs + 1000;
  assert.deepEqual(store.sweep(() => false, Date.now()), []);
  assert.deepEqual(store.sweep((_, s) => s === 'live', later), ['a/old']);
  assert.equal(store.loadRoom('a', 'old'), null);
  assert.ok(store.loadRoom('a', 'live'));
});

async function connect(t, w, token, doc) {
  const provider = new EncryptedProvider({
    WebSocketImpl: WebSocket,
    relay: w.url,
    owner: 'alice',
    session: 'demo',
    username: 'alice',
    token,
    roomKey: fromBase64Url(w.roomKey),
    clientVersion: '0.1.5',
    doc,
  });
  t.after(() => provider.destroy());
  await provider.connect();
  await provider.whenSynced;
  return provider;
}

test('clients compact the log without losing anything, including other maps', async (t) => {
  const w = await world(t);
  await w.startRelay();
  const alice = await w.user('alice');
  const { token } = JSON.parse(
    fs.readFileSync(path.join(alice.home, 'config/tracker/auth.json'), 'utf8'),
  );
  const storeId = await deriveStoreId(fromBase64Url(w.roomKey), 'alice', 'demo');
  const entries = () => new SessionStore(w.dataDir).openLog('alice', 'demo', storeId).entries;

  const doc = new Y.Doc();
  let provider = await connect(t, w, token, doc);
  const edit = (n) => {
    for (let i = 0; i < n; i++) doc.getText('files-like').insert(0, 'x');
  };
  edit(STORE_LIMITS.compactEntries - 1);
  doc.getMap('another-map').set('kept', true);
  await waitFor('the relay to ask for compaction and get it', () => entries() < 5);

  edit(150);
  await provider.close();
  assert.ok(entries() > 100);

  const second = new Y.Doc();
  provider = await connect(t, w, token, second);
  assert.equal(second.getText('files-like').length, STORE_LIMITS.compactEntries - 1 + 150);
  await waitFor('compaction on rejoining', () => entries() === 1);
  await provider.close();

  const third = new Y.Doc();
  await connect(t, w, token, third);
  assert.equal(third.getText('files-like').length, STORE_LIMITS.compactEntries - 1 + 150);
  assert.equal(third.getMap('another-map').get('kept'), true);
});
