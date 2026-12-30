import { useEffect, useMemo, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { Spinner } from './ui';

export interface HunkLine {
  kind: 'add' | 'del' | 'ctx' | 'nonewline';
  oldNo: number | null;
  newNo: number | null;
  text: string;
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

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseUnified(unified: string): ParsedDiff {
  const meta: string[] = [];
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  const rawLines = unified.split('\n');
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();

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
      cur.lines.push({ kind: 'nonewline', oldNo: null, newNo: null, text: line });
    } else if (ch === '+') {
      cur.lines.push({ kind: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) });
    } else if (ch === '-') {
      cur.lines.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) });
    } else if (ch === ' ') {
      cur.lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    } else if (line === '') {
      cur.lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: '' });
    } else {
      // Unknown line (e.g. diffstat noise) — treat as context text.
      cur.lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line });
    }
  }
  return { meta, hunks };
}

export function DiffView(props: {
  unified: string;
  binary?: boolean;
  staged?: boolean;
  onStageHunk?: (hunkIndex: number) => void;
  hunkBusy?: number | null;
  hunkDisabled?: boolean;
  sign?: boolean;
  stageLabel?: string;
  unstageLabel?: string;
}) {
  const { unified, binary, staged = false, onStageHunk, hunkBusy = null, hunkDisabled = false } = props;
  const parsed = useMemo(() => parseUnified(unified || ''), [unified]);
  // 大 diff 窗口化：一次只渲染有限行，避免 10k 行 diff 产生数万个 DOM 节点和长任务。
  // 暂存按钮仍按 hunk 提供，不受折叠影响。
  const [visibleLines, setVisibleLines] = useState(INITIAL_DIFF_LINES);
  useEffect(() => { setVisibleLines(INITIAL_DIFF_LINES); }, [unified]);

  if (binary) {
    return <div className="diff-empty">二进制文件，无法以文本方式显示差异。</div>;
  }
  if (!unified || !unified.trim()) {
    return <div className="diff-empty">没有可显示的文本差异。</div>;
  }

  const totalLines = parsed.hunks.reduce((n, h) => n + h.lines.length, 0);
  const hiddenLines = Math.max(totalLines - visibleLines, 0);
  let remaining = visibleLines;

  return (
    <div className="diff">
      {parsed.meta.length > 0 && (
        <div className="diff-meta">
          {parsed.meta.map((l, i) => <span key={i}>{l}</span>)}
        </div>
      )}
      {parsed.hunks.map((h, hi) => {
        const busy = hunkBusy === hi;
        const stageLabel = staged ? (props.unstageLabel || '取消暂存此块') : (props.stageLabel || '暂存此块');
        const shown = Math.min(h.lines.length, Math.max(remaining, 0));
        remaining -= shown;
        return (
          <div className="hunk" key={hi}>
            <div className="hunk__head">
              <span className="hunk__title">{h.header}</span>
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
              {h.lines.slice(0, shown).map((ln, li) => (
                <div key={li} className={'diff-line diff-line--' + (ln.kind === 'ctx' ? 'ctx' : ln.kind === 'add' ? 'add' : ln.kind === 'del' ? 'del' : 'nonewline')}>
                  <span className="diff-line__no">{ln.oldNo ?? ''}</span>
                  <span className="diff-line__no">{ln.newNo ?? ''}</span>
                  <span className="diff-line__sign">{ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ln.kind === 'ctx' ? ' ' : ''}</span>
                  <span className="diff-line__text">{ln.text}</span>
                </div>
              ))}
              {shown < h.lines.length && (
                <div className="hunk__more">… 这一块还有 {h.lines.length - shown} 行未显示</div>
              )}
            </div>
          </div>
        );
      })}
      {hiddenLines > 0 && (
        <div className="diff-more">
          <span>还有 {hiddenLines} 行未显示</span>
          <button type="button" className="btn btn--sm" onClick={() => setVisibleLines((n) => n + DIFF_LINE_STEP)}>再显示 {Math.min(DIFF_LINE_STEP, hiddenLines)} 行</button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setVisibleLines(totalLines)}>全部显示</button>
        </div>
      )}
    </div>
  );
}

const INITIAL_DIFF_LINES = 240;
const DIFF_LINE_STEP = 480;
