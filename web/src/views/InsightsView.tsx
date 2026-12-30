import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle, ArrowLeft, CircleDot, ExternalLink, Eye, FileCode2, GitBranch, GitCommitHorizontal, GitFork,
  GitPullRequest, Globe, HardDrive, Loader2, Lock, RefreshCw, Scale, Star, Tag, Users,
} from 'lucide-react';
import type { InsightsLanguage, InsightsWeek, RepoInsights } from '@shared/types';
import { api } from '../api';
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

function fmtRepoSize(kb: number): string {
  if (!Number.isFinite(kb) || kb <= 0) return '0 KB';
  if (kb < 1024) return `${Math.round(kb)} KB`;
  if (kb < 1024 ** 2) return `${(kb / 1024).toFixed(1)} MB`;
  return `${(kb / 1024 ** 2).toFixed(2)} GB`;
}

function shortDay(iso: string): string {
  return fmtDate(iso, false).slice(5).replace('-', '/');
}

function Kpi({ icon, value, label, title }: { icon: ReactNode; value: string; label: string; title?: string }) {
  return (
    <div className="ins-kpi" title={title}>
      <span className="ins-kpi__icon" aria-hidden="true">{icon}</span>
      <span className="ins-kpi__value">{value}</span>
      <span className="ins-kpi__label">{label}</span>
    </div>
  );
}

function Card({ title, meta, children, wide, className }: {
  title: string; meta?: ReactNode; children: ReactNode; wide?: boolean; className?: string;
}) {
  return (
    <section className={`ins-card${wide ? ' ins-card--wide' : ''}${className ? ' ' + className : ''}`}>
      <header className="ins-card__head">
        <h3 className="ins-card__title">{title}</h3>
        {meta != null && <span className="ins-card__meta">{meta}</span>}
      </header>
      <div className="ins-card__body">{children}</div>
    </section>
  );
}

function ActivitySvg({ weeks, showCode }: { weeks: InsightsWeek[]; showCode: boolean }) {
  const W = 720;
  const C_BASE = 92;
  const A_TOP = 104;
  const A_MID = 141;
  const A_BOT = 178;
  const LABEL_Y = showCode ? 194 : 112;
  const H = showCode ? 200 : 120;
  const step = W / Math.max(1, weeks.length);
  const bw = Math.max(2, step - 2);
  const maxC = Math.max(1, ...weeks.map((w) => w.commits));
  const maxA = Math.max(1, ...weeks.map((w) => w.additions));
  const maxD = Math.max(1, ...weeks.map((w) => w.deletions));
  const labelIdx = weeks.map((_, i) => i).filter((i) => i % 13 === 0 || i === weeks.length - 1);
  return (
    <svg
      className="ins-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="近 52 周每周提交次数与代码增删"
    >
      <line x1={0} x2={W} y1={C_BASE} y2={C_BASE} className="ins-axis" />
      {weeks.map((w, i) => {
        const h = w.commits > 0 ? Math.max(3, (w.commits / maxC) * (C_BASE - 8)) : 0;
        return (
          <g key={w.weekStart}>
            {h > 0 && <rect x={i * step + 1} y={C_BASE - h} width={bw} height={h} rx={Math.min(2.5, bw / 2)} className="ins-bar" />}
            <rect x={i * step} y={0} width={step} height={H} fill="transparent" className="ins-hit">
              <title>{`${fmtDate(w.weekStart, false)} 当周 · ${num(w.commits)} 次提交${showCode ? ` · +${num(w.additions)} −${num(w.deletions)}` : ''}`}</title>
            </rect>
          </g>
        );
      })}
      {showCode && (
        <g>
          <line x1={0} x2={W} y1={A_MID} y2={A_MID} className="ins-axis" />
          {weeks.map((w, i) => {
            const ah = w.additions > 0 ? Math.max(1.5, (w.additions / maxA) * (A_MID - A_TOP - 3)) : 0;
            const dh = w.deletions > 0 ? Math.max(1.5, (w.deletions / maxD) * (A_BOT - A_MID - 3)) : 0;
            return (
              <g key={w.weekStart}>
                {ah > 0 && <rect x={i * step + 1} y={A_MID - ah} width={bw} height={ah} rx={Math.min(1.5, bw / 2)} className="ins-bar ins-bar--add" />}
                {dh > 0 && <rect x={i * step + 1} y={A_MID} width={bw} height={dh} rx={Math.min(1.5, bw / 2)} className="ins-bar ins-bar--del" />}
              </g>
            );
          })}
        </g>
      )}
      {labelIdx.map((i) => (
        <text
          key={i}
          x={i * step + bw / 2}
          y={LABEL_Y}
          textAnchor={i === 0 ? 'start' : i === weeks.length - 1 ? 'end' : 'middle'}
          className="ins-axislabel"
        >
          {shortDay(weeks[i].weekStart)}
        </text>
      ))}
    </svg>
  );
}

