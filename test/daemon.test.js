// Two-person sync tests: a real relay and two real daemons, each in its own
// process with its own folder, talking over localhost.
//
// Separate processes because runSync() owns its process: it installs signal
// handlers and exits on fatal errors.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_EXCLUDE, DEFAULT_INCLUDE } from '../src/config.js';
import { generateRoomKey, toBase64Url } from '../src/crypto.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TIMEOUT_MS = 15_000;

const DAEMON = `
  import { runSync } from './src/daemon.js';
  import { fromBase64Url } from './src/crypto.js';
  const cfg = JSON.parse(process.env.TEST_CONFIG);
  if (cfg.roomKey) cfg.roomKey = fromBase64Url(cfg.roomKey);
  await (await import('./test-support/disk-faults.js')).install(cfg.faults);
  await runSync(cfg);
`;

async function waitFor(what, check, context = () => '') {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}\n${context()}`);
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

function start(t, args, env) {
  const child = spawn(process.execPath, args, {
    cwd: REPO,
    env: { ...process.env, TRACKER_NO_NOTIFY: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proc = { child, output: '' };
  child.stdout.on('data', (d) => (proc.output += d));
  child.stderr.on('data', (d) => (proc.output += d));
  proc.exited = once(child, 'exit').then(([code]) => code);
  proc.says = (text) =>
    waitFor(
      `"${text}"`,
      () => {
        if (proc.output.includes(text)) return true;
        assert.equal(child.exitCode, null, `process exited early:\n${proc.output}`);
        return false;
      },
      () => proc.output,
    );
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await proc.exited;
  });
  return proc;
}

class Person {
  constructor(t, name, root, config) {
    Object.assign(this, { t, name, root, config });
  }

  path(rel) {
    return path.join(this.root, rel);
  }

  write(rel, text) {
    fs.mkdirSync(path.dirname(this.path(rel)), { recursive: true });
    fs.writeFileSync(this.path(rel), text);
  }

  read(rel) {
    try {
      return fs.readFileSync(this.path(rel), 'utf8');
    } catch {
      return null;
    }
  }

  // Contents of every backup kept for a file.
  trash(rel) {
    const dir = path.dirname(this.path(`.pf-sync-trash/${rel}`));
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(`${path.basename(rel)}.`))
      .map((n) => fs.readFileSync(path.join(dir, n), 'utf8'));
  }

  launch(overrides = {}) {
    this.proc = start(this.t, ['--input-type=module', '-e', DAEMON], {
      TEST_CONFIG: JSON.stringify({ ...this.config, ...overrides }),
      XDG_STATE_HOME: path.join(path.dirname(this.root), 'state'),
    });
  }

  async start(overrides) {
    this.launch(overrides);
    await this.proc.says('watching ');
  }

  has(rel, expected) {
    return waitFor(
      `${this.name} to have ${rel} = ${JSON.stringify(expected)}`,
      () => this.read(rel) === expected,
      () => `actual: ${JSON.stringify(this.read(rel))}\n${this.proc.output}`,
    );
  }
}

// ana owns the session and ben joins it. Neither daemon is started, so a test
// can lay out each folder first.
async function pair(t, { legacy = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const port = await freePort();
  const relay = start(t, [legacy ? 'src/relay.cjs' : 'src/server/index.js'], {
    HOST: '127.0.0.1',
    PORT: String(port),
    TRACKER_DEV_AUTH: '1',
    PF_RELAY_TOKEN: legacy ? 'shared-secret' : '',
  });
  await relay.says('listening on');

  const roomKey = toBase64Url(generateRoomKey());
  const person = async (name) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(root);
    const base = {
      root,
      name,
      relay: `ws://127.0.0.1:${port}`,
      include: DEFAULT_INCLUDE,
      exclude: DEFAULT_EXCLUDE,
    };
    if (legacy) {
      return new Person(t, name, root, { ...base, mode: 'legacy', room: 'demo', token: 'shared-secret' });
    }
    const res = await fetch(`http://127.0.0.1:${port}/v1/auth/dev`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name }),
    });
    const { token } = await res.json();
    return new Person(t, name, root, {
      ...base,
      mode: 'e2e',
      owner: 'ana',
      session: 'demo',
      username: name,
      token,
      roomKey,
    });
  };
  return { ana: await person('ana'), ben: await person('ben') };
}

