import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Download, ExternalLink, Github, Loader2, Lock, LogOut, RefreshCw, Search, X,
} from 'lucide-react';
import type { GithubRepo, GithubStatus, RepoInfo, WorktreeStatus } from '@shared/types';
import { api, ApiError } from '../../api';
import { Modal } from '../../components/Modal';
import { relTime } from '../../lib/format';
import { SmError } from '../simple/SmError';
import { plainError, type PlainError } from '../simple/shared';
import '../../catalog.css';

const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo&description=GitAtlas';

function ghError(err: unknown, fallback: string): PlainError {
  if (err instanceof ApiError && err.message && ((err.code && err.code.startsWith('GITHUB_')) || err.code === 'BAD_REQUEST')) {
    return { title: err.message, detail: err.detail && err.detail !== err.message ? err.detail : undefined };
  }
  return plainError(err, fallback);
}

/** GitHub 登录（访问令牌）与仓库导入：登录后列出账号可见仓库，点一行直接克隆并打开。 */
export function GithubImportModal({ onClose, onOpened }: {
  onClose: () => void;
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null, opts?: { insights?: boolean }) => void;
}) {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<PlainError | null>(null);
  const [token, setToken] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<PlainError | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [importError, setImportError] = useState<PlainError | null>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);
  const busy = loginBusy || importing != null;

  const loadRepos = useCallback(async (q: string, nextPage: number, append: boolean, keepError = false) => {
    const seq = ++seqRef.current;
    setListLoading(true);
    if (!keepError) setListError(null);
    try {
      const res = await api.githubRepos(q, nextPage);
      if (seq !== seqRef.current) return;
      setRepos((prev) => (append ? [...prev, ...res.repos] : res.repos));
      setPage(res.page);
      setHasMore(res.hasMore);
    } catch (err) {
      if (seq !== seqRef.current) return;
      if (err instanceof ApiError && err.code === 'GITHUB_LOGIN_REQUIRED') {
        setStatus({ authenticated: false, user: null });
        setRepos([]);
      } else {
        setListError(ghError(err, '读取 GitHub 仓库没有成功，请再试一次。'));
      }
    } finally {
      if (seq === seqRef.current) setListLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.githubStatus();
        if (cancelled) return;
        setStatus(res);
        if (res.authenticated) {
          setAuthLoading(false);
          void loadRepos('', 1, false);
          return;
        }
      } catch (err) {
        if (!cancelled) setAuthError(ghError(err, '读取 GitHub 登录状态没有成功，请再试一次。'));
      } finally {
        if (!cancelled) setAuthLoading(false);
      }
    })();
    return () => { cancelled = true; seqRef.current++; };
  }, [loadRepos]);

  async function login() {
    if (loginBusy) return;
    const value = token.trim();
    if (!value) {
      setAuthError({ title: '请先粘贴 GitHub 令牌。' });
      tokenRef.current?.focus();
      return;
    }
    setLoginBusy(true);
    setAuthError(null);
    try {
      const res = await api.githubLogin(value);
      setStatus(res);
      setToken('');
      setQuery('');
      setRepos([]);
      setImportError(null);
      await loadRepos('', 1, false);
      window.setTimeout(() => searchRef.current?.focus(), 0);
    } catch (err) {
      setAuthError(ghError(err, '登录 GitHub 没有成功，请检查令牌后再试。'));
    } finally {
      setLoginBusy(false);
    }
  }

  async function logout() {
    if (busy) return;
    setLoginBusy(true);
    setAuthError(null);
    try {
      await api.githubLogout();
      seqRef.current++;
      setStatus({ authenticated: false, user: null });
      setRepos([]);
      setQuery('');
      setListError(null);
      setImportError(null);
      setHasMore(false);
      window.setTimeout(() => tokenRef.current?.focus(), 0);
    } catch (err) {
      setAuthError(ghError(err, '退出登录没有成功，请再试一次。'));
    } finally {
      setLoginBusy(false);
    }
  }

  function search() {
    if (listLoading || busy) return;
    setImportError(null);
    void loadRepos(query.trim(), 1, false);
  }

  function loadMore() {
    if (listLoading || !hasMore) return;
    void loadRepos(query.trim(), page + 1, true, true);
  }

  async function importRepo(repo: GithubRepo) {
    if (importing || loginBusy) return;
    setImporting(repo.fullName);
    setImportError(null);
    try {
      const res = await api.githubImport({ fullName: repo.fullName });
      onOpened(res.repo, res.status, { insights: true });
    } catch (err) {
      setImportError(ghError(err, '导入这个仓库没有成功，请再试一次。'));
      if (err instanceof ApiError && (err.code === 'GITHUB_AUTH' || err.code === 'GITHUB_LOGIN_REQUIRED')) {
        setStatus({ authenticated: false, user: null });
      }
    } finally {
      setImporting(null);
    }
  }

  const authed = status?.authenticated === true;
  const user = status?.authenticated ? status.user : null;

  return (
    <Modal
      title="从 GitHub 导入"
      icon={<Github size={16} />}
      onClose={() => { if (!busy) onClose(); }}
      closeOnOverlay={!busy}
      size="wide"
      footer={!authed ? (
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="btn btn--primary" onClick={() => void login()} disabled={busy || authLoading}>
            {loginBusy ? <Loader2 size={13} className="sm-spin" /> : <Github size={14} />}
            {loginBusy ? '正在登录…' : '登录 GitHub'}
          </button>
        </>
      ) : (
        <button type="button" className="btn" onClick={onClose} disabled={busy}>关闭</button>
      )}
    >
      <div className="gh">
        {authLoading && (
          <div className="gh-loading" role="status">
            <Loader2 size={14} className="sm-spin" /> 正在读取 GitHub 登录状态…
          </div>
        )}

        {!authLoading && !authed && (
          <div className="gh-login">
            <label className="gh-field">
              <span className="gh-label">GitHub 个人访问令牌</span>
              <input
                ref={tokenRef}
                id="gh-token"
                className="sm-input"
                type="password"
                value={token}
                onChange={(e) => { setToken(e.target.value); setAuthError(null); }}
                placeholder="ghp_… 或 github_pat_…"
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
                autoFocus
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void login(); } }}
              />
            </label>
            <div className="gh-login__row">
              <a className="gh-link" href={TOKEN_URL} target="_blank" rel="noreferrer">
                去 GitHub 创建令牌 <ExternalLink size={11} aria-hidden="true" />
              </a>
            </div>
            {authError && <SmError error={authError} onDismiss={() => setAuthError(null)} />}
          </div>
        )}

        {!authLoading && authed && user && (
          <>
            <div className="gh-user">
              {user.avatarUrl
                ? <img className="gh-user__avatar" src={user.avatarUrl} alt="" width={22} height={22} referrerPolicy="no-referrer" />
                : <Github size={18} aria-hidden="true" />}
              <span className="gh-user__name">@{user.login}</span>
              <button type="button" className="sm-textbtn gh-user__out" onClick={() => void logout()} disabled={busy}>
                <LogOut size={12} aria-hidden="true" /> 退出登录
              </button>
            </div>

            <form className="gh-search" role="search" onSubmit={(e) => { e.preventDefault(); search(); }}>
              <div className="cat-search gh-search__box">
                <Search className="cat-search__icon" size={14} aria-hidden="true" />
                <input
                  ref={searchRef}
                  id="gh-search"
                  className="sm-input cat-search__input"
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索仓库名"
                  aria-label="搜索 GitHub 仓库"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={importing != null}
                />
                {query && (
                  <button
                    type="button"
                    className="cat-search__clear"
                    aria-label="清空搜索"
                    title="清空搜索"
                    onClick={() => { setQuery(''); window.setTimeout(() => searchRef.current?.focus(), 0); }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
              <button type="submit" className="sm-btn sm-btn--secondary gh-search__btn" disabled={listLoading || importing != null}>
                {listLoading ? <Loader2 size={13} className="sm-spin" /> : <Search size={13} />} 搜索
              </button>
              <button
                type="button"
                className="sm-icon-btn gh-refresh"
                aria-label="刷新仓库列表"
                title="刷新"
                disabled={listLoading || importing != null}
                onClick={() => { setImportError(null); void loadRepos(query.trim(), 1, false); }}
              >
                <RefreshCw size={14} className={listLoading ? 'sm-spin' : undefined} />
              </button>
            </form>

            {importError && <SmError error={importError} onDismiss={() => setImportError(null)} />}
            {listError && (
              <div className="gh-inline-error">
                <SmError error={listError} onDismiss={() => setListError(null)} />
                <button type="button" className="sm-textbtn" onClick={() => void loadRepos(query.trim(), 1, false)}>重试</button>
              </div>
            )}

            <div className="gh-list" role="list" aria-label="GitHub 仓库" aria-busy={listLoading && repos.length === 0}>
              {listLoading && repos.length === 0 && (
                <div className="gh-loading" role="status"><Loader2 size={14} className="sm-spin" /> 正在读取仓库…</div>
              )}
              {!listLoading && repos.length === 0 && !listError && (
                <div className="gh-empty">{query.trim() ? '没有找到匹配的仓库。' : '这个账号下还没有仓库。'}</div>
              )}
              {repos.map((repo) => {
                const isImporting = importing === repo.fullName;
                const disabled = importing != null || loginBusy;
                return (
                  <div key={repo.id} className="gh-row" role="listitem">
                    <button
                      type="button"
                      className="gh-row__main"
                      disabled={disabled}
                      onClick={() => void importRepo(repo)}
                      aria-label={`导入 ${repo.fullName}`}
                      title={`导入 ${repo.fullName}`}
                    >
                      <Github className="gh-row__icon" size={15} aria-hidden="true" />
                      <span className="gh-row__body">
                        <span className="gh-row__line">
                          <span className="gh-row__name">{repo.name}</span>
                          {repo.private && <span className="gh-badge"><Lock size={9} aria-hidden="true" /> 私有</span>}
                          {repo.archived && <span className="gh-badge gh-badge--muted">归档</span>}
                        </span>
                        <span className="gh-row__meta">
                          <span className="gh-row__owner">{repo.owner}</span>
                          {repo.language && <><span aria-hidden="true">·</span><span>{repo.language}</span></>}
                          {repo.stars > 0 && <><span aria-hidden="true">·</span><span>★ {repo.stars}</span></>}
                          {repo.updatedAt && <><span aria-hidden="true">·</span><span>{relTime(repo.updatedAt)}</span></>}
                        </span>
                      </span>
                      <span className="gh-row__action">
                        {isImporting
                          ? <><Loader2 size={13} className="sm-spin" aria-hidden="true" /> 正在导入…</>
                          : <><Download size={13} aria-hidden="true" /> 导入</>}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>

            {repos.length > 0 && (
              <div className="gh-foot">
                <span className="gh-foot__count">已显示 {repos.length} 个</span>
                {hasMore && (
                  <button type="button" className="sm-btn sm-btn--secondary sm-btn--sm" disabled={listLoading || importing != null} onClick={loadMore}>
                    {listLoading ? <Loader2 size={12} className="sm-spin" /> : null} 加载更多
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
