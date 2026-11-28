// diff-speed-01 entry: a fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly makefun-diff 1.0.0's patch of { old, new }:
// the common line prefix and suffix are kept, the middle is settled by
// Myers's greedy search (furthest-into-the-old-text wins, a deletion beats
// an insertion on a tie), and the patch is written with 3 lines of context
// per hunk, change runs at most 6 kept lines apart sharing a hunk, and a
// "%" line after any line that ends its text without a newline.
//
// Written from scratch for speed: lines are interned to integer ids so the
// search compares numbers, the search itself runs on typed arrays with a
// per-depth trace that is walked backwards to recover the exact script the
// greedy search found, and the patch is assembled from the split parts
// without materialising per-line strings.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const OP_CHAR = ['=', '-', '+'];
const BARE_BASE = 0x40000000;

/**
 * Split a text into lines the way the spec cuts them: after every "\n",
 * with a trailing partial line kept bare. Returns the split parts, the
 * line count, the interned line ids, and whether the last line is bare.
 */
function splitLines(text, mapNL, mapBare) {
  const parts = text.split('\n');
  const lastIdx = parts.length - 1;
  const bare = parts[lastIdx] !== '';
  const count = lastIdx + (bare ? 1 : 0);
  const ids = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const part = parts[i];
    if (i < lastIdx) {
      let id = mapNL.get(part);
      if (id === undefined) {
        id = mapNL.size;
        mapNL.set(part, id);
      }
      ids[i] = id;
    } else {
      let id = mapBare.get(part);
      if (id === undefined) {
        id = mapBare.size;
        mapBare.set(part, id);
      }
      ids[i] = BARE_BASE + id;
    }
  }
  return { parts, count, ids, bare };
}

/**
 * The edit runs of the middle slices A[aOff .. aOff+n) and B[bOff .. bOff+m)
 * under the greedy Myers search, as merged { kind, count } runs in order.
 * Positions are consumed counts: X old lines and Y new lines consumed, on
 * diagonal k = X - Y; the trace keeps, per depth d, the furthest X reached
 * on each diagonal, and the script is recovered by walking it backwards
 * with the same candidate rule the forward search used.
 */
