import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import * as Y from 'yjs';

import { generateRoomKey, toBase64Url } from '../src/crypto.js';
import { History, printable } from '../src/history.js';
import { unifiedDiff } from '../src/line-diff.js';
import { sleep, waitFor, world } from '../test-support/helpers.js';

const V1 = 'line one\nline two\n';
const V2 = `${V1}a later paragraph\n`;

async function pair(t, files = { 'a.txt': V1 }) {
  const w = await world(t);
  await w.startRelay();
  const owner = await w.user('alice', files);
  const guest = await w.user('bob');
  await owner.share();
  await guest.join('alice');
  for (const [rel, text] of Object.entries(files)) await guest.sees(rel, text);
  return { w, owner, guest };
}

async function ok(user, args, opts) {
  const proc = await user.tracker(args, opts);
  assert.equal(proc.code, 0, `tracker ${args.join(' ')}:\n${proc.out}`);
  return proc.out;
}

const checkpoint = async (user, name) => /checkpoint ([0-9a-f]{8})/.exec(await ok(user, ['checkpoint', name]))[1];

// The other person's copy of history arrives a moment after the command returns.
const knows = (user, id) =>
  waitFor(`${user.name} to have checkpoint ${id}`, async () => (await user.tracker(['history'])).out.includes(id));

