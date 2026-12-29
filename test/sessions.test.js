import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sleep, waitFor, world } from './helpers.js';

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
