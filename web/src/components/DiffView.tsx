import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlignJustify, ChevronDown, ChevronRight, Columns2, ListChecks, Minus, Plus } from 'lucide-react';
import { Spinner } from './ui';
import { ImageDiff } from './ImageDiff';
import { diffWords, wordPartsForSide, type WordPart } from '../lib/wordDiff';

export interface HunkLine {
  kind: 'add' | 'del' | 'ctx' | 'nonewline';
  oldNo: number | null;
  newNo: number | null;
  text: string;
  /** 0-based index of the raw hunk body line (every line after @@, including "\\ No newline"), used for stage-lines. */
  rawIndex: number;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: HunkLine[];
}

export interface ParsedDiff {
  meta: string[];
  hunks: Hunk[];
}

export type DiffViewMode = 'unified' | 'split';

export interface DiffImageInfo {
  repo: string;
  oldSha?: string | null;
  newSha: string;
  path: string;
  oldPath?: string | null;
  binary: boolean;
  deleted?: boolean;
}

export interface DiffViewProps {
  unified: string;
  binary?: boolean;
  staged?: boolean;
  onStageHunk?: (hunkIndex: number) => void;
  hunkBusy?: number | null;
  hunkDisabled?: boolean;
  sign?: boolean;
  stageLabel?: string;
  unstageLabel?: string;
  /** Initial / controlled preferred view mode. Users can still toggle locally; narrow screens fall back to unified. */
  viewMode?: DiffViewMode;
  /** Enables per-line selection + staging via POST /api/worktree/stage-lines. */
  onStageLines?: (hunkIndex: number, rawIndices: number[], staged: boolean) => Promise<void>;
  /** Enables image diff rendering for binary image files. */
  image?: DiffImageInfo;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg)$/i;

export function isImagePath(path: string | null | undefined): boolean {
  return Boolean(path && IMAGE_EXT_RE.test(path));
}

export function parseUnified(unified: string): ParsedDiff {
  const meta: string[] = [];
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  const rawLines = unified.split('\n');
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const push = (h: Hunk, ln: Omit<HunkLine, 'rawIndex'>) => {
    h.lines.push({ ...ln, rawIndex: h.lines.length });
  };

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      cur = null;
      meta.push(line);
      continue;
    }
    if (cur && line.startsWith('Binary files ')) {
      meta.push(line);
      continue;
    }
    const m = HUNK_RE.exec(line);
    if (m) {
      const h: Hunk = {
        header: line,
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      hunks.push(h);
      cur = h;
      oldNo = h.oldStart;
      newNo = h.newStart;
      continue;
    }
    if (!cur) {
      meta.push(line);
      continue;
    }
    const ch = line[0];
    if (ch === '\\') {
      push(cur, { kind: 'nonewline', oldNo: null, newNo: null, text: line });
    } else if (ch === '+') {
      push(cur, { kind: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) });
    } else if (ch === '-') {
      push(cur, { kind: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) });
    } else if (ch === ' ') {
      push(cur, { kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    } else if (line === '') {
      push(cur, { kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: '' });
    } else {
      // Unknown line (e.g. diffstat noise) — treat as context text.
      push(cur, { kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line });
    }
  }
  return { meta, hunks };
}

interface SplitRow {
  left: HunkLine | null;
  right: HunkLine | null;
  /** Full-width row (nonewline marker). */
  full?: HunkLine;
}

function lineClass(ln: HunkLine): string {
  return ln.kind === 'ctx' ? 'ctx' : ln.kind === 'add' ? 'add' : ln.kind === 'del' ? 'del' : 'nonewline';
}

function lineSign(ln: HunkLine): string {
  return ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ln.kind === 'ctx' ? ' ' : '';
}

const lineKey = (hi: number, rawIndex: number) => hi + ':' + rawIndex;

/** Pair consecutive del/add blocks for word-level highlighting. */
function buildWordPairs(hunks: Hunk[]): Map<string, WordPart[]> {
  const pairs = new Map<string, WordPart[]>();
  for (let hi = 0; hi < hunks.length; hi++) {
    const lines = hunks[hi].lines;
    let i = 0;
    while (i < lines.length) {
      const ln = lines[i];
      if (ln.kind === 'ctx' || ln.kind === 'nonewline') { i++; continue; }
      const dels: HunkLine[] = [];
      const adds: HunkLine[] = [];
      while (i < lines.length && (lines[i].kind === 'del' || lines[i].kind === 'add' || lines[i].kind === 'nonewline')) {
        const cur = lines[i];
        if (cur.kind === 'del') dels.push(cur);
        else if (cur.kind === 'add') adds.push(cur);
        i++;
      }
      const n = Math.min(dels.length, adds.length);
      for (let j = 0; j < n; j++) {
        const parts = diffWords(dels[j].text, adds[j].text);
        pairs.set(lineKey(hi, dels[j].rawIndex), parts);
        pairs.set(lineKey(hi, adds[j].rawIndex), parts);
      }
    }
  }
  return pairs;
}