describe('version history between two people', { concurrency: 4 }, () => {
  test('a guest restores an earlier version and the owner receives it', async (t) => {
    const { owner, guest } = await pair(t);
    const id = await checkpoint(owner, 'before the change');
    owner.write('a.txt', V2);
    await guest.sees('a.txt', V2);
    await knows(guest, id);

    assert.match(await ok(guest, ['history']), new RegExp(`${id} .* alice  before the change  \\(1 file\\)`));
    assert.match(await ok(guest, ['compare', id]), /^\+a later paragraph$/m);

    const refused = await guest.tracker(['restore', id, 'a.txt']);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /add --yes/);
    assert.equal(owner.read('a.txt'), V2, 'nothing changes without confirmation');

    const out = await ok(guest, ['restore', id, 'a.txt', '--yes']);
    await guest.sees('a.txt', V1);
    await owner.sees('a.txt', V1);

    const undo = /to undo: tracker restore ([0-9a-f]{8}) a\.txt/.exec(out)[1];
    await knows(owner, undo);
    await ok(owner, ['restore', undo, 'a.txt', '--yes']);
    await guest.sees('a.txt', V2);
    await owner.sees('a.txt', V2);
  });

  test('a guest restores a deleted file and only that file', async (t) => {
    const { owner, guest } = await pair(t, { 'a.txt': V1, 'docs/b.md': 'b\n' });
    const id = await checkpoint(guest, 'both files');
    owner.write('a.txt', V2);
    owner.remove('docs/b.md');
    await guest.sees('a.txt', V2);
    await guest.sees('docs/b.md', null);

    // Paths are relative to where the command is run.
    fs.mkdirSync(guest.path('docs'), { recursive: true });
    await ok(guest, ['restore', id, 'b.md', '--yes'], { cwd: guest.path('docs') });
    await owner.sees('docs/b.md', 'b\n');
    await guest.sees('docs/b.md', 'b\n');
    assert.equal(owner.read('a.txt'), V2);

    // And it is a live file again.
    owner.write('docs/b.md', 'b\nmore\n');
    await guest.sees('docs/b.md', 'b\nmore\n');
  });

  test('a save from an editor that has not reloaded does not undo a restore', async (t) => {
    const { owner, guest } = await pair(t);
    const id = await checkpoint(guest, 'short');
    guest.write('a.txt', V2);
    await owner.sees('a.txt', V2);
    await ok(guest, ['restore', id, 'a.txt', '--yes']);
    await owner.sees('a.txt', V1);
    await sleep(500);

    owner.write('a.txt', V2.replace('line one', 'line ONE'));
    const merged = V1.replace('line one', 'line ONE');
    await guest.sees('a.txt', merged);
    await owner.sees('a.txt', merged);
    assert.equal(owner.trash().length, 1, 'the save itself is kept');

    // Saving the text again is taken as meant.
    await sleep(500);
    owner.write('a.txt', V2);
    await guest.sees('a.txt', V2);
  });

  test('replacing text that just arrived is not mistaken for an old editor', async (t) => {
    const { owner, guest } = await pair(t);
    owner.write('a.txt', 'edited by the owner\n');
    await guest.sees('a.txt', 'edited by the owner\n');
    await sleep(500);
    guest.write('a.txt', 'edited by the guest\n');
    await owner.sees('a.txt', 'edited by the guest\n');
    await sleep(500);
    assert.equal(guest.read('a.txt'), 'edited by the guest\n');
  });

  test('history survives everyone leaving and a relay restart, and the relay cannot read it', async (t) => {
    const secret = 'zebra-text-that-must-stay-private';
    const { w, owner, guest } = await pair(t, { 'secret-name.txt': `${secret}\n` });
    const id = await checkpoint(guest, 'secret-label');
    await knows(owner, id);
    await owner.leave();
    await guest.leave();
    await w.relay.stop();

    const stored = fs
      .readdirSync(w.dataDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => fs.readFileSync(path.join(e.parentPath ?? e.path, e.name)));
    assert.ok(stored.some((b) => b.length > 0));
    for (const word of [secret, 'secret-name', 'secret-label', id]) {
      assert.ok(!stored.some((b) => b.includes(word)), `the relay stored "${word}" readably`);
      assert.ok(!w.relay.out.includes(word), `the relay logged "${word}"`);
    }

    // Someone with no local copy of the session sees that the relay kept it.
    await w.startRelay();
    const late = await w.user('carol');
    await late.join('alice');
    assert.match(await ok(late, ['history']), new RegExp(`${id} .* bob  secret-label`));
  });

  test('checkpoints carry over to a new invite key', async (t) => {
    const { w, owner, guest } = await pair(t);
    const id = await checkpoint(owner, 'old key');
    await sleep(700);
    await guest.leave();
    await owner.leave();
    w.roomKey = toBase64Url(generateRoomKey());
    await owner.share();
    assert.match(await ok(owner, ['history']), new RegExp(id));
  });

  test('a checkpoint made straight after a save includes it', async (t) => {
    const { owner } = await pair(t);
    owner.write('a.txt', V2);
    owner.write('new.txt', 'just created\n');
    const id = await checkpoint(owner, 'now');
    assert.match(await ok(owner, ['compare', id]), /no differences/);
    assert.match(await ok(owner, ['history', 'new.txt']), new RegExp(id));
  });

  test('delete, comparing two checkpoints, and clear errors', async (t) => {
    const { w, owner } = await pair(t);
    const one = await checkpoint(owner, 'one');
    owner.write('a.txt', V2);
    const two = await checkpoint(owner, 'two');
    assert.match(await ok(owner, ['compare', one, two, 'a.txt']), /^\+a later paragraph$/m);
    await ok(owner, ['history', 'delete', one, '--yes']);
    assert.doesNotMatch(await ok(owner, ['history']), new RegExp(one));

    for (const [args, message] of [
      [['restore', two, 'nope.txt', '--yes'], /nope\.txt is not in checkpoint/],
      [['restore', one, 'a.txt', '--yes'], /no checkpoint/],
      [['restore', two, '../../x.txt', '--yes'], /outside/],
      [['checkpoint', ' '], /needs a name/],
    ]) {
      const proc = await owner.tracker(args);
      assert.equal(proc.code, 1);
      assert.match(proc.out, message);
    }
    const elsewhere = await owner.tracker(['history'], { cwd: w.dir });
    assert.equal(elsewhere.code, 1);
    assert.match(elsewhere.out, /no running session/);
    assert.match(await ok(owner, ['history', `--root=${owner.root}`], { cwd: w.dir }), new RegExp(two));

    const state = path.join(owner.home, 'state', 'tracker');
    const notes = () => fs.readdirSync(state).filter((n) => /\.(sock|control)$/.test(n));
    assert.equal(notes().length, 2);
    for (const n of notes()) assert.equal(fs.statSync(path.join(state, n)).mode & 0o077, 0, `${n} is private`);
    await owner.leave();
    assert.deepEqual(notes(), []);
  });
});

