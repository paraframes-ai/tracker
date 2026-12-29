// Drives the real relay and the real CLI as separate processes, each user with
// their own home, so a test sees what two people on two machines would see.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateRoomKey, toBase64Url } from '../src/crypto.js';
import { generateKeyPair } from '../src/server/jwt.js';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(repo, 'src/cli.js');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(what, check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    }
    await sleep(40);
  }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

function run(args, env, cwd) {
  const child = spawn(process.execPath, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const proc = { child, out: '', code: undefined };
  child.stdout.on('data', (d) => (proc.out += d));
  child.stderr.on('data', (d) => (proc.out += d));
  proc.exited = new Promise((resolve) =>
    child.on('close', (code, signal) => {
      proc.code = code ?? signal;
      resolve();
    }),
  );
  proc.stop = async (signal = 'SIGTERM') => {
    if (proc.code === undefined) child.kill(signal);
    await proc.exited;
  };
  return proc;
}

export async function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-test-'));
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const pem = generateKeyPair().privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dataDir = path.join(dir, 'relay-data');
  const procs = new Set();
  let relay = null;

  t.after(async () => {
    for (const p of procs) await p.stop('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const w = {
    dir,
    url,
    dataDir,
    roomKey: toBase64Url(generateRoomKey()),
    get relay() {
      return relay;
    },
    async startRelay(extraEnv = {}) {
      relay = run([path.join(repo, 'src/server/index.js')], {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        TRACKER_DEV_AUTH: '1',
        TRACKER_NO_NOTIFY: '1',
        TRACKER_JWT_PRIVATE_KEY: pem,
        TRACKER_DATA_DIR: dataDir,
        ...extraEnv,
      });
      procs.add(relay);
      await waitFor(() => `relay to listen:\n${relay.out}`, () => relay.out.includes('listening on'));
      return relay;
    },
    async user(name, files = {}) {
      const home = path.join(dir, name);
      const root = path.join(home, 'project');
      fs.mkdirSync(root, { recursive: true });
      const env = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, 'config'),
        XDG_STATE_HOME: path.join(home, 'state'),
        PF_RELAY: url,
        TRACKER_NO_NOTIFY: '1',
      };
      delete env.TRACKER_ROOM_KEY;
      const user = {
        name,
        root,
        home,
        proc: null,
        path: (rel) => path.join(root, rel),
        write: (rel, text) => {
          fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
          fs.writeFileSync(path.join(root, rel), text);
        },
        read: (rel) => {
          try {
            return fs.readFileSync(path.join(root, rel), 'utf8');
          } catch {
            return null;
          }
        },
        remove: (rel) => fs.rmSync(path.join(root, rel)),
        trash: () => {
          try {
            return fs
              .readdirSync(path.join(root, '.pf-sync-trash'), { recursive: true, withFileTypes: true })
              .filter((e) => e.isFile())
              .map((e) => e.name);
          } catch {
            return [];
          }
        },
        async start(args, extraEnv) {
          const proc = run([cli, ...args, '--ide=none'], { ...env, ...extraEnv });
          procs.add(proc);
          user.proc = proc;
          await waitFor(
            () => `${name} to start syncing:\n${proc.out}`,
            () => {
              if (proc.code !== undefined) throw new Error(`${name} exited:\n${proc.out}`);
              return proc.out.includes('watching ');
            },
          );
          return proc;
        },
        share: (...extra) =>
          user.start(['share', root, '--session=demo', ...extra], { TRACKER_ROOM_KEY: w.roomKey }),
        join: (owner) => user.start(['join', `${owner}/demo#${w.roomKey}`, `--root=${root}`]),
        leave: () => user.proc.stop(),
        // A one-off command, run in the project folder unless told otherwise.
        async tracker(args, { cwd = root } = {}) {
          const proc = run([cli, ...args], env, cwd);
          await proc.exited;
          return proc;
        },
        sees: (rel, text) =>
          waitFor(
            () =>
              `${name} to have ${rel} = ${JSON.stringify(text)}, has ${JSON.stringify(user.read(rel))}\n${user.proc.out}`,
            () => user.read(rel) === text,
          ),
      };
      const login = run([cli, 'login', `--dev=${name}`, `--relay=${url}`], env);
      await login.exited;
      if (login.code !== 0) throw new Error(login.out);
      for (const [rel, text] of Object.entries(files)) user.write(rel, text);
      return user;
    },
  };
  return w;
}