for (const legacy of [false, true]) {
  test(`files and edits travel both ways (${legacy ? 'legacy' : 'encrypted'} relay)`, async (t) => {
    const { ana, ben } = await pair(t, { legacy });
    ana.write('src/app.js', 'one\n');
    await ana.start();
    ben.write('ben.md', 'from ben\n');
    await ben.start();

    await ben.has('src/app.js', 'one\n');
    await ana.has('ben.md', 'from ben\n');

    ana.write('src/app.js', 'one\ntwo\n');
    await ben.has('src/app.js', 'one\ntwo\n');
    ben.write('src/app.js', 'zero\none\ntwo\n');
    await ana.has('src/app.js', 'zero\none\ntwo\n');

    ben.write('src/new.js', 'created mid-session\n');
    await ana.has('src/new.js', 'created mid-session\n');
  });
}

// The gaps matter: a save landing 60-120ms after the other person's used to be
// overwritten, because their edit arrived before the watcher reported it.
for (const gapMs of [0, 60, 80, 120]) {
  test(`edits to one file ${gapMs}ms apart keep both changes`, async (t) => {
    const { ana, ben } = await pair(t);
    ana.write('a.txt', 'top\nmiddle\nbottom\n');
    await ana.start();
    await ben.start();
    await ben.has('a.txt', 'top\nmiddle\nbottom\n');

    ana.write('a.txt', 'top (ana)\nmiddle\nbottom\n');
    await new Promise((r) => setTimeout(r, gapMs));
    ben.write('a.txt', 'top\nmiddle\nbottom (ben)\n');

    const merged = 'top (ana)\nmiddle\nbottom (ben)\n';
    await ana.has('a.txt', merged);
    await ben.has('a.txt', merged);
  });
}

test('a slow disk write is not overlapped by the next one', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('a.txt', 'start\n');
  await ana.start();
  await ben.start({ faults: { slowFirstWriteOf: 'two\n', ms: 600 } });
  await ben.has('a.txt', 'start\n');

  ana.write('a.txt', 'two\n');
  await ben.proc.says('slow write started');
  ana.write('a.txt', 'zero\none\ntwo\n');
  await ben.proc.says('slow write finished');

  await ben.has('a.txt', 'zero\none\ntwo\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ben.read('a.txt'), 'zero\none\ntwo\n');
  assert.equal(ana.read('a.txt'), 'zero\none\ntwo\n');
});

test('a file read halfway through a save is not published', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('a.txt', 'one\n');
  await ana.start();
  await ben.start({ faults: { emptyDuringReadOf: 'zero\none\n' } });
  await ben.has('a.txt', 'one\n');

  ben.write('a.txt', 'zero\none\n');
  await ben.proc.says('read an emptied file');
  await ana.has('a.txt', 'zero\none\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ana.read('a.txt'), 'zero\none\n');
  const writes = ana.proc.output.split('⇩ a.txt').length - 1;
  assert.equal(writes, 1, `ana should only ever receive the finished save:\n${ana.proc.output}`);
});

test('saving from an editor that has not reloaded keeps the other person\'s edit', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('a.txt', 'top\nmiddle\nbottom\n');
  await ana.start();
  await ben.start();

  ana.write('a.txt', 'top\nadded by ana\nmiddle\nbottom\n');
  await ben.has('a.txt', 'top\nadded by ana\nmiddle\nbottom\n');
  // Let ben's watcher settle on ana's write, so this is seen as a later save.
  await new Promise((r) => setTimeout(r, 500));
  // ben's editor still holds the original text and saves the whole buffer.
  ben.write('a.txt', 'top\nmiddle\nbottom\nadded by ben\n');

  const merged = 'top\nadded by ana\nmiddle\nbottom\nadded by ben\n';
  await ana.has('a.txt', merged);
  await ben.has('a.txt', merged);
});