function editRuns(A, aOff, n, B, bOff, m) {
  if (n === 0 && m === 0) return [];
  // Depth 0: the opening snake on diagonal 0.
  let x = 0;
  while (x < n && x < m && A[aOff + x] === B[bOff + x]) x++;
  // The trace: per depth d, the furthest X reached on each diagonal
  // k = -d, -d + 2, ..., d, stored at index (k + d) / 2. A depth's array
  // is the next depth's only input, so the arrays stay cache-small.
  const trace = [Int32Array.of(x)];
  if (x >= n && x >= m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let endD = -1;
  let endK = 0;
  for (let d = 1; d <= n + m; d++) {
    const prev = trace[d - 1];
    const curr = new Int32Array(d + 1);
    let k = -d;
    // Diagonal -d is reached by insertions alone, diagonal d by deletions
    // alone; between them both candidates compete. insIdx walks the
    // previous depth's array: this depth's deletion index is the last
    // depth-step's insertion index.
    let insIdx = 0;
    {
      // k = -d: insertion from diagonal -d + 1 (prev index 0).
      const vx = prev[0];
      if (vx >= 0 && vx - k - 1 < m) {
        let cx = vx;
        let cy = cx - k;
        while (cx < n && cy < m && A[aOff + cx] === B[bOff + cy]) {
          cx++;
          cy++;
        }
        curr[0] = cx;
        if (cx >= n && cy >= m) {
          endD = d;
          endK = k;
        }
      } else curr[0] = -1;
    }
    if (endD < 0) {
      for (let j = 1; j < d; j++) {
        k += 2;
        const delIdx = insIdx;
        insIdx = j;
        // Candidates from depth d - 1: a deletion extends diagonal k - 1
        // by one old line, an insertion extends diagonal k + 1 by one new
        // line. The candidate further into the old text wins; a tie goes
        // to the deletion.
        let best = -1;
        const vd = prev[delIdx];
        if (vd >= 0 && vd < n) best = vd + 1;
        const vi = prev[insIdx];
        if (vi >= 0 && vi - k - 1 < m && vi > best) best = vi;
        if (best < 0) {
          curr[j] = -1;
          continue;
        }
        let cx = best;
        let cy = cx - k;
        while (cx < n && cy < m && A[aOff + cx] === B[bOff + cy]) {
          cx++;
          cy++;
        }
        curr[j] = cx;
        if (cx >= n && cy >= m) {
          endD = d;
          endK = k;
          break;
        }
      }
    }
    if (endD < 0 && d >= 1) {
      // k = d: deletion from diagonal d - 1 (prev index d - 1).
      k = d;
      const vx = prev[d - 1];
      if (vx >= 0 && vx < n) {
        let cx = vx + 1;
        let cy = cx - k;
        while (cx < n && cy < m && A[aOff + cx] === B[bOff + cy]) {
          cx++;
          cy++;
        }
        curr[d] = cx;
        if (cx >= n && cy >= m) {
          endD = d;
          endK = k;
        }
      } else curr[d] = -1;
    }
    trace.push(curr);
    if (endD >= 0) break;
  }
  if (endD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the trace backwards, emitting segments newest first: each depth's
  // snake (a keep run), then the single edit that led into it. The
  // candidate rule is the forward search's own, read off depth d - 1.
  const segments = [];
  let k = endK;
  let curX = trace[endD][(k + endD) >> 1];
  for (let d = endD; d >= 1; d--) {
    const prev = trace[d - 1];
    let prevK = 0;
    let preX = -1;
    let isDel = false;
    if (k > -d) {
      const vx = prev[(k + d - 2) >> 1];
      if (vx >= 0 && vx < n) {
        preX = vx + 1;
        prevK = k - 1;
        isDel = true;
      }
    }
    if (k < d) {
      const vx = prev[(k + d) >> 1];
      if (vx >= 0 && vx - k - 1 < m && vx > preX) {
        preX = vx;
        prevK = k + 1;
        isDel = false;
      }
    }
    const snake = curX - preX;
    if (snake > 0) segments.push(KEEP, snake);
    segments.push(isDel ? DELETE : INSERT, 1);
    curX = prev[(prevK + d - 1) >> 1];
    k = prevK;
  }
  if (curX > 0) segments.push(KEEP, curX);

  // Reverse into runs, merging neighbours of one kind (the reference's
  // path components never hold two runs of a kind side by side).
  const runs = [];
  for (let i = segments.length - 2; i >= 0; i -= 2) {
    const kind = segments[i];
    const count = segments[i + 1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** One line as the patch writes it: its op, the line, and "%" when bare. */
function writtenLine(out, op, part, isBare) {
  if (isBare) out.push(op, part, '\n%\n');
  else out.push(op, part, '\n');
}

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const mapNL = new Map();
  const mapBare = new Map();
  const ta = splitLines(input.old, mapNL, mapBare);
  const tb = splitLines(input.new, mapNL, mapBare);
  const a = ta.ids;
  const b = tb.ids;
  const n = ta.count;
  const m = tb.count;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const pLim = n < m ? n : m;
  while (prefix < pLim && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  const sLim = (n - prefix < m - prefix ? n - prefix : m - prefix);
  while (suffix < sLim && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a, prefix, n - prefix - suffix, b, prefix, m - prefix - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const chO = [];
  const chP = [];
  const chD = [];
  const chI = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    const last = chO.length - 1;
    if (last < 0 || chO[last] + chD[last] !== o || chP[last] + chI[last] !== p) {
      chO.push(o);
      chP.push(p);
      chD.push(0);
      chI.push(0);
    }
    const idx = chO.length - 1;
    if (r.kind === DELETE) {
      chD[idx] += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      chI[idx] += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunkFirst = [];
  const hunkLast = [];
  for (let c = 0; c < chO.length; c++) {
    const h = hunkFirst.length - 1;
    if (h >= 0) {
      const prev = hunkLast[h];
      if (chO[c] - (chO[prev] + chD[prev]) <= 2 * CONTEXT) {
        hunkLast[h] = c;
        continue;
      }
    }
    hunkFirst.push(c);
    hunkLast.push(c);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunkFirst.length} deleted=${deleted} inserted=${inserted}\n`];
  const aParts = ta.parts;
  const bParts = tb.parts;
  const aLast = n - 1;
  const bLast = m - 1;
  for (let h = 0; h < hunkFirst.length; h++) {
    const first = hunkFirst[h];
    const last = hunkLast[h];
    const oldStart = Math.max(0, chO[first] - CONTEXT);
    const newStart = chP[first] - (chO[first] - oldStart);
    const after = Math.min(CONTEXT, n - (chO[last] + chD[last]));
    const oldEnd = chO[last] + chD[last] + after;
    const newEnd = chP[last] + chI[last] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let c = first; c <= last; c++) {
      for (; at < chO[c]; at++) writtenLine(out, OP_CHAR[KEEP], aParts[at], ta.bare && at === aLast);
      for (let i = 0; i < chD[c]; i++) {
        const idx = chO[c] + i;
        writtenLine(out, OP_CHAR[DELETE], aParts[idx], ta.bare && idx === aLast);
      }
      for (let i = 0; i < chI[c]; i++) {
        const idx = chP[c] + i;
        writtenLine(out, OP_CHAR[INSERT], bParts[idx], tb.bare && idx === bLast);
      }
      at = chO[c] + chD[c];
    }
    for (; at < oldEnd; at++) writtenLine(out, OP_CHAR[KEEP], aParts[at], ta.bare && at === aLast);
  }
  return out.join('');
}
