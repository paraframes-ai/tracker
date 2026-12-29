// Durable, still-encrypted session history.
//
// The relay cannot build a Yjs document, so it cannot store "the current state".
// It stores what it can handle without a key: an append-only list of sealed
// updates per session, handed back verbatim to anyone who rejoins. Compaction is
// likewise the clients' job — one of them, having read the list, replaces what it
// read with a single sealed update holding the same thing.
//
// Layout:
//   <dir>/<owner>/<session>/room.json          { owner, session, allow }
//   <dir>/<owner>/<session>/<sha256(id)>.log   [length u32][seq u32][sealed frame]...
//
// A log is addressed by a store id that clients derive from the room key (see
// deriveStoreId in crypto.js). Knowing the id proves possession of the key
// without revealing it, which is what lets the relay refuse writes from someone
// who merely knows the session's name. Only its hash is kept.
//
// Writes are synchronous on purpose: anything the relay has processed has been
// handed to the OS, so stopping the process at any point loses nothing.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HEADER_BYTES = 8;
const LOG_RE = /^[0-9a-f]{64}\.log$/;

export const STORE_LIMITS = {
  bytesPerRoom: 128 * 1024 * 1024,
  roomsPerUser: 20,
  // A rotated key leaves its old log behind, and the same session name shared
  // from two checkouts has two keys. Past this many, the stalest goes.
  logsPerRoom: 4,
  // Ask a client to compact after this many updates, or this much growth.
  compactEntries: 500,
  compactBytes: 8 * 1024 * 1024,
  retentionMs: 30 * 24 * 60 * 60 * 1000,
};

function encodeRecord(seq, frame) {
  const out = Buffer.allocUnsafe(HEADER_BYTES + frame.length);
  out.writeUInt32BE(frame.length, 0);
  out.writeUInt32BE(seq, 4);
  out.set(frame, HEADER_BYTES);
  return out;
}

// A crash can leave a partial record at the end. Everything before it is intact.
function parseRecords(buf) {
  const records = [];
  let at = 0;
  while (at + HEADER_BYTES <= buf.length) {
    const end = at + HEADER_BYTES + buf.readUInt32BE(at);
    if (end > buf.length) break;
    records.push({ seq: buf.readUInt32BE(at + 4), frame: buf.subarray(at + HEADER_BYTES, end) });
    at = end;
  }
  return { records, validBytes: at };
}

