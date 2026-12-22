/**
 * Pure merge helpers (no DOM, no network): three-way merges against the last synced "base".
 */

/** Deep-ish equality for the plain JSON values we compare (strings, numbers, arrays, small objects). */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == b; // null and undefined are the same "nothing"
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => same(x, bb[i]));
  }
  const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export type Side = 'local' | 'remote';

/**
 * Three-way merge of one value. Only one side changed → that side. Both changed to different values →
 * `prefer` wins (the side edited most recently).
 */
export function pick<T>(base: T | undefined, local: T, remote: T, prefer: Side): { value: T; from: Side | 'both' } {
  if (same(local, remote)) return { value: local, from: 'both' };
  if (base !== undefined && same(remote, base)) return { value: local, from: 'local' };
  if (base !== undefined && same(local, base)) return { value: remote, from: 'remote' };
  return prefer === 'local' ? { value: local, from: 'local' } : { value: remote, from: 'remote' };
}

/** Field-by-field three-way merge of two records with the same keys. */
export function mergeRecord<T extends Record<string, unknown>>(base: T | undefined, local: T, remote: T, prefer: Side): T {
  const out = {} as Record<string, unknown>;
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    out[k] = pick(base?.[k], local[k], remote[k], prefer).value;
  }
  return out as T;
}

/**
 * Three-way merge of a string-keyed map (e.g. card order by issue number). A key removed on one side and
 * untouched on the other is removed; edited beats removed.
 */
export function mergeMap<V>(base: Record<string, V> = {}, local: Record<string, V> = {}, remote: Record<string, V> = {}, prefer: Side): Record<string, V> {
  const out: Record<string, V> = {};
  for (const k of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const b = base[k], l = local[k], r = remote[k];
    const inB = k in base, inL = k in local, inR = k in remote;
    if (inL && inR) out[k] = pick(inB ? b : undefined, l, r, prefer).value;
    else if (inL && !inR) {
      if (!inB || !same(l, b)) out[k] = l; // new locally, or edited locally while deleted remotely
    } else if (inR && !inL) {
      if (!inB || !same(r, b)) out[k] = r;
    }
  }
  return out;
}

/* ------------------------------- text merge -------------------------------- */

interface Hunk {
  /** Base lines [start, end) replaced by `lines`. */
  start: number;
  end: number;
  lines: string[];
}

const MAX_CELLS = 4_000_000;

/** Hunks that turn `base` into `other`, from a longest-common-subsequence alignment. */
function hunks(base: string[], other: string[]): Hunk[] | null {
  // Trim the common prefix/suffix first: edits are usually small.
  let pre = 0;
  while (pre < base.length && pre < other.length && base[pre] === other[pre]) pre++;
  let suf = 0;
  while (suf < base.length - pre && suf < other.length - pre && base[base.length - 1 - suf] === other[other.length - 1 - suf]) suf++;
  const a = base.slice(pre, base.length - suf);
  const b = other.slice(pre, other.length - suf);
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) return null;
  // LCS table (suffix form) so we can walk forward.
  const n = a.length, m = b.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const out: Hunk[] = [];
  let i = 0, j = 0;
  let cur: Hunk | null = null;
  const flush = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i === n || t[i * w + j + 1] >= t[(i + 1) * w + j])) {
      cur ??= { start: pre + i, end: pre + i, lines: [] };
      cur.lines.push(b[j++]);
    } else {
      cur ??= { start: pre + i, end: pre + i, lines: [] };
      i++;
      cur.end = pre + i;
    }
  }
  flush();
  return out;
}

/**
 * Line-based three-way merge (like `git merge-file`). Returns the merged text, or `conflict: true`
 * when both sides changed the same lines differently.
 */
export function mergeText(base: string, local: string, remote: string): { text: string; conflict: boolean } {
  if (local === remote) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };
  if (remote === base) return { text: local, conflict: false };
  const B = base.split('\n');
  const hl = hunks(B, local.split('\n'));
  const hr = hunks(B, remote.split('\n'));
  if (!hl || !hr) return { text: remote, conflict: true };
  const all = [...hl.map((h) => ({ ...h, side: 'l' as const })), ...hr.map((h) => ({ ...h, side: 'r' as const }))].sort(
    (x, y) => x.start - y.start || x.end - y.end,
  );
  const out: string[] = [];
  let pos = 0;
  let prev: (Hunk & { side: 'l' | 'r' }) | null = null;
  for (const h of all) {
    // Changes from both sides that overlap or touch are a conflict, unless they are identical.
    if (prev && h.side !== prev.side && h.start <= prev.end) {
      if (h.start === prev.start && h.end === prev.end && same(h.lines, prev.lines)) continue;
      return { text: remote, conflict: true };
    }
    out.push(...B.slice(pos, h.start), ...h.lines);
    pos = h.end;
    prev = h;
  }
  out.push(...B.slice(pos));
  return { text: out.join('\n'), conflict: false };
}