test('a file deleted by one person goes to the other\'s trash', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('docs/old.md', 'keep me\n');
  await ana.start();
  await ben.start();
  await ben.has('docs/old.md', 'keep me\n');

  fs.rmSync(ana.path('docs/old.md'));
  await ben.has('docs/old.md', null);
  await waitFor('the trashed copy', () => ben.trash('docs/old.md').length > 0);
  assert.deepEqual(ben.trash('docs/old.md'), ['keep me\n']);
});

test('joining with a different copy adopts the shared one and backs up the local one', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('a.txt', 'shared\n');
  ben.write('a.txt', 'local\n');
  await ana.start();
  await ben.start();

  assert.equal(ben.read('a.txt'), 'shared\n');
  assert.deepEqual(ben.trash('a.txt'), ['local\n']);
  assert.equal(ana.read('a.txt'), 'shared\n');
});

test('each machine keeps its own line endings', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('a.txt', 'one\ntwo\n');
  ben.write('a.txt', 'one\r\ntwo\r\n');
  await ana.start();
  await ben.start();
  assert.deepEqual(ben.trash('a.txt'), [], 'line endings alone are not a conflict');

  ana.write('a.txt', 'one\ntwo\nthree\n');
  await ben.has('a.txt', 'one\r\ntwo\r\nthree\r\n');
  ben.write('a.txt', 'zero\r\none\r\ntwo\r\nthree\r\n');
  await ana.has('a.txt', 'zero\none\ntwo\nthree\n');
});

// In the next two, a normal file written after the private one acts as the
// marker: once it has arrived, the private one would have too.

test('credentials and git-ignored files are not sent', async (t) => {
  const { ana, ben } = await pair(t);
  execFileSync('git', ['init', '-q', ana.root]);
  ana.write('.gitignore', 'build/\n');
  ana.write('.env', 'SECRET=1\n');
  ana.write('build/before.js', 'output\n');
  ana.write('app.js', 'source\n');
  await ana.start();
  await ben.start();
  await ben.has('app.js', 'source\n');

  ana.write('build/during.js', 'output\n');
  ana.write('sub/.env', 'SECRET=2\n');
  await new Promise((r) => setTimeout(r, 300));
  ana.write('marker.txt', 'done\n');
  await ben.has('marker.txt', 'done\n');

  for (const rel of ['.env', 'sub/.env', 'build/before.js', 'build/during.js']) {
    assert.equal(ben.read(rel), null, `${rel} must stay on ana's machine`);
  }
});

test('a file this machine excludes is refused even if the other person sends it', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('.config/settings.json', '{}\n');
  await ana.start({ exclude: [] }); // a misconfigured peer
  await ben.start();

  ana.write('.config/later.json', '{}\n');
  await new Promise((r) => setTimeout(r, 300));
  ana.write('marker.txt', 'done\n');
  await ben.has('marker.txt', 'done\n');

  assert.equal(fs.existsSync(ben.path('.config')), false);
  await ben.proc.says('refusing .config/later.json from peer');
});

test('joining with the wrong invite key stops without touching files', async (t) => {
  const { ana, ben } = await pair(t);
  ana.write('a.txt', 'shared\n');
  ben.write('a.txt', 'local\n');
  await ana.start();
  ben.launch({ roomKey: toBase64Url(generateRoomKey()) });

  assert.equal(await ben.proc.exited, 1);
  assert.match(ben.proc.output, /invite key does not match/);
  assert.equal(ben.read('a.txt'), 'local\n');
  assert.equal(ana.read('a.txt'), 'shared\n');
  assert.equal(ana.proc.child.exitCode, null, "a stranger's bad key must not end ana's session");
});