/** Align lines into old/new columns; consecutive del/add blocks are paired side by side. */
function buildSplitRows(lines: HunkLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    if (ln.kind === 'ctx') {
      rows.push({ left: ln, right: ln });
      i++;
      continue;
    }
    if (ln.kind === 'nonewline') {
      rows.push({ left: ln, right: null, full: ln });
      i++;
      continue;
    }
    const dels: HunkLine[] = [];
    const adds: HunkLine[] = [];
    const trails: HunkLine[] = [];
    while (i < lines.length && (lines[i].kind === 'del' || lines[i].kind === 'add' || lines[i].kind === 'nonewline')) {
      const cur = lines[i];
      if (cur.kind === 'del') dels.push(cur);
      else if (cur.kind === 'add') adds.push(cur);
      else trails.push(cur);
      i++;
    }
    const n = Math.max(dels.length, adds.length);
    for (let j = 0; j < n; j++) {
      rows.push({ left: dels[j] ?? null, right: adds[j] ?? null });
    }
    for (const t of trails) rows.push({ left: t, right: null, full: t });
  }
  return rows;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(query).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    if (mq.addEventListener) mq.addEventListener('change', on);
    else mq.addListener(on);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', on);
      else mq.removeListener(on);
    };
  }, [query]);
  return matches;
}

function TriCheckbox(props: { checked: boolean; indeterminate: boolean; disabled?: boolean; onChange: () => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = props.indeterminate && !props.checked;
  }, [props.indeterminate, props.checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="diff-check"
      checked={props.checked}
      disabled={props.disabled}
      onChange={props.onChange}
      aria-label={props.label}
    />
  );
}

const LARGE_DIFF_LINES = 1200;
const HUNK_PAGE = 8;
const HUNK_LINE_INITIAL = 400;
const HUNK_LINE_STEP = 400;
const COLLAPSE_GAP = 12;

