// How a second `tracker` command reaches the one already syncing a folder.
//
// The running process holds the shared document, so it does the work; commands
// only ask. It listens on a Unix socket (a named pipe on Windows) and leaves a
// note in the state directory saying where. The note also carries a random token
// that every request must repeat, and only this user can read it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { controlFile, isRunning, stateDir } from './session-state.js';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_SOCKET_PATH = 100; // macOS allows 104

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

function socketPath() {
  const name = `tracker-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  if (process.platform === 'win32') return { socket: `\\\\.\\pipe\\${name}`, tmp: null };
  const socket = path.join(stateDir(), `${name}.sock`);
  if (Buffer.byteLength(socket) <= MAX_SOCKET_PATH) return { socket, tmp: null };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-')); // created 0700
  return { socket: path.join(tmp, 's'), tmp };
}

// Reads one line of JSON, then calls back once.
function readLine(conn, limit, done) {
  const chunks = [];
  let size = 0;
  const onData = (chunk) => {
    size += chunk.length;
    if (size > limit) return conn.destroy();
    chunks.push(chunk);
    if (!chunk.includes(10)) return;
    conn.off('data', onData);
    const text = Buffer.concat(chunks).toString('utf8');
    done(text.slice(0, text.indexOf('\n')));
  };
  conn.on('data', onData);
}

// Returns a function that stops listening and cleans up.
export async function serveControl({ owner, session, root }, handle) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const note = controlFile(owner, session, root);
  // Left behind by a process that was killed.
  try {
    const old = JSON.parse(fs.readFileSync(note, 'utf8'));
    if (!isRunning(old.pid) && old.socket.endsWith('.sock')) fs.rmSync(old.socket, { force: true });
  } catch {
    /* none */
  }

  const { socket, tmp } = socketPath();
  const token = crypto.randomBytes(32).toString('hex');
  const server = net.createServer((conn) => {
    conn.on('error', () => {});
    readLine(conn, MAX_REQUEST_BYTES, async (line) => {
      let reply;
      try {
        const request = JSON.parse(line);
        const given = Buffer.from(String(request.token));
        const wanted = Buffer.from(token);
        if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
          throw new Error('not allowed');
        }
        reply = { result: await handle(request.op, request.args ?? {}) };
      } catch (err) {
        reply = { error: err.message };
      }
      conn.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  server.on('error', () => {});
  if (process.platform !== 'win32') fs.chmodSync(socket, 0o600);
  fs.rmSync(note, { force: true }); // so the mode below applies
  fs.writeFileSync(
    note,
    JSON.stringify({ owner, session, root: real(root), pid: process.pid, socket, token }),
    { mode: 0o600 },
  );

  return () => {
    server.close();
    try {
      if (JSON.parse(fs.readFileSync(note, 'utf8')).socket === socket) fs.rmSync(note);
    } catch {
      /* already gone */
    }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  };
}

// Running sessions whose folder is `dir` or contains it, closest first.
export function findControls(dir) {
  const here = real(dir);
  let names = [];
  try {
    names = fs.readdirSync(stateDir()).filter((n) => n.endsWith('.control'));
  } catch {
    return [];
  }
  const found = [];
  for (const n of names) {
    try {
      const note = JSON.parse(fs.readFileSync(path.join(stateDir(), n), 'utf8'));
      const rel = path.relative(note.root, here);
      const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
      if (inside && isRunning(note.pid)) found.push(note);
    } catch {
      /* unreadable or being replaced */
    }
  }
  const depth = Math.max(0, ...found.map((n) => n.root.length));
  return found.filter((n) => n.root.length === depth);
}

export function askControl(note, op, args) {
  return new Promise((resolve, reject) => {
    const gone = () => reject(new Error(`the session in ${note.root} stopped before it answered`));
    const conn = net.connect(note.socket);
    conn.on('error', gone);
    conn.on('close', gone); // no effect once a reply has settled this
    readLine(conn, Infinity, (line) => {
      const { result, error } = JSON.parse(line);
      if (error) reject(new Error(error));
      else resolve(result);
      conn.destroy();
    });
    conn.write(`${JSON.stringify({ token: note.token, op, args })}\n`);
  });
}