function LangCard({ langs, source }: { langs: InsightsLanguage[]; source: string }) {
  const top = langs.slice(0, 8);
  const rest = langs.slice(8);
  const restBytes = rest.reduce((sum, l) => sum + l.bytes, 0);
  const restPct = rest.reduce((sum, l) => sum + l.percent, 0);
  const shown: InsightsLanguage[] = rest.length > 0
    ? [...top, { name: `其他 ${rest.length} 种`, bytes: restBytes, percent: Math.round(restPct * 10) / 10 }]
    : top;
  return (
    <Card title="语言构成" meta={source}>
      {langs.length === 0 ? (
        <p className="ins-empty">暂无语言统计。</p>
      ) : (
        <>
          <div className="ins-langbar" aria-hidden="true">
            {shown.map((l, i) => (
              <span
                key={l.name}
                style={{ flex: `${Math.max(l.bytes, 1)} 0 0`, background: LANG_COLORS[i % LANG_COLORS.length] }}
                title={`${l.name} ${l.percent}%`}
              />
            ))}
          </div>
          <ul className="ins-langlist">
            {shown.map((l, i) => (
              <li key={l.name} className="ins-langrow">
                <span className="ins-dot" style={{ background: LANG_COLORS[i % LANG_COLORS.length] }} />
                <span className="ins-langrow__name">{l.name}</span>
                <span className="ins-langrow__pct">{l.percent.toFixed(1)}%</span>
                <span className="ins-langrow__bytes">{fmtBytes(l.bytes)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

interface ContribRow { name: string; avatar?: string | null; url?: string | null; commits: number }

function ContributorsCard({ rows, total, source }: { rows: ContribRow[]; total: number; source: string }) {
  const max = Math.max(1, ...rows.map((r) => r.commits));
  return (
    <Card title="贡献者" meta={rows.length > 0 && total > 0 ? `${num(total)} 位` : source}>
      {rows.length === 0 ? (
        <p className="ins-empty">暂无贡献者记录。</p>
      ) : (
        <ul className="ins-people">
          {rows.slice(0, 7).map((r) => {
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

function SplitBar({ open, closed, openLabel, closedLabel }: { open: number; closed: number; openLabel: string; closedLabel: string }) {
  const total = open + closed;
  const openPct = total > 0 ? (open / total) * 100 : 0;
  return (
    <div className="ins-split">
      <div className="ins-split__labels">
        <span><b>{num(open)}</b> {openLabel}</span>
        <span className="ins-split__closed-label"><b>{num(closed)}</b> {closedLabel}</span>
      </div>
      <div className="ins-split__bar" aria-hidden="true">
        {total > 0 && (
          <>
            <span className="ins-split__open" style={{ width: `${openPct}%` }} />
            <span className="ins-split__closed" style={{ width: `${100 - openPct}%` }} />
          </>
        )}
      </div>
    </div>
  );
}

export function InsightsView({ repo, revision, onBack }: { repo: string; revision?: number; onBack?: () => void }) {
  const [data, setData] = useState<RepoInsights | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);
  const hasDataRef = useRef(false);
  const reqRef = useRef(0);

  const load = useCallback(async (fresh: boolean) => {
    const id = ++reqRef.current;
    if (fresh) setRefreshing(true);
    else if (!hasDataRef.current) setLoading(true);
    setError(null);
    try {
      const res = await api.githubInsights(repo, fresh);
      if (reqRef.current !== id) return;
      hasDataRef.current = true;
      setData(res);
    } catch (err) {
      if (reqRef.current !== id) return;
      setError(plainError(err, '没能读取项目数据，请稍后再试。'));
    } finally {
      if (reqRef.current === id) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [repo]);

  useEffect(() => {
    void load(false);
    return () => { reqRef.current += 1; };
  }, [load, revision]);

  const github = data?.github ?? null;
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
  const showCode = !github || github.hasCodeFrequency;
  const activityTotal = weeks.reduce(
    (acc, w) => ({ commits: acc.commits + w.commits, additions: acc.additions + w.additions, deletions: acc.deletions + w.deletions }),
    { commits: 0, additions: 0, deletions: 0 },
  );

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
            </div>
            {meta?.description && <p className="ins-desc">{meta.description}</p>}
            {meta && (meta.topics.length > 0 || meta.license || meta.defaultBranch) && (
              <div className="ins-head__meta">
                {meta.defaultBranch && <span>默认分支 <b className="ins-mono">{meta.defaultBranch}</b></span>}
                {meta.license && <span>许可 <b>{meta.license}</b></span>}
                {meta.createdAt && <span>创建于 {fmtDate(meta.createdAt, false)}</span>}
                {meta.pushedAt && <span>最近推送 {relTime(meta.pushedAt)}</span>}
              </div>
            )}
            {!meta && local && (
              <div className="ins-head__meta">
                <span>本机仓库</span>
                {local.firstCommitAt && <span>首次保存 {fmtDate(local.firstCommitAt, false)}</span>}
                <span>最近保存 {relTime(local.lastCommitAt)}</span>
              </div>
            )}
            {meta && meta.topics.length > 0 && (
              <div className="ins-topics">
                {meta.topics.map((t) => <span key={t} className="ins-topic">{t}</span>)}
              </div>
            )}
          </div>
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

          <div className="ins-kpis">
            {meta && <Kpi icon={<Star size={13} />} value={num(meta.stars)} label="Stars" />}
            {meta && <Kpi icon={<GitFork size={13} />} value={num(meta.forks)} label="Forks" />}
            {meta && <Kpi icon={<Eye size={13} />} value={num(meta.watchers)} label="Watchers" />}
            {meta && <Kpi icon={<CircleDot size={13} />} value={num(github?.issues ? github.issues.openIssues : meta.openIssues)} label="开放 Issue" />}
            {meta && <Kpi icon={<GitPullRequest size={13} />} value={github?.issues ? num(github.issues.openPrs) : '—'} label="开放 PR" />}
            <Kpi icon={<GitCommitHorizontal size={13} />} value={num(local?.commits ?? 0)} label={meta ? '本机提交' : '提交'} />
            <Kpi icon={<Users size={13} />} value={num(local?.contributors ?? 0)} label="贡献者" />
            <Kpi icon={<GitBranch size={13} />} value={num(local?.branches ?? 0)} label="分支" />
            <Kpi icon={<Tag size={13} />} value={num(local?.tags ?? 0)} label="标签" />
            <Kpi icon={<FileCode2 size={13} />} value={num(local?.files ?? 0)} label="文件" />
            <Kpi icon={<HardDrive size={13} />} value={fmtBytes(local?.historyBytes ?? 0)} label="文件总大小" title="当前提交中所有文件的大小" />
            {meta && <Kpi icon={<Scale size={13} />} value={meta.license ?? '—'} label="许可证" />}
          </div>

          <div className="ins-grid">
            <Card
              title="近 52 周活跃度"
              wide
              meta={(
                <span className="ins-legend">
                  <span><i className="ins-swatch ins-swatch--commit" /> {num(activityTotal.commits)} 次提交</span>
                  {showCode && <span><i className="ins-swatch ins-swatch--add" /> +{num(activityTotal.additions)}</span>}
                  {showCode && <span><i className="ins-swatch ins-swatch--del" /> −{num(activityTotal.deletions)}</span>}
                </span>
              )}
            >
              {weeks.length === 0 ? (
                <p className="ins-empty">还没有提交记录。</p>
              ) : (
                <ActivitySvg weeks={weeks} showCode={showCode} />
              )}
            </Card>

            <LangCard langs={langs} source={langSource} />
            <ContributorsCard rows={contribRows} total={contribTotal} source={github ? 'GitHub' : '本机'} />

            {github && github.issues && (
              <Card title="Issue 与 PR" meta="GitHub">
                <SplitBar open={github.issues.openIssues} closed={github.issues.closedIssues} openLabel="开放 Issue" closedLabel="已关闭 Issue" />
                <SplitBar open={github.issues.openPrs} closed={github.issues.closedPrs} openLabel="开放 PR" closedLabel="已关闭 PR" />
              </Card>
            )}

            {github && (
              <Card title="发布版本" meta={github.releases.length > 0 ? `${github.releases.length} 个` : undefined}>
                {github.releases.length === 0 ? (
                  <p className="ins-empty">还没有发布版本。</p>
                ) : (
                  <ul className="ins-releases">
                    {github.releases.slice(0, 6).map((r) => (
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
            )}

            <Card title="分支" meta={local ? `${local.branches} 个` : undefined}>
              {branches.length === 0 ? (
                <p className="ins-empty">还没有分支。</p>
              ) : (
                <ul className="ins-branches">
                  {branches.slice(0, 8).map((b) => (
                    <li key={b.name} className="ins-branch">
                      <span className="ins-branch__top">
                        <GitBranch size={11} />
                        <span className="ins-branch__name">{b.name}</span>
                        {b.isCurrent && <span className="ins-badge ins-badge--accent">当前</span>}
                        <span className="ins-branch__date">{relTime(b.updatedAt)}</span>
                      </span>
                      {b.subject && <span className="ins-branch__subject">{b.subject}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="标签" meta={local ? `${local.tags} 个` : undefined}>
              {tags.length === 0 ? (
                <p className="ins-empty">还没有标签。</p>
              ) : (
                <div className="ins-tags">
                  {tags.slice(0, 24).map((t) => (
                    <span key={t} className="ins-tag"><Tag size={10} /> {t}</span>
                  ))}
                  {tags.length > 24 && <span className="ins-tag ins-tag--more">+{tags.length - 24}</span>}
                </div>
              )}
            </Card>

            <Card title="最近提交" wide meta={recent.length > 0 ? `最近 ${recent.length} 次` : undefined}>
              {recent.length === 0 ? (
                <p className="ins-empty">还没有提交。</p>
              ) : (
                <ul className="ins-commits">
                  {recent.slice(0, 10).map((c) => {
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
                          <a className="ins-commit__link" href={`https://github.com/${fullName}/commit/${c.sha}`} target="_blank" rel="noreferrer">{inner}</a>
                        ) : (
                          <span className="ins-commit__link">{inner}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>
          </div>
        </>
      )}
    </section>
  );
}