function docWith(files) {
  const doc = new Y.Doc();
  for (const [rel, text] of Object.entries(files)) doc.getMap('files').set(rel, new Y.Text(text));
  return doc;
}
const syncDocs = (a, b) => {
  const [ua, ub] = [Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)];
  Y.applyUpdate(a, ub);
  Y.applyUpdate(b, ua);
};

test('named checkpoints stop at the size limit, and deleting one makes room', () => {
  const doc = docWith({ 'a.txt': crypto.randomBytes(3000).toString('hex') });
  const h = new History(doc, { bytes: 6000, autoKept: 2, nameLength: 100 });
  const first = h.create({ name: 'first', author: 'a' });
  const text = doc.getMap('files').get('a.txt');
  text.insert(0, crypto.randomBytes(1500).toString('hex'));
  assert.throws(() => h.create({ name: 'second', author: 'a' }), /history is full/);
  assert.equal(h.list().length, 1);
  h.delete(first);
  assert.equal(h.size(), 0);
  h.create({ name: 'second', author: 'a' });
});

test('only the latest automatic checkpoints are kept, and named ones always', () => {
  const doc = docWith({ 'a.txt': '0' });
  const h = new History(doc, { bytes: 1e6, autoKept: 2, nameLength: 100 });
  const named = h.create({ name: 'named', author: 'a' });
  const autos = [];
  for (let i = 1; i <= 4; i++) {
    doc.getMap('files').get('a.txt').insert(0, String(i));
    autos.push(h.create({ name: `auto ${i}`, author: 'a', auto: true }).id);
  }
  const kept = h.list().map((c) => c.id);
  assert.equal(kept.length, 3);
  assert.ok(kept.includes(named.id) && kept.includes(autos[3]), 'the newest is never the one dropped');
  assert.equal(h.textAt(h.get(named.id), 'a.txt'), '0');
  assert.equal(h.blobs.size, 3);
});

test('a checkpoint keeps its text when someone else drops that text at the same moment', () => {
  const a = docWith({ 'a.txt': 'shared' });
  const b = new Y.Doc();
  const [ha, hb] = [new History(a), new History(b)];
  const old = ha.create({ name: 'old', author: 'a' });
  syncDocs(a, b);
  ha.delete(old);
  const fresh = hb.create({ name: 'new', author: 'b' });
  syncDocs(a, b);
  syncDocs(a, b);
  assert.equal(ha.textAt(ha.get(fresh.id), 'a.txt'), 'shared');
  assert.equal(hb.textAt(hb.get(fresh.id), 'a.txt'), 'shared');
});

test('damaged or malformed history from someone else is contained', () => {
  const doc = docWith({ 'a.txt': 'x' });
  const h = new History(doc);
  const cp = h.create({ name: 'good', author: 'a' });
  h.checkpoints.set('bad', { id: 'bad', name: 5 });
  h.checkpoints.set('worse', null);
  assert.equal(h.list().length, 1);
  h.blobs.set(cp.files['a.txt'], new Uint8Array([1, 2, 3]));
  assert.throws(() => h.textAt(cp, 'a.txt'), /missing or damaged/);
  assert.equal(h.textAt(cp, 'toString'), null);
  assert.equal(printable('a\x1b[2Jb\u202e'), 'a?[2Jb?');
});

test('unified diffs', () => {
  const names = { from: 'a', to: 'b' };
  assert.equal(unifiedDiff('x\n', 'x\n', names), '');
  assert.equal(unifiedDiff('1\n2\n3\n', '1\n2b\n3\n', names), '--- a\n+++ b\n@@ -1,3 +1,3 @@\n 1\n-2\n+2b\n 3');
  assert.equal(unifiedDiff(null, 'x', names), '--- (no file)\n+++ b\n@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file');
  const long = Array.from({ length: 40 }, (_, i) => `l${i + 1}\n`);
  const edited = long.map((l, i) => (i === 4 || i === 30 ? 'new\n' : l)).join('');
  const out = unifiedDiff(long.join(''), edited, names);
  assert.deepEqual(out.match(/^@@.*@@$/gm), ['@@ -2,7 +2,7 @@', '@@ -28,7 +28,7 @@']);
});
