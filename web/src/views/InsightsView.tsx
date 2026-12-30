import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle, ArrowLeft, CircleDot, ExternalLink, Eye, FileCode2, GitBranch, GitCommitHorizontal, GitFork,
  GitPullRequest, Globe, HardDrive, Loader2, Lock, RefreshCw, Scale, Star, Tag, Users,
} from 'lucide-react';
import type { GithubInsights, InsightsIssueStats, InsightsLanguage, InsightsRelease, InsightsWeek, NpmInsights, RepoInsights } from '@shared/types';
import { api } from '../api';
import { buildQueryKey } from '../lib/query';
import { useQuery } from '../lib/useQuery';
import { fmtDate, relTime, shortSha } from '../lib/format';
import { plainError, type PlainError } from './simple/shared';

const LANG_COLORS = [
  'var(--lane-1)', 'var(--lane-2)', 'var(--lane-3)', 'var(--lane-4)',
  'var(--lane-5)', 'var(--lane-6)', 'var(--lane-7)', 'var(--lane-8)',
  'var(--cyan)', 'var(--purple)',
];

const NF = new Intl.NumberFormat('zh-CN');
function num(n: number): string { return NF.format(Math.round(n)); }

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function shortDay(iso: string): string {
  return fmtDate(iso, false).slice(5).replace('-', '/');
}

function ChartIcon({ children }: { children: ReactNode }) {
  return <span className="ins-kpi__icon" aria-hidden="true">{children}</span>;
}

function Card({ title, meta, children, className }: {
  title: string; meta?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <section className={`ins-card${className ? ' ' + className : ''}`}>
      <header className="ins-card__head">
        <h3 className="ins-card__title">{title}</h3>
        {meta != null && <div className="ins-card__meta">{meta}</div>}
      </header>
      <div className="ins-card__body">{children}</div>
    </section>
  );
}

/* ---------- charts ---------- */

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

interface Pt { x: number; y: number }

