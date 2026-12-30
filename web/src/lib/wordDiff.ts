export type WordPartType = 'same' | 'add' | 'del';

export interface WordPart {
  type: WordPartType;
  text: string;
}

/**
 * Small, dependency-free word-level diff used by DiffView's inline highlights.
 *
 * Tokenization is deliberately simple:
 * - ASCII identifiers / numbers stay whole (so "foobar" -> "foobaz" highlights the tail),
 * - whitespace runs stay together,
 * - every other code point (CJK, punctuation, emoji) is its own token so Chinese text
 *   diffs at character granularity.
 *
 * Returns parts whose concatenation equals the original text for each side
 * (del parts belong to oldText, add parts to newText, same parts are shared).
 */
const TOKEN_RE = /[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/gu;
const IDENT_RE = /[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)|[A-Z]?[a-z]+|[0-9]+|[A-Z]+|_+/g;

export function tokenizeWords(text: string): string[] {
  const raw = text.match(TOKEN_RE) ?? [];
  const out: string[] = [];
  for (const t of raw) {
    if (/^[A-Za-z0-9_]+$/.test(t)) {
      const parts = t.match(IDENT_RE);
      if (parts) out.push(...parts);
      else out.push(t);
    } else {
      out.push(t);
    }
  }
  return out;
}

function pushPart(out: WordPart[], type: WordPartType, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === type) last.text += text;
  else out.push({ type, text });
}

const MAX_LCS_CELLS = 400_000;

export function diffWords(oldText: string, newText: string): WordPart[] {
  if (oldText === newText) return oldText ? [{ type: 'same', text: oldText }] : [];
  if (!oldText) return newText ? [{ type: 'add', text: newText }] : [];
  if (!newText) return [{ type: 'del', text: oldText }];

  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);
  if (a.length === 0) return [{ type: 'add', text: newText }];
  if (b.length === 0) return [{ type: 'del', text: oldText }];

  let pre = 0;
  const maxPre = Math.min(a.length, b.length);
  while (pre < maxPre && a[pre] === b[pre]) pre++;

  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const out: WordPart[] = [];
  for (let i = 0; i < pre; i++) pushPart(out, 'same', a[i]);

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);
  const n = aMid.length;
  const m = bMid.length;

  if (n === 0) {
    for (const t of bMid) pushPart(out, 'add', t);
  } else if (m === 0) {
    for (const t of aMid) pushPart(out, 'del', t);
  } else if (n * m > MAX_LCS_CELLS) {
    // Very long line: skip the quadratic table, still keep prefix/suffix highlights.
    for (const t of aMid) pushPart(out, 'del', t);
    for (const t of bMid) pushPart(out, 'add', t);
  } else {
    const width = m + 1;
    const dp = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * width + j] = aMid[i] === bMid[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        pushPart(out, 'same', aMid[i]);
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        pushPart(out, 'del', aMid[i]);
        i++;
      } else {
        pushPart(out, 'add', bMid[j]);
        j++;
      }
    }
    while (i < n) pushPart(out, 'del', aMid[i++]);
    while (j < m) pushPart(out, 'add', bMid[j++]);
  }

  for (let i = a.length - suf; i < a.length; i++) pushPart(out, 'same', a[i]);
  return out;
}

/** Keep only the spans that belong on one side's diff line (shared text + that side's edits). */
export function wordPartsForSide(parts: WordPart[], side: 'add' | 'del'): WordPart[] {
  return parts.filter((p) => p.type === 'same' || p.type === side);
}

/** Concatenate the old/new sides of a word diff (handy for tests and sanity checks). */
export function joinWordDiff(parts: WordPart[]): { oldText: string; newText: string } {
  let oldText = '';
  let newText = '';
  for (const p of parts) {
    if (p.type !== 'add') oldText += p.text;
    if (p.type !== 'del') newText += p.text;
  }
  return { oldText, newText };
}
