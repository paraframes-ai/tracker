// Unified line diff, for showing what a checkpoint changes.

import DiffMatchPatch from 'diff-match-patch';

const CONTEXT = 3;

// Returns '' when the texts are equal. A null text means the file did not exist.
export function unifiedDiff(before, after, { from, to }) {
  if (before === after) return '';
  const dmp = new DiffMatchPatch();
  dmp.Diff_Timeout = 5;
  const enc = dmp.diff_linesToChars_(before ?? '', after ?? '');
  const diffs = dmp.diff_main(enc.chars1, enc.chars2, false);
  dmp.diff_charsToLines_(diffs, enc.lineArray);

  // One entry per line: [' ' | '-' | '+', text, old line number, new line number]
  const lines = [];
  let a = 1;
  let b = 1;
  for (const [op, text] of diffs) {
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      lines.push([op === 0 ? ' ' : op < 0 ? '-' : '+', line, a, b]);
      if (op <= 0) a++;
      if (op >= 0) b++;
    }
  }

  const out = [`--- ${before === null ? '(no file)' : from}`, `+++ ${after === null ? '(no file)' : to}`];
  let i = 0;
  while (i < lines.length) {
    if (lines[i][0] === ' ') {
      i++;
      continue;
    }
    const start = Math.max(0, i - CONTEXT);
    let last = i; // last changed line of this hunk
    for (let j = i; j < lines.length && j - last <= CONTEXT * 2; j++) if (lines[j][0] !== ' ') last = j;
    const hunk = lines.slice(start, last + 1 + CONTEXT);
    const olds = hunk.filter(([k]) => k !== '+').length;
    const news = hunk.filter(([k]) => k !== '-').length;
    // An empty side is numbered by the line before it.
    out.push(
      `@@ -${hunk[0][2] - (olds ? 0 : 1)},${olds} +${hunk[0][3] - (news ? 0 : 1)},${news} @@`,
    );
    for (const [kind, text] of hunk) {
      out.push(kind + text.replace(/\n$/, ''));
      if (!text.endsWith('\n')) out.push('\\ No newline at end of file');
    }
    i = start + hunk.length;
  }
  return out.join('\n');
}