/** Monotone cubic interpolation: smooth trend line without overshooting the data. */
function smoothLine(pts: Pt[]): string {
  const n = pts.length;
  if (n === 0) return '';
  if (n === 1) return `M ${pts[0].x} ${pts[0].y}`;
  if (n === 2) return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = pts[i + 1].x - pts[i].x;
    slope[i] = dx[i] === 0 ? 0 : (pts[i + 1].y - pts[i].y) / dx[i];
  }
  const m: number[] = new Array(n).fill(0);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    m[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / slope[i];
    const b = m[i + 1] / slope[i];
    const s = a * a + b * b;
    if (s > 9) {
      const t = 3 / Math.sqrt(s);
      m[i] = t * a * slope[i];
      m[i + 1] = t * b * slope[i];
    }
  }
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < n - 1; i += 1) {
    const c1x = pts[i].x + dx[i] / 3;
    const c1y = pts[i].y + (m[i] * dx[i]) / 3;
    const c2x = pts[i + 1].x - dx[i] / 3;
    const c2y = pts[i + 1].y - (m[i + 1] * dx[i]) / 3;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${pts[i + 1].x.toFixed(1)} ${pts[i + 1].y.toFixed(1)}`;
  }
  return d;
}

function axisSpec(maxVal: number, integer: boolean): { max: number; ticks: number[] } {
  if (!(maxVal > 0)) return { max: 1, ticks: [0, 1] };
  let step: number;
  if (integer && maxVal <= 4) {
    step = 1;
  } else {
    const raw = maxVal / 3;
    const exp = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / exp;
    step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
    if (integer) step = Math.max(1, Math.round(step));
  }
  const top = Math.ceil(maxVal / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { max: top, ticks };
}

function axisLabel(v: number): string {
  if (v >= 10000) return `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k`;
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
}

function ActivityChart({ weeks, mode }: { weeks: InsightsWeek[]; mode: 'commits' | 'code' }) {
  const [wrapRef, rawWidth] = useWidth<HTMLDivElement>(640);
  const W = Math.max(260, rawWidth);
  const H = 160;
  const L = 32;
  const R = 8;
  const T = 10;
  const B = 22;
  const PW = W - L - R;
  const PH = H - T - B;
  const n = weeks.length;
  const xAt = (i: number) => (n <= 1 ? L + PW / 2 : L + (i / (n - 1)) * PW);
  const isCode = mode === 'code';
  const a = isCode ? weeks.map((w) => w.additions) : weeks.map((w) => w.commits);
  const b = isCode ? weeks.map((w) => w.deletions) : [];
  const ax = axisSpec(Math.max(1, ...a, ...b), !isCode);
  const yAt = (v: number) => T + PH - (v / ax.max) * PH;
  const base = T + PH;
  const ptsA: Pt[] = a.map((v, i) => ({ x: xAt(i), y: yAt(v) }));
  const ptsB: Pt[] = b.map((v, i) => ({ x: xAt(i), y: yAt(v) }));
  const lineA = smoothLine(ptsA);
  const lineB = ptsB.length > 0 ? smoothLine(ptsB) : '';
  const areaA = lineA ? `${lineA} L ${ptsA[n - 1].x.toFixed(1)} ${base} L ${ptsA[0].x.toFixed(1)} ${base} Z` : '';
  const areaB = lineB && ptsB.length > 0 ? `${lineB} L ${ptsB[n - 1].x.toFixed(1)} ${base} L ${ptsB[0].x.toFixed(1)} ${base} Z` : '';
  const labelCount = PW < 320 ? 4 : PW < 460 ? 5 : 6;
  const labelIdx = Array.from({ length: labelCount }, (_, k) => Math.round((k * (n - 1)) / (labelCount - 1)));
  const colW = n > 1 ? PW / (n - 1) : PW;
  return (
    <div className="ins-chart-wrap" ref={wrapRef}>
      <svg
        className="ins-linechart"
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={isCode ? '近 52 周每周代码新增与删除折线图' : '近 52 周每周提交次数折线图'}
      >
        <defs>
          <linearGradient id="insAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="insAreaAdd" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--diff-add-text)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--diff-add-text)" stopOpacity="0.01" />
          </linearGradient>
          <linearGradient id="insAreaDel" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--diff-del-text)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--diff-del-text)" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {ax.ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={yAt(t)} y2={yAt(t)} className={t === 0 ? 'ins-axis ins-axis--base' : 'ins-axis'} />
            <text x={L - 6} y={yAt(t) + 3} textAnchor="end" className="ins-ylabel">{axisLabel(t)}</text>
          </g>
        ))}
        {labelIdx.map((i, k) => (
          <text
            key={i}
            x={xAt(i)}
            y={H - 5}
            textAnchor={k === 0 ? 'start' : k === labelIdx.length - 1 ? 'end' : 'middle'}
            className="ins-axislabel"
          >
            {shortDay(weeks[i].weekStart)}
          </text>
        ))}
        {isCode ? (
          <g>
            <path d={areaA} fill="url(#insAreaAdd)" />
            {areaB && <path d={areaB} fill="url(#insAreaDel)" />}
            <path d={lineA} fill="none" stroke="var(--diff-add-text)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
            {lineB && <path d={lineB} fill="none" stroke="var(--diff-del-text)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />}
          </g>
        ) : (
          <g>
            {areaA && <path d={areaA} fill="url(#insAreaGrad)" />}
            {lineA && <path d={lineA} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
          </g>
        )}
        {weeks.map((w, i) => (
          <g key={w.weekStart} className="ins-week">
            <rect
              x={Math.max(L, xAt(i) - Math.max(3, colW / 2))}
              y={T}
              width={Math.max(6, colW)}
              height={PH}
              fill="transparent"
            />
            <line x1={xAt(i)} x2={xAt(i)} y1={T} y2={base} className="ins-guide" />
            {!isCode && w.commits > 0 && <circle cx={xAt(i)} cy={yAt(w.commits)} r={2.2} className="ins-point ins-point--accent" />}
            {isCode && w.additions > 0 && <circle cx={xAt(i)} cy={yAt(w.additions)} r={2} className="ins-point ins-point--add" />}
            {isCode && w.deletions > 0 && <circle cx={xAt(i)} cy={yAt(w.deletions)} r={2} className="ins-point ins-point--del" />}
            <title>{`${fmtDate(w.weekStart, false)} 当周\n${num(w.commits)} 次提交 · +${num(w.additions)} −${num(w.deletions)}`}</title>
          </g>
        ))}
      </svg>
    </div>
  );
}

function ActivityCard({ weeks, showCode, mode, onMode }: {
  weeks: InsightsWeek[]; showCode: boolean; mode: 'commits' | 'code'; onMode: (m: 'commits' | 'code') => void;
}) {
  const totals = weeks.reduce(
    (acc, w) => ({ commits: acc.commits + w.commits, additions: acc.additions + w.additions, deletions: acc.deletions + w.deletions }),
    { commits: 0, additions: 0, deletions: 0 },
  );
  const active = showCode ? mode : 'commits';
  return (
    <Card
      title="近 52 周活跃度"
      className="ins-card--activity"
      meta={(
        <div className="ins-activity__meta">
          {active === 'commits' ? (
            <span className="ins-total"><i className="ins-swatch ins-swatch--commit" /> {num(totals.commits)} 次提交</span>
          ) : (
            <span className="ins-total">
              <i className="ins-swatch ins-swatch--add" /> +{num(totals.additions)}
              <i className="ins-swatch ins-swatch--del ins-swatch--gap" /> −{num(totals.deletions)}
            </span>
          )}
          {showCode && (
            <div className="ins-seg" role="group" aria-label="图表指标">
              <button type="button" className={active === 'commits' ? 'is-on' : undefined} aria-pressed={active === 'commits'} onClick={() => onMode('commits')}>提交</button>
              <button type="button" className={active === 'code' ? 'is-on' : undefined} aria-pressed={active === 'code'} onClick={() => onMode('code')}>增删</button>
            </div>
          )}
        </div>
      )}
    >
      {weeks.length === 0 ? (
        <p className="ins-empty">还没有提交记录。</p>
      ) : (
        <ActivityChart weeks={weeks} mode={active} />
      )}
    </Card>
  );
}

function LangCard({ langs, source }: { langs: InsightsLanguage[]; source: string }) {
  const pctText = (p: number) => (p <= 0 ? '0%' : p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`);
  const top = langs.slice(0, 5);
  const rest = langs.slice(5);
  const restBytes = rest.reduce((sum, l) => sum + l.bytes, 0);
  const restPct = rest.reduce((sum, l) => sum + l.percent, 0);
  const shown: InsightsLanguage[] = rest.length > 0
    ? [...top, { name: `其他 ${rest.length} 种`, bytes: restBytes, percent: restPct }]
    : top;
  const totalBytes = shown.reduce((sum, l) => sum + l.bytes, 0);
  const R = 40;
  const C = 2 * Math.PI * R;
  const gap = shown.length > 1 ? 1.8 : 0;
  let acc = 0;
  const segments = shown.map((l, i) => {
    const frac = totalBytes > 0 ? l.bytes / totalBytes : Math.max(0, l.percent) / 100;
    const full = frac * C;
    const seg = {
      key: l.name,
      color: LANG_COLORS[i % LANG_COLORS.length],
      len: Math.max(0, full - gap),
      offset: acc,
      title: `${l.name} · ${pctText(l.percent)} · ${fmtBytes(l.bytes)}`,
    };
    acc += full;
    return seg;
  });
  const first = shown[0];
  return (
    <Card title="语言构成" className="ins-card--lang" meta={source}>
      {langs.length === 0 ? (
        <p className="ins-empty">暂无语言统计。</p>
      ) : (
        <div className="ins-lang">
          <div className="ins-donut">
            <svg width="116" height="116" viewBox="0 0 116 116" role="img" aria-label={`语言构成：${shown.map((l) => `${l.name} ${pctText(l.percent)}`).join('，')}`}>
              <circle cx="58" cy="58" r={R} fill="none" stroke="var(--surface-2)" strokeWidth="13" />
              {segments.map((s) => (
                <circle
                  key={s.key}
                  cx="58"
                  cy="58"
                  r={R}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="13"
                  strokeDasharray={`${s.len.toFixed(2)} ${(C - s.len).toFixed(2)}`}
                  strokeDashoffset={(-s.offset).toFixed(2)}
                  transform="rotate(-90 58 58)"
                >
                  <title>{s.title}</title>
                </circle>
              ))}
            </svg>
            {first && (
              <div className="ins-donut__center" aria-hidden="true">
                <b>{Math.round(first.percent)}%</b>
                <span title={first.name}>{first.name}</span>
              </div>
            )}
          </div>
          <ul className="ins-langlist">
            {shown.map((l, i) => (
              <li key={l.name} className="ins-langrow" title={`${l.name} · ${pctText(l.percent)} · ${fmtBytes(l.bytes)}`}>
                <span className="ins-dot" style={{ background: LANG_COLORS[i % LANG_COLORS.length] }} />
                <span className="ins-langrow__name">{l.name}</span>
                <span className="ins-langrow__pct">{pctText(l.percent)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

function IssueRing({ open, closed, label, color }: { open: number; closed: number; label: string; color: string }) {
  const total = open + closed;
  const R = 26;
  const C = 2 * Math.PI * R;
  const frac = total > 0 ? open / total : 0;
  const arc = frac > 0 ? Math.max(2, frac * C) : 0;
  const aria = `${label}：开放 ${num(open)}，已关闭 ${num(closed)}`;
  return (
    <div className="ins-ring">
      <div className="ins-ring__wrap">
        <svg width="76" height="76" viewBox="0 0 76 76" role="img" aria-label={aria}>
          <title>{aria}</title>
          <circle cx="38" cy="38" r={R} fill="none" stroke="var(--surface-2)" strokeWidth="7" />
          {arc > 0 && (
            <circle
              cx="38"
              cy="38"
              r={R}
              fill="none"
              stroke={color}
              strokeWidth="7"
              strokeLinecap="round"
              strokeDasharray={`${arc.toFixed(2)} ${C.toFixed(2)}`}
              transform="rotate(-90 38 38)"
            />
          )}
        </svg>
        <div className="ins-ring__center" aria-hidden="true">
          <b>{num(open)}</b>
          <span>开放</span>
        </div>
      </div>
      <div className="ins-ring__label">{label}</div>
      <div className="ins-ring__sub">共 {num(total)} · 已关闭 {num(closed)}</div>
    </div>
  );
}

function IssuesCard({ issues }: { issues: InsightsIssueStats }) {
  return (
    <Card title="Issue 与 PR" className="ins-card--issues" meta="GitHub">
      <div className="ins-rings">
        <IssueRing open={issues.openIssues} closed={issues.closedIssues} label="Issue" color="var(--accent)" />
        <IssueRing open={issues.openPrs} closed={issues.closedPrs} label="PR" color="var(--diff-add-text)" />
      </div>
    </Card>
  );
}

interface ContribRow { name: string; avatar?: string | null; url?: string | null; commits: number }

function ContributorsCard({ rows, total, source }: { rows: ContribRow[]; total: number; source: string }) {
  const max = Math.max(1, ...rows.map((r) => r.commits));
  return (
    <Card title="贡献者" className="ins-card--contrib" meta={rows.length > 0 && total > 0 ? `${num(total)} 位` : source}>
      {rows.length === 0 ? (
        <p className="ins-empty">暂无贡献者记录。</p>
      ) : (
        <ul className="ins-people">
          {rows.slice(0, 5).map((r) => {
            const inner = (
              <>
                <span className="ins-avatar" aria-hidden="true">
                  {(r.name || '?').slice(0, 1).toUpperCase()}
                  {r.avatar && (
                    <img
                      src={r.avatar}
                      alt=""
                      loading="lazy"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  )}
                </span>
                <span className="ins-person__name">{r.name || '未署名'}</span>
                <span className="ins-person__bar" aria-hidden="true">
                  <span style={{ width: `${Math.max(4, (r.commits / max) * 100)}%` }} />
                </span>
                <span className="ins-person__num">{num(r.commits)}</span>
              </>
            );
            return (
              <li key={r.name + (r.url ?? '')} className="ins-person">
                {r.url ? (
                  <a className="ins-person__link" href={r.url} target="_blank" rel="noreferrer">{inner}</a>
                ) : (
                  <span className="ins-person__link">{inner}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function ReleasesCard({ releases }: { releases: InsightsRelease[] }) {
  return (
    <Card title="发布版本" className="ins-card--releases" meta={releases.length > 0 ? `${releases.length} 个` : undefined}>
      {releases.length === 0 ? (
        <p className="ins-empty">还没有发布版本。</p>
      ) : (
        <ul className="ins-releases">
          {releases.slice(0, 4).map((r) => (
            <li key={r.tagName} className="ins-release">
              <span className="ins-release__tag"><Tag size={11} /> {r.tagName}</span>
              {r.prerelease && <span className="ins-badge ins-badge--warn">预发布</span>}
              <span className="ins-release__name">{r.name !== r.tagName ? r.name : ''}</span>
              <span className="ins-release__date">{r.publishedAt ? fmtDate(r.publishedAt, false) : '—'}</span>
              {r.htmlUrl && (
                <a className="ins-iconlink" href={r.htmlUrl} target="_blank" rel="noreferrer" aria-label={`在 GitHub 打开 ${r.tagName}`} title="在 GitHub 打开">
                  <ExternalLink size={12} />
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

interface BranchRow { name: string; subject: string; updatedAt: string | null; isCurrent: boolean }

function BranchesTagsCard({ branches, tags, localExists }: { branches: BranchRow[]; tags: string[]; localExists: boolean }) {
  const meta = localExists ? `${branches.length} 分支 · ${tags.length} 标签` : undefined;
  const shownBranches = branches.slice(0, 4);
  const shownTags = tags.slice(0, 12);
  return (
    <Card title="分支与标签" className="ins-card--brtags" meta={meta}>
      {branches.length === 0 && tags.length === 0 ? (
        <p className="ins-empty">还没有分支或标签。</p>
      ) : (
        <>
          {shownBranches.length > 0 && (
            <ul className="ins-branches">
              {shownBranches.map((b) => (
                <li key={b.name} className="ins-branch" title={b.subject || undefined}>
                  <GitBranch size={11} />
                  <span className="ins-branch__name">{b.name}</span>
                  {b.isCurrent && <span className="ins-badge ins-badge--accent">当前</span>}
                  <span className="ins-branch__date">{b.updatedAt ? relTime(b.updatedAt) : ''}</span>
                </li>
              ))}
              {branches.length > shownBranches.length && (
                <li className="ins-branch ins-branch--more">另有 {branches.length - shownBranches.length} 个分支</li>
              )}
            </ul>
          )}
          {tags.length > 0 && (
            <div className="ins-tagblock">
              {shownTags.map((t) => <span key={t} className="ins-tag"><Tag size={10} /> {t}</span>)}
              {tags.length > shownTags.length && <span className="ins-tag ins-tag--more">+{tags.length - shownTags.length}</span>}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function NpmCard({ npm, error }: { npm: NpmInsights; error: string | null }) {
  const daily = npm.daily;
  const hasData = daily.length > 0 && npm.lastWeek != null && npm.lastMonth != null;
  const max = Math.max(1, ...daily.map((d) => d.downloads));
  const recentFrom = Math.max(0, daily.length - 7);
  return (
    <Card
      title="npm 下载量"
      className="ins-card--npm"
      meta={(
        <a className="ins-npm__pkg" href={npm.url} target="_blank" rel="noreferrer" title="在 npm 打开">
          {npm.packageName}
          <ExternalLink size={10} />
        </a>
      )}
    >
      {!hasData ? (
        <p className="ins-empty">{error || 'npm 尚未生成下载统计。'}</p>
      ) : (
        <div className="ins-npm">
          <div className="ins-npm__hero">
            <span className="ins-npm__big">{num(npm.lastWeek ?? 0)}</span>
            <span className="ins-npm__unit">近 7 天</span>
            {npm.version && <span className="ins-badge ins-npm__ver">v{npm.version}</span>}
          </div>
          <div className="ins-npm__sub">
            <span>近 30 天 <b>{num(npm.lastMonth ?? 0)}</b></span>
            <span>昨日 <b>{num(npm.lastDay ?? 0)}</b></span>
          </div>
          <div className="ins-npm__chart">
            <div
              className="ins-npm__bars"
              role="img"
              aria-label={`最近 ${daily.length} 天每日 npm 下载量，单日最高 ${num(max)} 次`}
            >
              {daily.map((d, i) => {
                const h = d.downloads > 0 ? Math.max(8, Math.round((d.downloads / max) * 100)) : 3;
                return (
                  <span
                    key={d.day}
                    className={`ins-npm__bar${i >= recentFrom ? ' is-recent' : ''}${d.downloads === 0 ? ' is-zero' : ''}`}
                    style={{ height: `${h}%` }}
                    title={`${d.day} · ${num(d.downloads)} 次下载`}
                  />
                );
              })}
            </div>
            <div className="ins-npm__axis" aria-hidden="true">
              <span>{shortDay(daily[0].day)}</span>
              <span>近 7 天</span>
              <span>{shortDay(daily[daily.length - 1].day)}</span>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

function RecentCard({ recent, fullName }: { recent: { sha: string; subject: string; author: string; date: string | null }[]; fullName: string | null }) {
  return (
    <Card title="最近提交" className="ins-card--recent" meta={recent.length > 6 ? `显示 ${6} / 共 ${recent.length} 条` : recent.length > 0 ? `共 ${recent.length} 条` : undefined}>
      {recent.length === 0 ? (
        <p className="ins-empty">还没有提交。</p>
      ) : (
        <ul className="ins-commits">
          {recent.slice(0, 6).map((c) => {
            const inner = (
              <>
                <span className="ins-commit__sha">{shortSha(c.sha)}</span>
                <span className="ins-commit__subject">{c.subject}</span>
                <span className="ins-commit__author">{c.author}</span>
                <span className="ins-commit__date">{relTime(c.date)}</span>
              </>
            );
            return (
              <li key={c.sha} className="ins-commit">
                {fullName ? (
                  <a className="ins-commit__link" href={`https://github.com/${fullName}/commit/${c.sha}`} target="_blank" rel="noreferrer" title={`${c.subject} · ${c.author}`}>{inner}</a>
                ) : (
                  <span className="ins-commit__link" title={`${c.subject} · ${c.author}`}>{inner}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/* ---------- view ---------- */

export function InsightsView({ repo, revision, onBack }: { repo: string; revision?: number; onBack?: () => void }) {
  const [refreshing, setRefreshing] = useState(false);
  const [chartMode, setChartMode] = useState<'commits' | 'code'>('commits');
  // Cached + background-revalidated; `fresh` bypasses the backend GitHub cache on explicit refresh.
  const freshRef = useRef(false);
  const query = useQuery<RepoInsights>(
    buildQueryKey({ repo, kind: 'insights' }),
    (signal) => api.githubInsights(repo, freshRef.current, signal),
    { staleTime: 60_000, refreshToken: revision },
  );
  const data = query.data ?? null;
  const loading = query.loading;
  const error: PlainError | null = query.error ? plainError(query.error, '没能读取项目数据，请稍后再试。') : null;

  const load = async (fresh: boolean) => {
    if (!fresh) { await query.reload(); return; }
    setRefreshing(true);
    freshRef.current = true;
    try {
      await query.reload();
    } finally {
      freshRef.current = false;
      setRefreshing(false);
    }
  };

  const github: GithubInsights | null = data?.github ?? null;
  const meta = github?.meta ?? null;
  const local = data?.local ?? null;
  const fullName = data?.githubFullName ?? null;
  const ghUrl = meta?.htmlUrl ?? (fullName ? `https://github.com/${fullName}` : null);
  const ghContribs: ContribRow[] = (github?.contributors ?? []).map((c) => ({
    name: c.login, avatar: c.avatarUrl, url: c.htmlUrl, commits: c.contributions,
  }));
  const localContribs: ContribRow[] = (local?.contributorsList ?? []).map((c) => ({
    name: c.name || c.email || '未署名', commits: c.commits,
  }));
  const contribRows = ghContribs.length > 0 ? ghContribs : localContribs;
  const contribTotal = github ? (ghContribs.length > 0 ? ghContribs.length : local?.contributors ?? 0) : local?.contributors ?? 0;
  const langs = (github?.languages?.length ?? 0) > 0 ? github!.languages : local?.languages ?? [];
  const langSource = (github?.languages?.length ?? 0) > 0 ? 'GitHub' : '本机';
  const recent = local?.recentCommits ?? [];
  const branches = local?.branchesList ?? [];
  const tags = local?.tagsList ?? [];
  const weeks = github?.weeks?.length ? github.weeks : local?.weeks ?? [];
  const showCode = Boolean(github ? github.hasCodeFrequency : local && weeks.some((w) => w.additions > 0 || w.deletions > 0));

  const primary: { key: string; icon: ReactNode; value: string; label: string; title?: string }[] = [];
  if (meta) {
    primary.push(
      { key: 'stars', icon: <Star size={11} />, value: num(meta.stars), label: 'Stars' },
      { key: 'forks', icon: <GitFork size={11} />, value: num(meta.forks), label: 'Forks' },
      { key: 'watch', icon: <Eye size={11} />, value: num(meta.watchers), label: 'Watchers' },
      { key: 'issues', icon: <CircleDot size={11} />, value: num(github?.issues ? github.issues.openIssues : meta.openIssues), label: '开放 Issue' },
      { key: 'prs', icon: <GitPullRequest size={11} />, value: github?.issues ? num(github.issues.openPrs) : '—', label: '开放 PR' },
      { key: 'commits', icon: <GitCommitHorizontal size={11} />, value: num(local?.commits ?? 0), label: '本机提交' },
    );
  } else {
    primary.push(
      { key: 'commits', icon: <GitCommitHorizontal size={11} />, value: num(local?.commits ?? 0), label: '提交' },
      { key: 'contributors', icon: <Users size={11} />, value: num(local?.contributors ?? 0), label: '贡献者' },
      { key: 'branches', icon: <GitBranch size={11} />, value: num(local?.branches ?? 0), label: '分支' },
      { key: 'tags', icon: <Tag size={11} />, value: num(local?.tags ?? 0), label: '标签' },
      { key: 'files', icon: <FileCode2 size={11} />, value: num(local?.files ?? 0), label: '文件' },
      { key: 'size', icon: <HardDrive size={11} />, value: fmtBytes(local?.historyBytes ?? 0), label: '文件总大小', title: '当前提交中所有文件的大小' },
    );
  }

  const secondary: { key: string; icon: ReactNode; value: string; label: string; title?: string }[] = [];
  if (meta) {
    secondary.push(
      { key: 'contributors', icon: <Users size={11} />, value: num(local?.contributors ?? 0), label: '贡献者' },
      { key: 'branches', icon: <GitBranch size={11} />, value: num(local?.branches ?? 0), label: '分支' },
      { key: 'tags', icon: <Tag size={11} />, value: num(local?.tags ?? 0), label: '标签' },
      { key: 'files', icon: <FileCode2 size={11} />, value: num(local?.files ?? 0), label: '文件' },
      { key: 'size', icon: <HardDrive size={11} />, value: fmtBytes(local?.historyBytes ?? 0), label: '大小' },
      { key: 'license', icon: <Scale size={11} />, value: meta.license ?? '—', label: '许可证' },
    );
  } else {
    if (data?.branch) secondary.push({ key: 'branch', icon: <GitBranch size={11} />, value: data.branch, label: '当前分支' });
    if (local?.firstCommitAt) secondary.push({ key: 'first', icon: <GitCommitHorizontal size={11} />, value: fmtDate(local.firstCommitAt, false), label: '首次保存' });
    if (local?.lastCommitAt) secondary.push({ key: 'last', icon: <GitCommitHorizontal size={11} />, value: relTime(local.lastCommitAt), label: '最近保存' });
  }

  return (
    <section className="ins" aria-label="项目数据">
      <header className="ins-head">
        <div className="ins-head__main">
          {onBack && (
            <button type="button" className="sm-icon-btn ins-back" onClick={onBack} aria-label="返回" title="返回">
              <ArrowLeft size={16} />
            </button>
          )}
          <div className="ins-head__text">
            <div className="ins-head__title-row">
              <h2 className="ins-title">{meta?.name ?? data?.name ?? '项目数据'}</h2>
              {meta && (
                <>
                  <span className={`ins-badge${meta.private ? ' ins-badge--private' : ''}`}>
                    {meta.private ? <Lock size={10} /> : <Globe size={10} />}
                    {meta.private ? '私有' : '公开'}
                  </span>
                  {meta.fork && <span className="ins-badge">Fork</span>}
                  {meta.archived && <span className="ins-badge ins-badge--warn">已归档</span>}
                </>
              )}
              {ghUrl && (
                <a className="ins-ghlink" href={ghUrl} target="_blank" rel="noreferrer" title="在 GitHub 打开">
                  {fullName ?? 'GitHub'} <ExternalLink size={11} />
                </a>
              )}
              <div className="ins-head__actions">
                {data && <span className="ins-updated" title={fmtDate(data.fetchedAt)}>更新于 {relTime(data.fetchedAt)}</span>}
                <button
                  type="button"
                  className="sm-btn sm-btn--secondary sm-btn--sm"
                  onClick={() => { void load(true); }}
                  disabled={refreshing || loading}
                  title="重新读取 GitHub 与本机数据"
                >
                  <RefreshCw size={12} className={refreshing ? 'sm-spin' : undefined} /> 刷新
                </button>
              </div>
            </div>
            {meta?.description && <p className="ins-desc" title={meta.description}>{meta.description}</p>}
            {meta && (
              <div className="ins-head__meta">
                {meta.defaultBranch && <span>默认分支 <b className="ins-mono">{meta.defaultBranch}</b></span>}
                {meta.createdAt && <span>创建于 {fmtDate(meta.createdAt, false)}</span>}
                {meta.pushedAt && <span>最近推送 {relTime(meta.pushedAt)}</span>}
                {meta.topics.slice(0, 4).map((t) => <span key={t} className="ins-topic">{t}</span>)}
                {meta.topics.length > 4 && <span className="ins-topic ins-topic--more">+{meta.topics.length - 4}</span>}
              </div>
            )}
          </div>
        </div>
      </header>

      {error && (
        <div className="ins-alert ins-alert--error" role="alert">
          <AlertTriangle size={14} />
          <span>{error.title}</span>
        </div>
      )}

      {loading && !data ? (
        <div className="ins-loading"><Loader2 size={15} className="sm-spin" /> 正在读取项目数据…</div>
      ) : !data ? (
        error ? null : <div className="ins-loading">还没有数据。</div>
      ) : (
        <>
          {!fullName && !github && (
            <div className="ins-note">未检测到 GitHub 远端，以下为本机仓库数据。</div>
          )}
          {fullName && data.githubError && (
            <div className="ins-alert" role="status">
              <AlertTriangle size={14} />
              <span>GitHub 数据没有取到：{data.githubError} 以下为本机仓库数据。</span>
            </div>
          )}
          {data.warnings.length > 0 && (
            <div className="ins-alert ins-alert--warn" role="status">
              <AlertTriangle size={14} />
              <span>{data.warnings.join(' ')}</span>
            </div>
          )}

          <div className="ins-statbar">
            <div className="ins-kpis">
              {primary.map((k) => (
                <div key={k.key} className="ins-kpi" title={k.title}>
                  <span className="ins-kpi__value">{k.value}</span>
                  <span className="ins-kpi__label">{k.icon}{k.label}</span>
                </div>
              ))}
            </div>
            {secondary.length > 0 && (
              <div className="ins-substats">
                {secondary.map((k) => (
                  <span key={k.key} className="ins-substat" title={k.title}>
                    {k.icon}<span>{k.label}</span> <b>{k.value}</b>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className={`ins-grid ${github ? 'ins-grid--github' : 'ins-grid--local'}${data.npm ? ' ins-grid--npm' : ''}`}>
            <ActivityCard weeks={weeks} showCode={showCode} mode={chartMode} onMode={setChartMode} />
            <LangCard langs={langs} source={langSource} />
            <ContributorsCard rows={contribRows} total={contribTotal} source={github ? 'GitHub' : '本机'} />
            {data.npm && <NpmCard npm={data.npm} error={data.npmError} />}
            {github?.issues && <IssuesCard issues={github.issues} />}
            {github && <ReleasesCard releases={github.releases} />}
            <RecentCard recent={recent} fullName={fullName} />
            <BranchesTagsCard branches={branches} tags={tags} localExists={Boolean(local)} />
          </div>
        </>
      )}
    </section>
  );
}
