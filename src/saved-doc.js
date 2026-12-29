// What this machine knew when it last left a session.
//
// Rejoining means telling apart three things that all look like "my file differs
// from the shared one": I edited it while away, others did, or both. That needs
// the version we last had in common, so the daemon keeps two things on disk:
//
//   doc   the shared document, including edits of ours that never reached anyone
//   base  per file, the text last known to be on this disk
//
// `base` is recorded separately because the two can disagree: a collaborator's
// edit reaches the document slightly before it is written to the file.
//
// This is plain project text, on the machine that already has the project. It is
// readable only by its owner, like the rest of the state directory.

import fs from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';

const VERSION = 1;

// Applies the saved document to `doc` and returns the base map, or null if there
// is nothing usable — in which case the session is joined as if for the first time.
export function loadSavedDoc(file, doc, origin) {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version !== VERSION) return null;
    const update = Buffer.from(saved.doc, 'base64');
    // Decode somewhere disposable first, so damage cannot leave `doc` half loaded.
    const probe = new Y.Doc();
    Y.applyUpdate(probe, update);
    probe.destroy();
    Y.applyUpdate(doc, update, origin);
  } catch {
    return null;
  }
  const files = doc.getMap('files');
  return new Map(
    // true stands for "same as the document", which is nearly always the case.
    Object.entries(saved.base).map(([rel, text]) => [
      rel,
      text === true ? (files.get(rel)?.toString() ?? '') : text,
    ]),
  );
}

export function writeSavedDoc(file, doc, base) {
  const files = doc.getMap('files');
  const entries = [...base].map(([rel, text]) => [
    rel,
    files.get(rel)?.toString() === text ? true : text,
  ]);
  const data = JSON.stringify({
    version: VERSION,
    doc: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'),
    base: Object.fromEntries(entries),
  });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
