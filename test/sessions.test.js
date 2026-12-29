import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { deriveStoreId, generateRoomKey, toBase64Url } from '../src/crypto.js';
import { sleep, waitFor, world } from '../test-support/helpers.js';

const V1 = 'one\ntwo\nthree\n';
const V2 = 'one\ntwo, by the guest\nthree\n';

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

// Each test has its own relay and mostly waits, so they can overlap.
describe('leaving and returning', { concurrency: 4 }, () => {
  test('work done after the owner left is still there when everyone returns', async (t) => {
    const { owner, guest } = await pair(t);

    await owner.leave();
    guest.write('a.txt', V2);
    await sleep(600);
    await guest.leave();

    await owner.share();
    await guest.join('alice');

    await owner.sees('a.txt', V2);
    await guest.sees('a.txt', V2);
    assert.deepEqual(guest.trash(), [], "the guest's newer work must not be displaced");
    assert.deepEqual(owner.trash(), [], 'an unedited old copy is not a conflict');
  });

  test('a guest stays in the session when the relay restarts while the owner is away', async (t) => {
    const { w, owner, guest } = await pair(t);

    await owner.leave();
    await w.relay.stop();
    await w.startRelay();

    await waitFor(
      () => `the guest to rejoin:\n${guest.proc.out}`,
      () => {
        assert.equal(guest.proc.code, undefined, `guest exited:\n${guest.proc.out}`);
        return w.relay.out.includes('bob joined alice/demo');
      },
    );
    guest.write('a.txt', V2);
    await sleep(600);

    await owner.share();
    await owner.sees('a.txt', V2);
    await guest.sees('a.txt', V2);
  });

  test('the first person back gets the latest work, even after a relay restart', async (t) => {
    const { w, owner, guest } = await pair(t);

    await owner.leave();
    guest.write('a.txt', V2);
    guest.write('notes/new.md', 'written while alone\n');
    await sleep(600);
    await guest.leave();
    await w.relay.stop('SIGKILL');
    await w.startRelay();

    await owner.share();
    await owner.sees('a.txt', V2);
    await owner.sees('notes/new.md', 'written while alone\n');
  });

  test('edits made by both sides while away are merged', async (t) => {
    const { owner, guest } = await pair(t);

    await owner.leave();
    guest.write('a.txt', 'one\ntwo\nthree, by the guest\n');
    await sleep(600);
    await guest.leave();
    owner.write('a.txt', 'one, by the owner\ntwo\nthree\n');

    await owner.share();
    await guest.join('alice');
    const merged = 'one, by the owner\ntwo\nthree, by the guest\n';
    await owner.sees('a.txt', merged);
    await guest.sees('a.txt', merged);
  });

  test('edits made while away are not replaced by the stored copy', async (t) => {
    const w = await world(t);
    await w.startRelay();
    const owner = await w.user('alice', { 'a.txt': V1 });
    await owner.share();
    await owner.leave();
    owner.write('a.txt', V2);

    await owner.share();
    await sleep(400);
    assert.equal(owner.read('a.txt'), V2);
    assert.deepEqual(owner.trash(), []);
  });

  test('deletions made while away reach the other side, and do not come back', async (t) => {
    const { owner, guest } = await pair(t, { 'a.txt': V1, 'b.txt': 'b\n', 'c.txt': 'c\n' });

    await owner.leave();
    guest.remove('b.txt');
    await sleep(600);
    await guest.leave();
    owner.remove('c.txt');

    await owner.share();
    await guest.join('alice');
    await owner.sees('b.txt', null);
    await guest.sees('c.txt', null);
    assert.equal(guest.read('b.txt'), null);
    assert.equal(owner.read('c.txt'), null);
    assert.equal(owner.read('a.txt'), V1);
  });

  test('returning with an emptied folder restores it instead of deleting for everyone', async (t) => {
    const { owner, guest } = await pair(t);
    await guest.leave();
    guest.remove('a.txt');
    await guest.join('alice');
    await guest.sees('a.txt', V1);
    assert.equal(owner.read('a.txt'), V1);
  });

  test('edits made while the relay is down arrive once it is back', async (t) => {
    const { w, owner, guest } = await pair(t);
    await w.relay.stop();
    guest.write('a.txt', V2);
    await sleep(600);
    await guest.leave(); // quits without ever reaching the relay again
    await w.startRelay();
    await guest.join('alice');
    await owner.sees('a.txt', V2);
  });

  test('a guest waits for the owner when the relay kept nothing', async (t) => {
    const w = await world(t);
    const forgetful = { TRACKER_DATA_DIR: '', STATE_DIRECTORY: '' };
    await w.startRelay(forgetful);
    const owner = await w.user('alice', { 'a.txt': V1 });
    const guest = await w.user('bob');
    await owner.share();
    await guest.join('alice');
    await owner.leave();
    await w.relay.stop();
    await w.startRelay(forgetful);
    await waitFor('the guest to notice', () => guest.proc.out.includes('waiting for its owner'));
    await sleep(200);
    assert.equal(guest.proc.code, undefined);
  });

  test('two people creating the same file keep syncing it, and neither version is lost', async (t) => {
    const { w, owner, guest } = await pair(t);
    await w.relay.stop();
    owner.write('new.txt', 'from the owner\n');
    guest.write('new.txt', 'from the guest\n');
    await sleep(600);
    await w.startRelay();

    await waitFor(
      () => `both to agree:\n${owner.proc.out}\n${guest.proc.out}`,
      () => owner.read('new.txt') === guest.read('new.txt'),
    );
    assert.equal(owner.trash().length + guest.trash().length, 1);

    await sleep(300);
    owner.write('new.txt', 'edited by the owner\n');
    await guest.sees('new.txt', 'edited by the owner\n');
    await sleep(300);
    guest.write('new.txt', 'edited by the owner\nand by the guest\n');
    await owner.sees('new.txt', 'edited by the owner\nand by the guest\n');
  });

  test('the relay stores nothing it can read', async (t) => {
    const { w, owner, guest } = await pair(t, { 'secret-name.txt': 'secret content\n' });
    guest.write('secret-name.txt', 'secret content, edited\n');
    await owner.sees('secret-name.txt', 'secret content, edited\n');
    await sleep(300);

    const stored = fs
      .readdirSync(w.dataDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => fs.readFileSync(path.join(e.parentPath ?? e.path, e.name)));
    const all = Buffer.concat(stored);
    assert.ok(all.length > 200, 'something was stored');
    const rawKey = Buffer.from(w.roomKey, 'base64url');
    const storeId = Buffer.from(await deriveStoreId(rawKey, 'alice', 'demo'));
    for (const secret of ['secret', w.roomKey, rawKey, storeId, rawKey.toString('hex')]) {
      assert.ok(!all.includes(secret));
      assert.ok(!w.relay.out.includes(secret.toString('latin1')));
    }
  });

  test('the allowlist still applies after a relay restart', async (t) => {
    const w = await world(t);
    await w.startRelay();
    const owner = await w.user('alice', { 'a.txt': V1 });
    const stranger = await w.user('mallory');
    await owner.share('--allow=bob');
    await owner.leave();
    await w.relay.stop();
    await w.startRelay();
    await assert.rejects(() => stranger.join('alice'), /allowlist/);

    await owner.share('--allow=*');
    await stranger.join('alice');
    await stranger.sees('a.txt', V1);
  });

  test('an invite with the wrong key is refused even when nobody is there', async (t) => {
    const { w, owner, guest } = await pair(t);
    await owner.leave();
    await guest.leave();
    const right = w.roomKey;
    w.roomKey = toBase64Url(generateRoomKey());
    await assert.rejects(() => guest.join('alice'), /invite key does not match/);
    w.roomKey = right;
    await guest.join('alice');
  });
});
