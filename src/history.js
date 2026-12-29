// Named checkpoints of the shared files, kept inside the shared document.
//
// Being part of the document is what makes history work without any new trust or
// protocol: it reaches everyone, is stored and compacted, and is encrypted, by
// the same path as the files. Two maps sit beside `files`:
//
//   checkpoints  id -> { id, name, author, at, auto, files: { path: hash } }
//   blobs        hash -> gzipped text, stored once however many checkpoints use it
//
// Yjs has snapshots of its own, but they need every client to keep all deleted
// text for ever.
//
// `author` is what the author's own client wrote. Anyone with the invite could
// forge it, just as they could edit any file.

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const ORIGIN = 'history';
export const HISTORY_LIMITS = {
  bytes: 8 * 1024 * 1024, // the document is synced in one frame of at most 32 MiB
  autoKept: 10,
  nameLength: 100,
};
// A collaborator's blob is untrusted; do not let a small one expand without end.
const MAX_BLOB_TEXT = 16 * 1024 * 1024;

const hashOf = (text) => crypto.createHash('sha256').update(text).digest('base64url').slice(0, 22);

// Anything shown in a terminal that came from someone else goes through this, so
// that it cannot carry escape sequences.
export const printable = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?');

export class History {
  constructor(doc, limits = HISTORY_LIMITS) {
    this.doc = doc;
    this.limits = limits;
    this.files = doc.getMap('files');
    this.checkpoints = doc.getMap('checkpoints');
    this.blobs = doc.getMap('blobs');

    // Someone may drop a blob nobody used at the very moment another person saves
    // a checkpoint that does. Whoever still sees the old value puts it back.
    this.blobs.observe((event) => {
      const lost = [...event.changes.keys]
        .filter(([hash, change]) => change.action === 'delete' && change.oldValue && !this.blobs.has(hash))
        .map(([hash, change]) => [hash, change.oldValue]);
      if (!lost.length) return;
      const used = this._usedHashes();
      const needed = lost.filter(([hash]) => used.has(hash));
      if (!needed.length) return;
      this.doc.transact(() => {
        for (const [hash, blob] of needed) this.blobs.set(hash, blob);
      }, ORIGIN);
    });
  }

  // Newest first. Entries that are not shaped like checkpoints are skipped.
  list() {
    const out = [];
    for (const [id, cp] of this.checkpoints.entries()) {
      if (!cp || cp.id !== id || typeof cp.name !== 'string' || typeof cp.author !== 'string') continue;
      if (!Number.isFinite(cp.at) || !cp.files || typeof cp.files !== 'object') continue;
      out.push(cp);
    }
    return out.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  }

  find(ref) {
    const matches = /^[0-9a-f]{4,}$/.test(ref) ? this.list().filter((cp) => cp.id.startsWith(ref)) : [];
    if (matches.length > 1) throw new Error(`"${ref}" matches several checkpoints; use the full ID`);
    return matches[0] ?? null;
  }

  get(ref) {
    const cp = this.find(ref);
    if (!cp) throw new Error(`no checkpoint ${ref}; see: tracker history`);
    return cp;
  }

  // The file's text in a checkpoint, or null if it was not in it.
  textAt(cp, rel) {
    if (!Object.hasOwn(cp.files, rel)) return null;
    const hash = cp.files[rel];
    const blob = this.blobs.get(hash);
    let text = null;
    try {
      text = zlib.gunzipSync(blob, { maxOutputLength: MAX_BLOB_TEXT }).toString('utf8');
    } catch {
      /* missing or damaged; reported below */
    }
    if (text === null || hashOf(text) !== hash) {
      throw new Error(`the copy of ${rel} in checkpoint ${cp.id} is missing or damaged`);
    }
    return text;
  }

  // Current shared text, or null if the file does not exist.
  textNow(rel) {
    return this.files.get(rel)?.toString() ?? null;
  }

  // Saves the current text of `paths` (every file by default). Automatic
  // checkpoints make room by displacing older automatic ones, never named ones.
  create({ name, author, auto = false, paths = [...this.files.keys()] }) {
    const label = String(name ?? '').trim();
    if (!label) throw new Error('a checkpoint needs a name');
    if (label.length > this.limits.nameLength) {
      throw new Error(`that name is too long (at most ${this.limits.nameLength} characters)`);
    }
    const files = {};
    const added = new Map();
    for (const rel of paths) {
      const text = this.textNow(rel);
      if (text === null) continue;
      const hash = hashOf(text);
      files[rel] = hash;
      if (!this.blobs.has(hash) && !added.has(hash)) added.set(hash, new Uint8Array(zlib.gzipSync(text)));
    }
    if (!Object.keys(files).length) throw new Error('there are no shared files to save');

    let id;
    do id = crypto.randomBytes(4).toString('hex');
    while (this.checkpoints.has(id));
    const cp = { id, name: label, author, at: Date.now(), auto, files };

    if (!auto) {
      let size = this.size() + JSON.stringify(cp).length;
      for (const blob of added.values()) size += blob.length;
      if (size > this.limits.bytes) {
        const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
        throw new Error(
          `history is full: this checkpoint would bring it to ${mb(size)} of ${mb(this.limits.bytes)}. ` +
            'Remove one you no longer need with: tracker history delete <id>',
        );
      }
    }
    this.doc.transact(() => {
      for (const [hash, blob] of added) this.blobs.set(hash, blob);
      this.checkpoints.set(id, cp);
      if (auto) {
        const old = this.list().filter((c) => c.auto && c.id !== id);
        for (const c of old.slice(this.limits.autoKept - 1)) this.checkpoints.delete(c.id);
        this._dropUnused();
      }
    }, ORIGIN);
    return cp;
  }

  delete(cp) {
    this.doc.transact(() => {
      this.checkpoints.delete(cp.id);
      this._dropUnused();
    }, ORIGIN);
  }

  size() {
    let bytes = 0;
    for (const blob of this.blobs.values()) bytes += blob?.length ?? 0;
    for (const cp of this.checkpoints.values()) bytes += JSON.stringify(cp).length;
    return bytes;
  }

  _usedHashes() {
    return new Set(this.list().flatMap((cp) => Object.values(cp.files)));
  }

  _dropUnused() {
    const used = this._usedHashes();
    for (const hash of [...this.blobs.keys()]) if (!used.has(hash)) this.blobs.delete(hash);
  }
}
