#!/usr/bin/env node
/*
 * ParaFrames Live — sync daemon.
 *
 * Runs on each developer's machine. It:
 *   1. Connects to the relay and joins a shared CRDT document (one Yjs doc per
 *      project "room").
 *   2. Watches the project folder for file changes and mirrors them into the
 *      CRDT (disk -> CRDT).
 *   3. Watches the CRDT for changes made by the other developer and writes the
 *      merged result back to disk (CRDT -> disk).
 *
 * Because the shared document is a CRDT (Yjs), simultaneous edits to the same
 * file — even the same line — merge automatically with no conflict prompt.
 *
 * Two transports are supported:
 *   - 'e2e'    hosted/authenticated relay, end-to-end encrypted (RFC 001)
 *   - 'legacy' the original shared-secret relay (src/relay.cjs), unencrypted
 *
 * IMPORTANT baseline rule: before joining a session for the first time, both
 * developers should be on the same git commit with a clean working tree (a normal
 * `git pull`). After that, each side remembers what it last had in common with
 * the session, so edits made while away are merged on return (see saved-doc.js).
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import * as Y from 'yjs';
import chokidar from 'chokidar';
import diff from 'fast-diff';
import DiffMatchPatch from 'diff-match-patch';
import picomatch from 'picomatch';

import { detectEol, fromLf, platformEol, toLf } from './eol.js';
import { EncryptedProvider } from './provider.js';
import { notify } from './notify.js';
import { startAutosave } from './autosave.js';
import { loadSavedDoc, writeSavedDoc } from './saved-doc.js';
import { docFile } from './session-state.js';
import { History } from './history.js';
import { unifiedDiff } from './line-diff.js';
import { serveControl } from './control.js';

// Transactions we originate from local disk carry this origin, so the CRDT
// observer can tell "the other dev edited this" from "I just mirrored my own
// disk change into the CRDT" and avoid writing our own edits back to disk.
const LOCAL = 'local-disk';
const RESTORED = 'restored';
// Putting back an earlier version. Not LOCAL: this disk needs the result too.
const RESTORE_VERSION = 'restore-version';
const SAVE_DOC_DELAY_MS = 500;

const MAX_TEXT_BYTES = 2 * 1024 * 1024; // skip anything larger; not a source file
const DISK_WRITE_DELAY_MS = 50;
const SETTLE_MS = 30; // a file modified more recently than this may be mid-save
const MAX_SETTLE_READS = 20;
const MAX_WRITE_DEFERRALS = 60; // about 3s, far longer than the watcher needs

const execFileP = promisify(execFile);

// Ask git what the project considers real files. `ls-files -co --exclude-standard`
// lists tracked plus untracked files while honouring .gitignore, nested
// .gitignores, .git/info/exclude and the global excludes file — which is exactly
// the "what is build output" question, already answered correctly by the project
// for its own toolchain.
//
// Returns null when the root is not a git repo (or git is unavailable), and the
// caller falls back to walking the tree.
export async function gitCandidates(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    const { stdout } = await execFileP(
      'git',
      ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    const rels = stdout.split('\0').filter(Boolean);
    return new Set(rels);
  } catch {
    return null;
  }
}

// Is this newly-created path something git would ignore? Used for files that
// appear after startup, so a build kicked off mid-session does not start
// replicating its output.
export async function gitIgnores(root, rel) {
  try {
    await execFileP('git', ['-C', root, 'check-ignore', '-q', '--', rel]);
    return true; // exit 0 means "ignored"
  } catch (err) {
    return err.code === 1 ? false : false; // 1 = not ignored; anything else, allow
  }
}

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (msg) => console.log(`[${stamp()}] ${msg}`);
const warn = (msg) => console.warn(`[${stamp()}] ⚠️  ${msg}`);

// What would this configuration actually sync? Uses the same rules as the real
// scan — including .gitignore — so the preview cannot disagree with what happens
// next. Exported so the CLI can show it, and refuse, *before* anything is
// written or uploaded.
export async function previewScan(config) {
  const includeMatch = picomatch(config.include, { dot: true });
  const excludeMatch = picomatch(config.exclude, { dot: true });
  const shouldSync = (rel) => rel !== '' && includeMatch(rel) && !excludeMatch(rel);
  const toRel = (abs) => path.relative(config.root, abs).split(path.sep).join('/');

  const gitSet = await gitCandidates(config.root);
  const rels = [];

  if (gitSet) {
    for (const rel of gitSet) if (shouldSync(rel)) rels.push(rel);
  } else {
    const walk = async (dir) => {
      if (rels.length > 50_000) return; // far past any sane project
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return; // unreadable (macOS privacy protections, permissions)
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = toRel(abs);
        if (excludeMatch(rel)) continue;
        if (entry.isDirectory()) await walk(abs);
        else if (entry.isFile() && shouldSync(rel)) rels.push(rel);
      }
    };
    await walk(config.root);
  }

  let bytes = 0;
  const topLevel = new Map();
  for (const rel of rels) {
    const stat = await fsp.stat(path.join(config.root, ...rel.split('/'))).catch(() => null);
    if (stat) bytes += stat.size;
    const top = rel.includes('/') ? `${rel.split('/')[0]}/` : rel;
    topLevel.set(top, (topLevel.get(top) || 0) + 1);
  }

  return {
    count: rels.length,
    bytes,
    gitAware: Boolean(gitSet),
    byTop: [...topLevel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
  };
}

export async function runSync(config) {
  const doc = new Y.Doc();
  const files = doc.getMap('files'); // relPath -> Y.Text

  const toRel = (abs) => path.relative(config.root, abs).split(path.sep).join('/');
  const toAbs = (rel) => path.join(config.root, ...rel.split('/'));

  const includeMatch = picomatch(config.include, { dot: true });
  const excludeMatch = picomatch(config.exclude, { dot: true });
  const shouldSync = (rel) => rel !== '' && includeMatch(rel) && !excludeMatch(rel);

  const observed = new Map(); // rel -> { ytext, obs } (so we don't double-attach)
  const writeTimers = new Map();
  const writing = new Set(); // files with a scheduled write in progress
  // Each file keeps whatever line ending it already had on *this* machine. The
  // CRDT holds LF only; see src/eol.js for why.
  const eolByFile = new Map();
  // Namespaced per run. A bare counter restarted at 0 on every process start, so
  // a later session could silently overwrite the only backup of a file displaced
  // by an earlier one — the safety net destroying what it was holding.
  const trashRun = new Date().toISOString().replace(/[:.]/g, '-');
  let trashCounter = 0;
  // git's view of the project, when there is one.
  let gitSet = null;
  const ignoreCache = new Map();
  // Paths a peer offered that our own rules forbid; tracked so the warning is
  // logged once each rather than on every update.
  const refusedIncoming = new Set();
  // Per-file "base": the content this machine last knew both sides agreed on —
  // the last thing we wrote to disk, or the last thing we successfully published.
  // A local save is only meaningful *relative to this*, which is what makes a
  // three-way merge possible.
  const baseByFile = new Map();
  // The disk content *immediately before* the most recent remote write. An editor
  // that has not reloaded is still working from this, not from what we wrote — so
  // this, not the file on disk, is the base its next save should be judged
  // against.
  const preRemoteByFile = new Map();
  // Files about to be rewritten because a stale save put back removed text. The
  // rewrite must not count as another remote change, or someone who really does
  // want that text back could never save it.
  const correcting = new Set();
  // The disk content we have already dealt with: published, or written ourselves.
  // Anything else on disk is a save the watcher has not reported yet, which must
  // not be overwritten. Also saved between runs, as what we last had in common
  // with the session (see saved-doc.js).
  const seenOnDisk = new Map();
  const deferredWrites = new Map(); // rel -> how often a write has waited for that
  const dmp = new DiffMatchPatch();
  // Until reconcile() has compared the disk with the shared state, remote changes
  // are only noted here. Writing them straight away would overwrite local edits
  // nobody has looked at yet.
  let live = false;
  const deferred = new Set();
  // Files whose shared copy was replaced by someone else's, so whatever is on
  // this disk was never merged into it.
  const replaced = new Set();

  const savedDocFile =
    config.mode === 'legacy' ? null : docFile(config.owner, config.session, config.root);
  let saveTimer = null;
  let saveFailed = false;

  function saveDocNow({ reconciling = false } = {}) {
    clearTimeout(saveTimer);
    saveTimer = null;
    // Before reconcile() the previous save is still the accurate one.
    if (!savedDocFile || !(live || reconciling)) return;
    try {
      writeSavedDoc(savedDocFile, doc, seenOnDisk);
      saveFailed = false;
    } catch (err) {
      if (!saveFailed) warn(`could not save session state: ${err.message}`);
      saveFailed = true;
    }
  }

  function saveDocSoon() {
    saveTimer ??= setTimeout(saveDocNow, SAVE_DOC_DELAY_MS);
  }

  // Was this saved from an editor still showing the text from before the most
  // recent remote write? If so the save must be merged, not trusted. If the remote
  // text *is* all there, the editor reloaded and the ordinary path is correct;
  // getting this wrong the other way would duplicate the remote insertion.
  //
  // Otherwise go by the lines the remote write touched: does the save match them
  // as they were, or as they became? When that does not settle it, assume stale if
  // remote text is missing, since the alternative is to erase it.
  function staleSave(local, pre, agreed) {
    if (pre === undefined || pre === agreed) return null;
    const changes = diff(pre, agreed).filter(([, text]) => text.trim().length > 2);
    const introduced = changes.filter(([op]) => op === diff.INSERT).map(([, text]) => text);
    if (introduced.length && introduced.every((text) => local.includes(text))) return null;
    if (!introduced.length && !changes.some(([op]) => op === diff.DELETE)) return null;

    const lines = (text) => new Set(text.split('\n').filter((line) => line.trim()));
    const [was, now, saved] = [lines(pre), lines(agreed), lines(local)];
    let evidence = 0; // above zero: stale
    for (const line of was) if (!now.has(line)) evidence += saved.has(line) ? 1 : -1;
    for (const line of now) if (!was.has(line)) evidence += saved.has(line) ? -1 : 1;
    if (introduced.length) return evidence >= 0 ? 'missing-text' : null;
    return evidence > 0 ? 'removed-text' : null;
  }

  // -------------------------------------------------------------------------
  // file helpers
  // -------------------------------------------------------------------------
  async function readText(abs) {
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > MAX_TEXT_BYTES) return null;
    const buf = await fsp.readFile(abs);
    if (buf.includes(0)) return null; // looks binary
    const raw = buf.toString('utf8');
    return { text: toLf(raw), eol: detectEol(raw) };
  }

  // Editors commonly save by emptying the file and then writing it. Reading in
  // between yields an empty or partial file, which would be published as though
  // the user had deleted the text. So only accept a read once the file has been
  // left alone for a moment. Bounded, in case the clock and mtime disagree.
  // The same goes for our own writes, which can be slow on a busy disk.
  async function readSettledText(rel, abs) {
    for (let i = 0; ; i++) {
      while (writing.has(rel)) await new Promise((r) => setTimeout(r, SETTLE_MS));
      const read = await readText(abs);
      const stat = await fsp.stat(abs).catch(() => null);
      if (writing.has(rel)) continue;
      if (!stat || Date.now() - stat.mtimeMs >= SETTLE_MS || i >= MAX_SETTLE_READS) return read;
      await new Promise((r) => setTimeout(r, SETTLE_MS));
    }
  }

  async function scanDisk() {
    const acc = new Map();
    // In a git repo, git decides what counts as a project file — that is how
    // build output stays out without this tool knowing anything about Unity,
    // node, cargo or anything else.
    if (gitSet) {
      for (const rel of gitSet) {
        if (!shouldSync(rel)) continue;
        const read = await readSettledText(rel, toAbs(rel));
        if (read !== null) {
          acc.set(rel, read.text);
          if (read.eol) eolByFile.set(rel, read.eol);
        }
      }
      return acc;
    }
    return walkDisk(config.root, acc);
  }

  async function walkDisk(dir = config.root, acc = new Map()) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = toRel(abs);
      if (excludeMatch(rel)) continue;
      if (entry.isDirectory()) {
        await walkDisk(abs, acc);
      } else if (entry.isFile() && shouldSync(rel)) {
        const read = await readSettledText(rel, abs);
        if (read !== null) {
          acc.set(rel, read.text);
          if (read.eol) eolByFile.set(rel, read.eol);
        }
      }
    }
    return acc;
  }

  async function moveToTrash(rel, suffix = '') {
    const abs = toAbs(rel);
    try {
      await fsp.access(abs);
    } catch {
      return; // nothing to move
    }
    const dest = path.join(config.root, '.pf-sync-trash', `${rel}${suffix}.${trashRun}.${trashCounter++}`);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(abs, dest);
  }

  async function backupToTrash(rel) {
    const abs = toAbs(rel);
    const dest = path.join(config.root, '.pf-sync-trash', `${rel}.local.${trashRun}.${trashCounter++}`);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(abs, dest);
  }

  // -------------------------------------------------------------------------
  // CRDT <-> disk plumbing
  // -------------------------------------------------------------------------

  // Apply a full string to a Y.Text as a minimal set of insert/delete ops, so we
  // preserve concurrent edits from the other side instead of clobbering them.
  function setYText(ytext, next, origin = LOCAL) {
    const cur = ytext.toString();
    if (cur === next) return;
    doc.transact(() => {
      let i = 0;
      for (const [op, text] of diff(cur, next)) {
        if (op === diff.EQUAL) i += text.length;
        else if (op === diff.INSERT) {
          ytext.insert(i, text);
          i += text.length;
        } else {
          ytext.delete(i, text.length);
        }
      }
    }, origin);
  }

  function scheduleDiskWrite(rel) {
    if (!live) {
      deferred.add(rel);
      return;
    }
    clearTimeout(writeTimers.get(rel));
    writeTimers.set(
      rel,
      setTimeout(() => {
        writeTimers.delete(rel);
        // One write per file at a time: two overlapping ones interleave on disk,
        // leaving text that neither person wrote.
        if (writing.has(rel)) return scheduleDiskWrite(rel);
        writing.add(rel);
        writeToDisk(rel)
          .catch((err) => warn(`write ${rel}: ${err.message}`))
          .finally(() => writing.delete(rel));
      }, DISK_WRITE_DELAY_MS),
    );
  }

  async function writeToDisk(rel) {
    // Belt and braces: nothing excluded should ever reach the disk, whichever
    // path got us here.
    if (!shouldSync(rel)) return;
    const ytext = files.get(rel);
    if (!ytext) return;
    const content = ytext.toString(); // canonical LF
    const abs = toAbs(rel);
    let cur = null;
    try {
      cur = await fsp.readFile(abs, 'utf8');
    } catch {
      /* new file */
    }
    // A save made just before this write is on disk but not yet in the CRDT (the
    // watcher waits for files to settle). Leave it for onLocalUpsert to merge,
    // which schedules this write again. If it is never picked up, keep a copy.
    const unseen =
      cur !== null &&
      toLf(cur) !== content &&
      seenOnDisk.has(rel) &&
      toLf(cur) !== seenOnDisk.get(rel);
    if (unseen) {
      const waited = deferredWrites.get(rel) ?? 0;
      if (waited < MAX_WRITE_DEFERRALS) {
        deferredWrites.set(rel, waited + 1);
        scheduleDiskWrite(rel);
        return;
      }
      await backupToTrash(rel);
      warn(`${rel}: replaced a local change that could not be merged — saved to .pf-sync-trash/`);
    }
    deferredWrites.delete(rel);
    // Remember what an unreloaded editor would still be holding, before we
    // replace it on disk.
    if (cur !== null && !correcting.delete(rel)) preRemoteByFile.set(rel, toLf(cur));
    // Compare in the CRDT's space, not the disk's, or a CRLF file would look
    // different on every single check and rewrite forever.
    if (cur !== null && toLf(cur) === content) {
      seenOnDisk.set(rel, content);
      replaced.delete(rel);
      return; // already current (also swallows our own echo)
    }
    if (replaced.delete(rel) && cur !== null) {
      warn(
        `${rel}: a collaborator created this file too — keeping theirs, ` +
          `your version saved to .pf-sync-trash/`,
      );
      await backupToTrash(rel);
    }
    const eol = eolByFile.get(rel) ?? (cur !== null ? detectEol(cur) : null) ?? platformEol();
    eolByFile.set(rel, eol);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, fromLf(content, eol), 'utf8');
    seenOnDisk.set(rel, content);
    baseByFile.set(rel, content);
    saveDocSoon();
    log(`⇩ ${rel}`);
  }

  // Attach an observer to a file's Y.Text so remote edits get written to disk.
  function ensureObserved(rel) {
    const ytext = files.get(rel);
    const previous = observed.get(rel);
    if (!ytext || previous?.ytext === ytext) return;
    previous?.ytext.unobserve(previous.obs);
    const obs = (_event, tr) => {
      if (tr.origin === LOCAL) return; // our own disk-originated edit; disk is current
      scheduleDiskWrite(rel);
    };
    ytext.observe(obs);
    observed.set(rel, { ytext, obs });
  }

  function trashDeleted(rel) {
    seenOnDisk.delete(rel);
    return moveToTrash(rel)
      .then(() => log(`🗑  ${rel} (deleted by peer → moved to .pf-sync-trash)`))
      .catch((err) => warn(`trash ${rel}: ${err.message}`));
  }

  // React to files being created/deleted in the shared doc by the other dev.
  files.observe((event, tr) => {
    for (const [key, change] of event.keys) {
      // 'update' is a file replaced wholesale: two people created the same path
      // separately and Yjs kept one of the two.
      if (change.action === 'add' || change.action === 'update') {
        // The exclude list has to apply to *incoming* files too, not only to what
        // we upload. Otherwise a peer whose root is wrong — a home directory, say
        // — writes their .config/, .ssh/ and .env straight onto our disk, and our
        // own credential exclusions protect nobody.
        if (!shouldSync(key)) {
          if (!refusedIncoming.has(key)) {
            refusedIncoming.add(key);
            warn(`refusing ${key} from peer — excluded locally`);
          }
          continue;
        }
        ensureObserved(key);
        if (tr.origin !== LOCAL) {
          if (live && change.action === 'update') replaced.add(key);
          scheduleDiskWrite(key);
        }
      } else if (change.action === 'delete') {
        observed.delete(key);
        if (tr.origin !== LOCAL) {
          if (live) trashDeleted(key);
          else deferred.add(key);
        }
      }
    }
  });

  // -------------------------------------------------------------------------
  // local disk -> CRDT
  // -------------------------------------------------------------------------
  async function onLocalUpsert(abs) {
    const rel = toRel(abs);
    if (!shouldSync(rel)) return;
    // A build started mid-session would otherwise begin replicating its output.
    if (gitSet && !gitSet.has(rel)) {
      if (!ignoreCache.has(rel)) ignoreCache.set(rel, await gitIgnores(config.root, rel));
      if (ignoreCache.get(rel)) return;
    }
    const read = await readSettledText(rel, abs);
    if (read === null) return;
    if (read.eol) eolByFile.set(rel, read.eol);
    seenOnDisk.set(rel, read.text);

    let ytext = files.get(rel);
    if (!ytext) {
      doc.transact(() => {
        ytext = new Y.Text();
        files.set(rel, ytext);
      }, LOCAL);
      ensureObserved(rel);
      setYText(ytext, read.text);
      baseByFile.set(rel, read.text);
      return;
    }

    const remote = ytext.toString();
    const local = read.text;
    if (remote === local) {
      baseByFile.set(rel, local);
      return;
    }

    const agreed = baseByFile.has(rel) ? baseByFile.get(rel) : remote;
    const pre = preRemoteByFile.get(rel);
    // A stale editor's save looks, on disk, exactly like a deliberate revert.
    // Distinguishing them is the whole difficulty; see staleSave.
    const stale = staleSave(local, pre, agreed);
    const base = stale ? pre : agreed;

    const { merged, clean } = mergeLocal(base, local, remote);
    if (!clean) {
      // Genuinely overlapping edits. Keep a copy of what this machine saved
      // before the merge replaces it, so nothing is lost silently.
      await backupToTrash(rel).catch(() => {});
      warn(
        `${rel}: your save overlapped a change from a collaborator — merged, ` +
          `your version saved to .pf-sync-trash/`,
      );
    }

    setYText(ytext, merged);
    baseByFile.set(rel, merged);
    // Put the merged result on disk too, or the editor keeps a buffer that
    // disagrees with the shared state and re-fights on every save.
    if (merged !== local) {
      if (stale === 'removed-text') {
        // This may also be someone deliberately putting the text back, which looks
        // identical. Keep their copy, and take the next save at its word.
        preRemoteByFile.delete(rel);
        correcting.add(rel);
        if (clean) await backupToTrash(rel).catch(() => {});
        const msg = `${rel}: your save put back text a collaborator had removed, so it was left out`;
        warn(`${msg}. Your version is in .pf-sync-trash/; to keep the text, add it and save again`);
        notify('ParaFrames Live', msg);
      }
      scheduleDiskWrite(rel);
    }
  }

  // The shared text with this machine's edits (base -> local) applied to it.
  function mergeLocal(base, local, remote) {
    // Nothing arrived from a peer since we last agreed, so the local file is a
    // straightforward advance on the shared state.
    if (remote === base) return { merged: local, clean: true };
    // Otherwise both sides moved. Treating the local file as truth here is what
    // silently erased peers' edits: an editor writes the whole buffer, including
    // the parts it never saw change. So take only its delta.
    const [merged, applied] = dmp.patch_apply(dmp.patch_make(base, local), remote);
    return { merged, clean: applied.every(Boolean) };
  }

  function onLocalUnlink(abs) {
    const rel = toRel(abs);
    if (!shouldSync(rel)) return;
    seenOnDisk.delete(rel);
    if (!files.has(rel)) return;
    doc.transact(() => files.delete(rel), LOCAL);
    log(`✖ ${rel} (deleted locally → removed for peer)`);
  }

  // -------------------------------------------------------------------------
  // startup
  // -------------------------------------------------------------------------
  //
  // Bring the disk and the shared state together. `lastBase` is what this disk
  // held when we last left the session (null on a first join), and `lastFiles`
  // the files the session had then.
  async function reconcile(lastBase, lastFiles) {
    const disk = await scanDisk();
    // Not in the scan does not mean gone: it may be ignored, binary or too large.
    const missing = (rel) => !disk.has(rel) && !fs.existsSync(toAbs(rel));
    // If nothing we had is left, the folder was emptied or re-created. That is
    // not a request to delete the project for everyone.
    const folderIntact = lastBase !== null && [...lastBase.keys()].some((rel) => disk.has(rel));

    // Decide everything in one go, with no awaits, so that remote changes cannot
    // land halfway through. The disk work follows.
    const work = [];
    doc.transact(() => {
      for (const rel of [...files.keys()]) {
        if (!shouldSync(rel)) continue;
        const ytext = files.get(rel);
        const shared = ytext.toString();
        const local = disk.get(rel);
        const base = lastBase?.get(rel);
        ensureObserved(rel);
        baseByFile.set(rel, shared);

        if (local === shared) {
          seenOnDisk.set(rel, local);
        } else if (local === undefined) {
          if (folderIntact && base === shared && missing(rel)) {
            files.delete(rel);
            observed.delete(rel);
            log(`✖ ${rel} (deleted here while away → removed for peers)`);
          } else {
            work.push(async () => {
              if (!missing(rel)) await backupToTrash(rel);
              await writeToDisk(rel);
            });
          }
        } else if (local === base) {
          seenOnDisk.set(rel, local);
          work.push(() => writeToDisk(rel)); // only others changed it
        } else if (base === undefined) {
          work.push(async () => {
            warn(
              `${rel}: your local copy differs from the shared copy at startup — ` +
                `adopting the shared version (your local copy saved to .pf-sync-trash). ` +
                `Tip: git pull to a clean tree before starting to avoid this.`,
            );
            await backupToTrash(rel);
            await writeToDisk(rel);
          });
        } else {
          const { merged, clean } = mergeLocal(base, local, shared);
          setYText(ytext, merged);
          baseByFile.set(rel, merged);
          seenOnDisk.set(rel, local);
          log(`⇧ ${rel} (edited here while away${merged === local ? '' : ' → merged'})`);
          work.push(async () => {
            if (!clean) {
              warn(
                `${rel}: your edits while away overlapped a collaborator's — merged, ` +
                  `your version saved to .pf-sync-trash/`,
              );
              await backupToTrash(rel);
            }
            await writeToDisk(rel);
          });
        }
      }

      for (const [rel, content] of disk) {
        if (files.has(rel)) continue;
        // We had it, the session had it, and now the session does not: deleted by
        // someone while we were away. An edit of ours since then outranks that.
        if (lastFiles.has(rel) && lastBase?.get(rel) === content) {
          work.push(() => trashDeleted(rel));
          continue;
        }
        const ytext = new Y.Text();
        ytext.insert(0, content);
        files.set(rel, ytext);
        ensureObserved(rel);
        baseByFile.set(rel, content);
        seenOnDisk.set(rel, content);
      }
    }, LOCAL);
    // Deletions are handled above; what is noted from here on is news.
    deferred.clear();
    // Our edits are merged from this point on. If we are killed before the disk
    // work is done, they must not be merged a second time.
    saveDocNow({ reconciling: true });

    for (const step of work) await step();

    live = true;
    for (const rel of deferred) {
      if (files.has(rel)) scheduleDiskWrite(rel);
      else if (seenOnDisk.has(rel)) trashDeleted(rel);
    }
    deferred.clear();
    saveDocNow();
    doc.on('update', saveDocSoon);

    log(`reconciled: ${files.size} file(s) in the shared session`);
  }

  function watch() {
    const watcher = chokidar.watch(config.root, {
      ignoreInitial: true, // reconcile() already handled the current tree
      ignored: (p) => excludeMatch(toRel(p)),
      awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 20 },
    });
    watcher
      .on('add', (p) => onLocalUpsert(p).catch((e) => warn(e.message)))
      .on('change', (p) => onLocalUpsert(p).catch((e) => warn(e.message)))
      .on('unlink', (p) => onLocalUnlink(p))
      // Only now are edits actually picked up; saying so any earlier is a lie.
      .on('ready', () => log(`watching ${config.root}`));
  }

  // -------------------------------------------------------------------------
  // version history, on request from another `tracker` command (see control.js)
  // -------------------------------------------------------------------------
  const history = savedDocFile ? new History(doc) : null;

  // A command often follows straight after a save the watcher has not reported
  // yet. Wait until what is on disk has been picked up.
  async function settleDisk() {
    const deadline = Date.now() + 3000;
    do {
      await new Promise((r) => setTimeout(r, 200));
      const disk = await scanDisk();
      const pending = [...disk].some(([rel, text]) => seenOnDisk.get(rel) !== text);
      if (!pending && !writeTimers.size && !writing.size) return;
    } while (Date.now() < deadline);
  }

  const describe = ({ files: saved, ...cp }) => ({ ...cp, fileCount: Object.keys(saved).length });
  const under = (rel, wanted) => wanted === null || rel === wanted || rel.startsWith(`${wanted}/`);

  function compareFiles(rels, before, after, labels) {
    const changed = [];
    for (const rel of rels) {
      const [a, b] = [before(rel), after(rel)];
      if (a === b) continue;
      const status = a === null ? 'added' : b === null ? 'deleted' : 'changed';
      const named = { from: `${rel} (${labels[0]})`, to: `${rel} (${labels[1]})` };
      changed.push({ path: rel, status, diff: unifiedDiff(a, b, named) });
    }
    return changed;
  }

  function checkRestorable(cp, paths) {
    if (!paths?.length) throw new Error('name the files to restore');
    for (const rel of paths) {
      if (!Object.hasOwn(cp.files, rel)) throw new Error(`${rel} is not in checkpoint ${cp.id}`);
      if (!shouldSync(rel)) throw new Error(`${rel} is excluded from syncing on this machine`);
    }
  }

  const historyCommands = {
    async checkpoint({ name }) {
      await settleDisk();
      return describe(history.create({ name, author: config.username }));
    },

    history({ path: wanted = null }) {
      return history
        .list()
        .filter((cp) => Object.keys(cp.files).some((rel) => under(rel, wanted)))
        .map(describe);
    },

    // `refs` holds one or two checkpoints, optionally followed by a path.
    async compare({ refs, path: wanted = null }) {
      const old = history.get(refs[0]);
      const other = refs[1] ? history.get(refs[1]) : null;
      if (!other) await settleDisk();
      // An automatic checkpoint only covers the files that were being restored, so
      // files it lacks say nothing about whether they existed.
      const covers = (cp, rel) => !cp?.auto || Object.hasOwn(cp.files, rel);
      const all = new Set([...Object.keys(old.files), ...(other ? Object.keys(other.files) : files.keys())]);
      const after = other ? (rel) => history.textAt(other, rel) : (rel) => history.textNow(rel);
      return compareFiles(
        [...all].filter((rel) => under(rel, wanted) && covers(old, rel) && covers(other, rel)).sort(),
        (rel) => history.textAt(old, rel),
        after,
        [old.id, other?.id ?? 'now'],
      );
    },

    async previewRestore({ ref, paths }) {
      const cp = history.get(ref);
      checkRestorable(cp, paths);
      await settleDisk();
      return {
        checkpoint: describe(cp),
        changes: compareFiles(
          paths,
          (rel) => history.textNow(rel),
          (rel) => history.textAt(cp, rel),
          ['now', cp.id],
        ),
      };
    },

    async restore({ ref, paths }) {
      const cp = history.get(ref);
      checkRestorable(cp, paths);
      await settleDisk();
      // Read everything first, so a damaged copy stops the restore before any
      // file has changed.
      const texts = new Map(paths.map((rel) => [rel, history.textAt(cp, rel)]));
      const changed = [...texts].filter(([rel, text]) => history.textNow(rel) !== text);
      let undo = null;
      if (changed.some(([rel]) => files.has(rel))) {
        const label = `before restoring ${changed.map(([rel]) => rel).join(', ')}`;
        const limit = history.limits.nameLength;
        undo = history.create({
          name: label.length > limit ? `before restoring ${changed.length} files` : label,
          author: config.username,
          auto: true,
          paths: changed.map(([rel]) => rel),
        });
      }
      doc.transact(() => {
        for (const [rel, text] of changed) {
          if (!files.has(rel)) files.set(rel, new Y.Text());
          setYText(files.get(rel), text, RESTORE_VERSION);
        }
      }, RESTORE_VERSION);
      for (const [rel] of changed) log(`↶ ${rel} (restored from ${cp.id})`);
      return {
        restored: changed.map(([rel]) => rel),
        undo: undo && describe(undo),
        online: provider.ws?.readyState === 1,
      };
    },

    deleteCheckpoint({ ref }) {
      const cp = history.get(ref);
      history.delete(cp);
      return describe(cp);
    },
  };

  let stopControl = () => {};
  async function acceptCommands() {
    if (!history) return;
    try {
      stopControl = await serveControl(config, (op, args) => {
        if (!Object.hasOwn(historyCommands, op)) {
          throw new Error('the running session is a different version of tracker; restart it');
        }
        return historyCommands[op](args);
      });
    } catch (err) {
      warn(`version history commands are unavailable: ${err.message}`);
    }
  }

  function connectPresence(awareness) {
    awareness.setLocalStateField('user', { name: config.name });
    let lastPeers = '';
    awareness.on('change', () => {
      const peers = [...awareness.getStates().entries()]
        .filter(([id]) => id !== awareness.clientID)
        .map(([, s]) => s.user?.name)
        .filter(Boolean)
        .sort();
      const key = peers.join(',');
      if (key === lastPeers) return;
      const previous = lastPeers ? lastPeers.split(',') : [];
      lastPeers = key;
      if (peers.length) {
        log(`👥 online with: ${peers.join(', ')}`);
        // A detached session logs to a file nobody reads, so the arrival of a
        // collaborator is worth surfacing where it will be seen.
        const arrived = peers.filter((p) => !previous.includes(p));
        if (arrived.length) notify('ParaFrames Live', `${arrived.join(', ')} joined the session`);
      } else {
        log('👥 no other collaborators online');
        if (previous.length) notify('ParaFrames Live', `${previous.join(', ')} left the session`);
      }
    });
  }

  // -------------------------------------------------------------------------
  // transport
  // -------------------------------------------------------------------------
  log('ParaFrames Live');
  log(`root=${config.root}`);
  gitSet = await gitCandidates(config.root);
  log(
    gitSet
      ? `respecting .gitignore (${gitSet.size} candidate files in the repo)`
      : 'not a git repo — falling back to the default exclude list',
  );

  // Load what we had before connecting, so that edits of ours which never reached
  // the relay go out with the first exchange.
  const lastBase = savedDocFile ? loadSavedDoc(savedDocFile, doc, RESTORED) : null;
  const lastFiles = new Set(files.keys());

  let provider;
  if (config.mode === 'legacy') {
    // The original unencrypted shared-secret relay. Kept working on purpose so
    // existing self-hosted deployments do not break (RFC 001 §11).
    const { WebsocketProvider } = await import('y-websocket');
    const WS = (await import('ws')).default;
    log(`room=${config.room} relay=${config.relay} name=${config.name} (legacy, unencrypted)`);
    provider = new WebsocketProvider(config.relay, config.room, doc, {
      WebSocketPolyfill: WS,
      params: config.token ? { token: config.token } : {},
      connect: true,
    });
    provider.on('status', ({ status }) => log(`relay: ${status}`));
  } else {
    log(
      `session=${config.owner}/${config.session} relay=${config.relay} ` +
        `as=${config.username} name=${config.name}`,
    );
    // node's global WebSocket cannot set request headers, so the daemon supplies
    // the `ws` package explicitly (the browser viewer uses the global instead).
    const WSImpl = (await import('ws')).default;
    provider = new EncryptedProvider({
      WebSocketImpl: WSImpl,
      relay: config.relay,
      owner: config.owner,
      session: config.session,
      username: config.username,
      token: config.token,
      roomKey: config.roomKey,
      allow: config.allow,
      clientVersion: config.clientVersion,
      doc,
    });
    provider.on('status', ({ status, reason }) =>
      log(`relay: ${status}${reason ? ` (${reason})` : ''}`),
    );
    provider.on('relay-error', (msg) => warn(`relay: ${msg.code} ${msg.reason ?? ''}`));
    provider.on('peer-key-mismatch', (peer) =>
      warn(`ignoring ${peer}: their invite key does not match this session`),
    );
    provider.on('error', (err) => warn(`sync: ${err.message}`));
    provider.on('room-gone', () =>
      warn('the relay no longer has this session — waiting for its owner to share it again'),
    );
    provider.on('not-stored', (reason) =>
      warn(`the relay is not keeping this session's latest changes (${reason})`),
    );
    provider.on('stored-entry-unreadable', (sender) =>
      warn(`skipped a damaged stored update from ${sender}`),
    );
    provider.on('sync-timeout', () =>
      warn('no peer sent its state within 10s — proceeding with local files as the baseline'),
    );
    provider.on('fatal', ({ code, reason }) => {
      console.error(`[${stamp()}] ✖ ${reason} (${code})`);
      notify('ParaFrames Live — session stopped', reason);
      saveDocNow();
      process.exit(1);
    });
    await provider.connect();
  }

  connectPresence(provider.awareness);

  // Wait for the first successful sync so reconcile() sees the shared state.
  await new Promise((resolve) => {
    if (provider.synced) return resolve();
    provider.once('sync', () => resolve());
  });
  log('synced with relay');

  await reconcile(lastBase, lastFiles);
  await acceptCommands();
  watch();

  // Some editors hold unsaved text indefinitely, which makes them invisible to a
  // filesystem watcher. Where one can be asked to save, ask it.
  const stopAutosave = config.autosave
    ? startAutosave({ ide: config.autosave, log, warn })
    : () => {};

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log('shutting down');
    stopAutosave();
    stopControl();
    saveDocNow();
    if (provider.close) await provider.close();
    else provider.destroy();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// No auto-run on import. A `import.meta.url === process.argv[1]` guard here is
// not safe once this is bundled into a single executable: the two can coincide,
// so merely importing runSync would start a legacy daemon on every command. The
// legacy entry point lives in src/pf-sync.js instead.