export function DiffView(props: DiffViewProps) {
  const {
    unified, binary, staged = false, onStageHunk, onStageLines, image,
    hunkBusy = null, hunkDisabled = false, viewMode,
  } = props;
  const parsed = useMemo(() => parseUnified(unified || ''), [unified]);
  const wordPairs = useMemo(() => buildWordPairs(parsed.hunks), [parsed]);

  const [mode, setMode] = useState<DiffViewMode>(viewMode ?? 'unified');
  useEffect(() => { if (viewMode) setMode(viewMode); }, [viewMode]);
  const narrow = useMediaQuery('(max-width: 680px)');
  const effectiveMode: DiffViewMode = narrow ? 'unified' : mode;

  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [linesBusy, setLinesBusy] = useState(false);
  const [selError, setSelError] = useState<string | null>(null);
  const [hunkLimit, setHunkLimit] = useState(HUNK_PAGE);
  const [hunkLines, setHunkLines] = useState<Record<number, number>>({});
  const [openGaps, setOpenGaps] = useState<Set<number>>(() => new Set());

  // A new diff (file switch, stage/unstage) invalidates selection and paging state.
  useEffect(() => {
    setHunkLimit(HUNK_PAGE);
    setHunkLines({});
    setOpenGaps(new Set());
    setSelected(new Set());
    setSelError(null);
  }, [unified]);

  useEffect(() => {
    if (!onStageLines) {
      setSelectMode(false);
      setSelected(new Set());
      setSelError(null);
    }
  }, [onStageLines]);

  if (binary) {
    if (image && (isImagePath(image.path) || isImagePath(image.oldPath))) {
      return (
        <ImageDiff
          repo={image.repo}
          oldSha={image.oldSha}
          newSha={image.newSha}
          path={image.path}
          oldPath={image.oldPath}
          binary={image.binary}
          deleted={image.deleted}
        />
      );
    }
    return <div className="diff-empty">二进制文件，无法以文本方式显示差异。</div>;
  }
  if (!unified || !unified.trim()) {
    return <div className="diff-empty">没有可显示的文本差异。</div>;
  }

  const totalLines = parsed.hunks.reduce((n, h) => n + h.lines.length, 0);
  const isLarge = totalLines > LARGE_DIFF_LINES;
  const shownHunkCount = isLarge ? Math.min(hunkLimit, parsed.hunks.length) : parsed.hunks.length;
  const shownHunks = parsed.hunks.slice(0, shownHunkCount);
  const hiddenHunkCount = parsed.hunks.length - shownHunkCount;
  const linesLocked = linesBusy || hunkDisabled || (hunkBusy !== null && hunkBusy !== undefined);

  const isPicked = (hi: number, rawIndex: number) => selected.has(lineKey(hi, rawIndex));

  const toggleLine = (hi: number, rawIndex: number) => {
    if (linesLocked) return;
    setSelError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      const k = lineKey(hi, rawIndex);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  };

  const toggleHunk = (hi: number, h: Hunk) => {
    if (linesLocked) return;
    setSelError(null);
    const changes = h.lines.filter((l) => l.kind === 'add' || l.kind === 'del');
    setSelected((prev) => {
      const next = new Set(prev);
      const allOn = changes.length > 0 && changes.every((l) => next.has(lineKey(hi, l.rawIndex)));
      for (const l of changes) {
        const k = lineKey(hi, l.rawIndex);
        if (allOn) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  };

  const toggleSelectMode = () => {
    if (linesBusy) return;
    if (selectMode) {
      setSelectMode(false);
      setSelected(new Set());
      setSelError(null);
    } else {
      setSelectMode(true);
    }
  };

  const stageSelected = async () => {
    if (!onStageLines || linesBusy || selected.size === 0 || linesLocked) return;
    const groups = new Map<number, number[]>();
    for (const k of selected) {
      const sep = k.indexOf(':');
      const hi = Number(k.slice(0, sep));
      const raw = Number(k.slice(sep + 1));
      if (!Number.isFinite(hi) || !Number.isFinite(raw)) continue;
      const arr = groups.get(hi);
      if (arr) arr.push(raw);
      else groups.set(hi, [raw]);
    }
    const ordered = Array.from(groups.entries())
      .map(([hi, raws]) => [hi, raws.sort((a, b) => a - b)] as [number, number[]])
      .sort((a, b) => a[0] - b[0]);
    if (ordered.length === 0) return;
    setLinesBusy(true);
    setSelError(null);
    try {
      for (const [hi, raws] of ordered) await onStageLines(hi, raws, !!staged);
      setSelected(new Set());
    } catch (e) {
      setSelError(e instanceof Error ? e.message : String(e));
    } finally {
      setLinesBusy(false);
    }
  };

  const renderText = (ln: HunkLine, hi: number): ReactNode => {
    if (ln.kind !== 'add' && ln.kind !== 'del') return ln.text;
    const parts = wordPairs.get(lineKey(hi, ln.rawIndex));
    if (!parts) return ln.text;
    const keep = ln.kind === 'add' ? 'add' : 'del';
    // 每行只显示自己这一侧的文字：删除行不混入新增内容，新增行不混入被删内容。
    return wordPartsForSide(parts, keep).map((p, i) => {
      if (p.type === 'same') return <span key={i}>{p.text}</span>;
      return <span key={i} className={'wd wd--' + p.type}>{p.text}</span>;
    });
  };

  const renderUnifiedLine = (ln: HunkLine, hi: number, li: number) => {
    const pickable = selectMode && (ln.kind === 'add' || ln.kind === 'del');
    return (
      <div key={li} className={'diff-line diff-line--' + lineClass(ln) + (selectMode ? ' has-pick' : '')}>
        {selectMode && (
          pickable
            ? <span className="diff-line__pick"><input type="checkbox" className="diff-check" checked={isPicked(hi, ln.rawIndex)} disabled={linesLocked} onChange={() => toggleLine(hi, ln.rawIndex)} aria-label={(ln.kind === 'add' ? '选择新增行 ' : '选择删除行 ') + (ln.newNo ?? ln.oldNo ?? ln.rawIndex + 1)} /></span>
            : <span className="diff-line__pick" aria-hidden="true" />
        )}
        <span className="diff-line__no">{ln.oldNo ?? ''}</span>
        <span className="diff-line__no">{ln.newNo ?? ''}</span>
        <span className="diff-line__sign">{lineSign(ln)}</span>
        <span className="diff-line__text">{renderText(ln, hi)}</span>
      </div>
    );
  };

  const renderSplitCell = (ln: HunkLine | null, hi: number, side: 'old' | 'new') => {
    if (!ln) return <div className="diff-split-cell diff-split-cell--empty" aria-hidden="true" />;
    const pickable = selectMode && (ln.kind === 'add' || ln.kind === 'del');
    return (
      <div className={'diff-split-cell diff-line diff-line--' + lineClass(ln) + (selectMode ? ' has-pick' : '')}>
        {selectMode && (
          pickable
            ? <span className="diff-line__pick"><input type="checkbox" className="diff-check" checked={isPicked(hi, ln.rawIndex)} disabled={linesLocked} onChange={() => toggleLine(hi, ln.rawIndex)} aria-label={(ln.kind === 'add' ? '选择新增行 ' : '选择删除行 ') + (ln.newNo ?? ln.oldNo ?? ln.rawIndex + 1)} /></span>
            : <span className="diff-line__pick" aria-hidden="true" />
        )}
        <span className="diff-line__no">{side === 'old' ? (ln.oldNo ?? '') : (ln.newNo ?? '')}</span>
        <span className="diff-line__sign">{lineSign(ln)}</span>
        <span className="diff-line__text">{renderText(ln, hi)}</span>
      </div>
    );
  };

  return (
    <div className={'diff diff--' + effectiveMode}>
      {parsed.meta.length > 0 && (
        <div className="diff-meta">
          {parsed.meta.map((l, i) => <span key={i}>{l}</span>)}
        </div>
      )}

      <div className="diff-bar">
        <div className="diff-seg" role="group" aria-label="差异视图">
          <button
            type="button"
            className={'diff-seg__btn' + (effectiveMode === 'unified' ? ' is-active' : '')}
            aria-pressed={effectiveMode === 'unified'}
            onClick={() => setMode('unified')}
            title="统一视图"
          ><AlignJustify size={12} />统一</button>
          <button
            type="button"
            className={'diff-seg__btn' + (effectiveMode === 'split' ? ' is-active' : '')}
            aria-pressed={effectiveMode === 'split'}
            onClick={() => setMode('split')}
            disabled={narrow}
            title={narrow ? '窄屏下使用统一视图' : '并排视图'}
          ><Columns2 size={12} />并排</button>
        </div>
        {onStageLines && (
          <button
            type="button"
            className={'diff-tool' + (selectMode ? ' is-active' : '')}
            aria-pressed={selectMode}
            onClick={toggleSelectMode}
            disabled={linesBusy}
            title="选择行进行暂存或取消暂存"
          ><ListChecks size={12} />选择行</button>
        )}
        {isLarge && <span className="diff-bar__info">{shownHunkCount}/{parsed.hunks.length} 块</span>}
      </div>

      {shownHunks.map((h, hi) => {
        const busy = hunkBusy === hi;
        const stageLabel = staged ? (props.unstageLabel || '取消暂存此块') : (props.stageLabel || '暂存此块');
        const prev = hi > 0 ? parsed.hunks[hi - 1] : null;
        let gap: number | null = null;
        let gapOldLo = 0;
        let gapOldHi = 0;
        if (prev) {
          const oldGap = h.oldStart - (prev.oldStart + prev.oldLines);
          const newGap = h.newStart - (prev.newStart + prev.newLines);
          const g = Math.max(oldGap, newGap);
          if (g > COLLAPSE_GAP) {
            gap = g;
            gapOldLo = prev.oldStart + prev.oldLines;
            gapOldHi = h.oldStart - 1;
          }
        }
        const gapOpen = openGaps.has(hi);
        const changes = h.lines.filter((l) => l.kind === 'add' || l.kind === 'del');
        const pickedInHunk = selectMode ? changes.reduce((n, l) => n + (selected.has(lineKey(hi, l.rawIndex)) ? 1 : 0), 0) : 0;
        const allSel = changes.length > 0 && pickedInHunk === changes.length;
        const someSel = pickedInHunk > 0 && !allSel;

        const cap = hunkLines[hi] ?? HUNK_LINE_INITIAL;
        const shownLineCount = Math.min(h.lines.length, cap);
        const capHidden = h.lines.length - shownLineCount;
        const visibleLines = h.lines.slice(0, shownLineCount);
        const splitRows = effectiveMode === 'split' ? buildSplitRows(visibleLines) : null;

        return (
          <div key={hi} className="hunk-wrap">
            {gap !== null && (
              <div className="diff-gap">
                <button
                  type="button"
                  className="diff-gap__btn"
                  aria-expanded={gapOpen}
                  onClick={() => setOpenGaps((prevOpen) => {
                    const next = new Set(prevOpen);
                    if (next.has(hi)) next.delete(hi);
                    else next.add(hi);
                    return next;
                  })}
                  title="相邻改动之间未改动的行未包含在 diff 中"
                >
                  {gapOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  {gapOpen ? '折叠 ' + gap + ' 行未改动内容' : '展开 ' + gap + ' 行未改动内容'}
                </button>
                {gapOpen && (
                  <div className="diff-gap__ph">
                    ⋯ 省略 {gap} 行未改动内容{gapOldHi >= gapOldLo ? '（旧行 ' + gapOldLo + '–' + gapOldHi + '）' : ''}
                  </div>
                )}
              </div>
            )}
            <div className="hunk">
              <div className="hunk__head">
                {selectMode && onStageLines && (
                  <TriCheckbox
                    checked={allSel}
                    indeterminate={someSel}
                    disabled={linesLocked || changes.length === 0}
                    onChange={() => toggleHunk(hi, h)}
                    label={'全选本块 ' + changes.length + ' 行改动'}
                  />
                )}
                <span className="hunk__title">{h.header}</span>
                {selectMode && onStageLines && changes.length > 0 && (
                  <span className="hunk__selcount">{pickedInHunk}/{changes.length}</span>
                )}
                {onStageHunk && (
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={hunkDisabled || (hunkBusy !== null && hunkBusy !== undefined)}
                    onClick={() => onStageHunk(hi)}
                    title={staged ? '仅取消暂存这一块（git apply --cached -R）' : '仅暂存这一块（git apply --cached）'}
                  >
                    {busy ? <Spinner size={12} /> : staged ? <Minus size={12} /> : <Plus size={12} />}
                    {stageLabel}
                  </button>
                )}
              </div>
              <div className="hunk__lines">
                {splitRows ? (
                  <div className="diff-split">
                    {splitRows.map((row, ri) => (
                      row.full ? (
                        <div key={ri} className="diff-split-row diff-split-row--full">
                          <div className="diff-split-cell diff-line--nonewline">
                            <span className="diff-line__text">{row.full.text}</span>
                          </div>
                        </div>
                      ) : (
                        <div key={ri} className="diff-split-row">
                          {renderSplitCell(row.left, hi, 'old')}
                          {renderSplitCell(row.right, hi, 'new')}
                        </div>
                      )
                    ))}
                  </div>
                ) : (
                  visibleLines.map((ln, li) => renderUnifiedLine(ln, hi, li))
                )}
                {capHidden > 0 && (
                  <div className="hunk__more">
                    <span>… 这一块还有 {capHidden} 行未显示</span>
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => setHunkLines((prevMap) => ({ ...prevMap, [hi]: shownLineCount + HUNK_LINE_STEP }))}
                    >再显示 {Math.min(HUNK_LINE_STEP, capHidden)} 行</button>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}

      {hiddenHunkCount > 0 && (
        <div className="diff-more">
          <span>还有 {hiddenHunkCount} 个改动块未显示</span>
          <button type="button" className="btn btn--sm" onClick={() => setHunkLimit((n) => n + HUNK_PAGE)}>显示更多改动</button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setHunkLimit(parsed.hunks.length)}>全部显示</button>
        </div>
      )}

      {onStageLines && selectMode && typeof document !== 'undefined' && createPortal(
        <div className="diff-selbar" role="region" aria-label="行级暂存">
          <span className="diff-selbar__count">已选 {selected.size} 行</span>
          {selError && <span className="diff-selbar__err" title={selError}>{selError}</span>}
          <span className="spacer" />
          {selected.size > 0 && (
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              disabled={linesBusy}
              onClick={() => { setSelected(new Set()); setSelError(null); }}
            >清空</button>
          )}
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={selected.size === 0 || linesLocked}
            onClick={() => void stageSelected()}
          >
            {linesBusy ? <Spinner size={12} /> : staged ? <Minus size={12} /> : <Plus size={12} />}
            {staged ? '取消暂存所选' : '暂存所选'}
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

export default DiffView;