function replaceFile(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

class SessionLog {
  constructor(file, limits) {
    this.file = file;
    this.limits = limits;
    const { records, validBytes } = this._load();
    if (fs.existsSync(file) && fs.statSync(file).size > validBytes) fs.truncateSync(file, validBytes);
    this.bytes = validBytes;
    this.entries = records.length;
    this.lastSeq = records.reduce((max, r) => Math.max(max, r.seq), 0);
    this._resetCompaction();
  }

  _load() {
    try {
      return parseRecords(fs.readFileSync(this.file));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return { records: [], validBytes: 0 };
    }
  }

  _resetCompaction() {
    this.compactAtEntries = this.entries + this.limits.compactEntries;
    this.compactAtBytes = this.bytes + this.limits.compactBytes;
  }

  read() {
    return this._load().records.map((r) => r.frame);
  }

  append(frame) {
    const record = encodeRecord(this.lastSeq + 1, frame);
    try {
      fs.appendFileSync(this.file, record, { mode: 0o600 });
    } catch (err) {
      // A half-written record would hide every later one.
      try {
        fs.truncateSync(this.file, this.bytes);
      } catch {
        /* nothing was written */
      }
      throw err;
    }
    this.lastSeq += 1;
    this.entries += 1;
    this.bytes += record.length;
  }

  // Replace everything up to and including `covered` with one frame. Entries that
  // arrived after the client read the log are kept, and the replacement takes a
  // *new* sequence number: if two clients compact at once, neither removes the
  // other's result.
  compact(covered, frame) {
    const keep = this._load().records.filter((r) => r.seq > covered);
    const seq = this.lastSeq + 1;
    const data = Buffer.concat([
      encodeRecord(seq, frame),
      ...keep.map((r) => encodeRecord(r.seq, r.frame)),
    ]);
    replaceFile(this.file, data);
    this.lastSeq = seq;
    this.entries = keep.length + 1;
    this.bytes = data.length;
    this._resetCompaction();
  }

  // True once per threshold crossed, so one slow client is not asked repeatedly.
  wantsCompaction() {
    if (this.entries < this.compactAtEntries && this.bytes < this.compactAtBytes) return false;
    this._resetCompaction();
    return true;
  }
}

export class SessionStore {
  constructor(dir, limits = STORE_LIMITS) {
    this.dir = dir;
    this.limits = limits;
    this.logs = new Map(); // file -> SessionLog
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.accessSync(dir, fs.constants.W_OK);
  }

  _roomDir(owner, session) {
    return path.join(this.dir, owner, session);
  }

  _roomFile(owner, session) {
    return path.join(this._roomDir(owner, session), 'room.json');
  }

  loadRoom(owner, session) {
    try {
      return JSON.parse(fs.readFileSync(this._roomFile(owner, session), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  // Returns false if this user already has as many stored sessions as allowed.
  saveRoom({ owner, session, allow }) {
    const dir = this._roomDir(owner, session);
    if (!fs.existsSync(dir) && this.countRooms(owner) >= this.limits.roomsPerUser) return false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const room = { owner, session, allow: allow ? [...allow] : null };
    replaceFile(this._roomFile(owner, session), `${JSON.stringify(room)}\n`);
    return true;
  }

  countRooms(owner) {
    try {
      return fs.readdirSync(path.join(this.dir, owner)).length;
    } catch {
      return 0;
    }
  }

  _logFiles(owner, session) {
    try {
      const dir = this._roomDir(owner, session);
      return fs
        .readdirSync(dir)
        .filter((n) => LOG_RE.test(n))
        .map((n) => path.join(dir, n));
    } catch {
      return [];
    }
  }

  hasLogs(owner, session) {
    return this._logFiles(owner, session).length > 0;
  }

  // null when there is no such log and `create` is not set.
  openLog(owner, session, storeId, { create = false } = {}) {
    const name = `${crypto.createHash('sha256').update(storeId).digest('hex')}.log`;
    const file = path.join(this._roomDir(owner, session), name);
    if (!fs.existsSync(file)) {
      if (!create) return null;
      const others = this._logFiles(owner, session)
        .map((f) => ({ f, at: fs.statSync(f).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const { f } of others.slice(this.limits.logsPerRoom - 1)) this._removeLog(f);
      fs.writeFileSync(file, '', { mode: 0o600 });
    }
    if (!this.logs.has(file)) this.logs.set(file, new SessionLog(file, this.limits));
    return this.logs.get(file);
  }

  _removeLog(file) {
    this.logs.delete(file);
    fs.rmSync(file, { force: true });
  }

  roomBytes(owner, session) {
    return this._logFiles(owner, session).reduce((n, f) => n + fs.statSync(f).size, 0);
  }

  // Being connected counts as use, even if nothing was edited.
  touch(owner, session) {
    const now = new Date();
    try {
      fs.utimesSync(this._roomFile(owner, session), now, now);
    } catch {
      /* not a stored room */
    }
  }

  // Forget sessions nobody has used for the retention period.
  sweep(isLive = () => false, now = Date.now()) {
    const removed = [];
    for (const owner of fs.readdirSync(this.dir)) {
      const ownerDir = path.join(this.dir, owner);
      if (!fs.statSync(ownerDir).isDirectory()) continue;
      for (const session of fs.readdirSync(ownerDir)) {
        if (isLive(owner, session) || !fs.existsSync(this._roomFile(owner, session))) continue;
        const logs = this._logFiles(owner, session);
        const used = Math.max(
          ...[this._roomFile(owner, session), ...logs].map((f) => fs.statSync(f).mtimeMs),
        );
        if (now - used < this.limits.retentionMs) continue;
        for (const f of logs) this.logs.delete(f);
        fs.rmSync(this._roomDir(owner, session), { recursive: true, force: true });
        removed.push(`${owner}/${session}`);
      }
    }
    return removed;
  }
}
