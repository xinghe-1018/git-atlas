import { useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, CloudOff, Link2, RefreshCw } from 'lucide-react';
import { api, errorText } from '../../api';
import { Spinner } from '../../components/ui';
import { SmError } from './SmError';
import { plainError, type PlainError, type SimpleViewProps } from './shared';
interface Result { tone: 'ok' | 'warn'; title: string; detail?: string }
type Busy = 'add' | 'pull' | 'push' | 'fetch' | null;

export function SimpleSyncView({ repo, info, refresh, openPro }: SimpleViewProps) {
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<PlainError | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [url, setUrl] = useState('');

  const remotes = info.remotes || [];
  const upstreamRemote = info.upstream ? remotes.find((r) => info.upstream!.startsWith(r.name + '/')) : undefined;
  const remoteName = upstreamRemote?.name
    || (remotes.some((r) => r.name === 'origin') ? 'origin' : remotes[0]?.name || '');
  const remote = remotes.find((r) => r.name === remoteName);

  const addRemote = async () => {
    const u = url.trim();
    if (!u || busy) return;
    setBusy('add');
    setError(null);
    setResult(null);
    try {
      await api.addRemote(repo, 'origin', u);
      setShowAdd(false);
      setUrl('');
      setResult({ tone: 'ok', title: '连接好了！现在可以上传到网上了。' });
      refresh();
    } catch (e) {
      setError(plainError(e, '没有连接成功，请检查地址后再试。'));
    } finally {
      setBusy(null);
    }
  };

  const doPull = async () => {
    if (busy) return;
    setBusy('pull');
    setError(null);
    setResult(null);
    try {
      const res = await api.pull(repo, {
        remote: remoteName,
        branch: info.upstream ? undefined : (info.branch || undefined),
        mode: 'merge',
        autostash: true,
      });
      if (res.conflicted) {
        setResult({ tone: 'warn', title: '下载到电脑了，但有文件冲突' });
      } else {
        setResult({ tone: 'ok', title: '已经下载到电脑了' });
      }
      refresh();
    } catch (e) {
      setResult(null);
      setError(plainError(e, '没有下载成功，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const doPush = async () => {
    if (busy) return;
    setBusy('push');
    setError(null);
    setResult(null);
    try {
      const res = await api.push(repo, {
        remote: remoteName,
        branch: info.branch || undefined,
        setUpstream: !info.upstream,
        forceWithLease: false,
        tags: false,
      });
      if (/Everything up-to-date/i.test(res.output || '')) {
        setResult({ tone: 'ok', title: '网上已经是最新的了，不需要上传。' });
      } else {
        setResult({ tone: 'ok', title: '已经上传到网上了' });
      }
      refresh();
    } catch (e) {
      if (/rejected|non-fast-forward|fetch first|behind/i.test(errorText(e))) {
        try { await api.fetchRemote(repo, remoteName, false); } catch { /* ignore */ }
      }
      setResult(null);
      setError(plainError(e, '没有上传成功，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const doFetch = async () => {
    if (busy) return;
    setBusy('fetch');
    setError(null);
    setResult(null);
    try {
      await api.fetchRemote(repo, remoteName, false);
      setResult({ tone: 'ok', title: '已经检查过了' });
      refresh();
    } catch (e) {
      setResult(null);
      setError(plainError(e, '没有检查成功，请检查网络后再试。'));
    } finally {
      setBusy(null);
    }
  };

  // 没有任何网上保存位置：引导连接
  if (remotes.length === 0) {
    return (
      <div className="sm-page">
        <section className="sm-card sm-sync-empty">
          <div className="sm-done__badge sm-done__badge--muted"><CloudOff size={52} strokeWidth={1.8} /></div>
          <h1 className="sm-title sm-title--center">还没有连接到网上</h1>
          {error && <SmError error={error} />}
          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" disabled={!!busy}
            onClick={() => { setError(null); setShowAdd(true); }}>
            <Link2 size={26} /> 连接网上保存位置
          </button>
          <button type="button" className="sm-link sm-link--center" onClick={() => openPro('remotes')}>打开专业模式设置</button>
        </section>

        {(showAdd || result) && (
          <section className="sm-card">
            {result && (
              <div className="sm-result sm-result--ok" role="status">
                <CheckCircle2 size={26} /><span>{result.title}</span>
              </div>
            )}
            {showAdd && (
              <div className="sm-form">
                <label className="sm-label sm-label--lg" htmlFor="sm-remote-url">网上保存位置的地址</label>
                <input id="sm-remote-url" className="sm-input" value={url} onChange={(e) => { setUrl(e.target.value); if (error) setError(null); }}
                  placeholder="请让帮你设置的人填写" disabled={busy === 'add'} autoFocus
                  onKeyDown={(e) => { if (e.key === 'Enter') void addRemote(); }} />
                <div className="sm-sync-actions">
                  <button type="button" className="sm-btn sm-btn--primary sm-btn--xl" disabled={busy === 'add' || !url.trim()} onClick={() => void addRemote()}>
                    {busy === 'add' ? <><Spinner size={24} /> 正在连接…</> : <><Link2 size={24} /> 连接</>}
                  </button>
                  <button type="button" className="sm-btn sm-btn--secondary" disabled={busy === 'add'} onClick={() => { setShowAdd(false); setError(null); }}>先不连接</button>
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    );
  }

  // 分离 HEAD 或没有分支：不能简单地推送/拉取
  if (!info.branch || info.detached) {
    return (
      <div className="sm-page">
        <section className="sm-card sm-sync-empty">
          <div className="sm-done__badge sm-done__badge--muted"><AlertTriangle size={52} strokeWidth={1.8} /></div>
          <h1 className="sm-title sm-title--center">现在不在任何一个版本上</h1>
          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" onClick={() => openPro('remotes')}>打开专业模式</button>
        </section>
      </div>
    );
  }

  const ahead = info.ahead || 0;
  const behind = info.behind || 0;
  const both = ahead > 0 && behind > 0;
  const noSyncYet = !info.upstream && ahead === 0 && behind === 0;
  const upstreamName = info.upstream || (remoteName ? remoteName + '/' + info.branch : '');

  let title: string;
  let tone: 'ok' | 'ahead' | 'behind' | 'both' = 'ok';
  if (both) {
    tone = 'both';
    title = '电脑和网上都有新的保存';
  } else if (behind > 0) {
    tone = 'behind';
    title = '网上有 ' + behind + ' 次新的保存还没下载';
  } else if (ahead > 0) {
    tone = 'ahead';
    title = '电脑有 ' + ahead + ' 次保存还没上传';
  } else if (noSyncYet) {
    tone = 'ahead';
    title = '还没和网上同步过';
  } else {
    tone = 'ok';
    title = '电脑和网上是一样的';
  }

  const needsDownload = behind > 0;
  const needsUpload = !needsDownload && (ahead > 0 || !info.upstream);
  const synced = !needsDownload && !needsUpload;

  let primaryLabel: ReactNode;
  let primaryAction: () => void;
  let primaryDisabled = !!busy;
  if (needsDownload) {
    primaryAction = () => void doPull();
    primaryLabel = busy === 'pull' ? <><Spinner size={24} /> 正在下载…</> : <><ArrowDownToLine size={26} /> 下载最新内容</>;
  } else if (needsUpload) {
    primaryAction = () => void doPush();
    primaryLabel = busy === 'push' ? <><Spinner size={24} /> 正在上传…</> : <><ArrowUpFromLine size={26} /> 上传到网上</>;
  } else {
    primaryAction = () => void doFetch();
    primaryLabel = busy === 'fetch' ? <><Spinner size={24} /> 正在检查…</> : <><RefreshCw size={26} /> 检查网上有没有新内容</>;
  }

  return (
    <div className="sm-page">
      <section className={'sm-card sm-sync-card sm-sync-card--' + tone}>
        <div className={'sm-sync-card__icon sm-sync-card__icon--' + tone}>
          {tone === 'ok' ? <CheckCircle2 size={52} strokeWidth={1.8} /> : tone === 'ahead' ? <ArrowUpFromLine size={48} strokeWidth={1.8} /> : tone === 'behind' ? <ArrowDownToLine size={48} strokeWidth={1.8} /> : <AlertTriangle size={48} strokeWidth={1.8} />}
        </div>
        <h1 className="sm-title sm-title--center">{title}</h1>
        {both && (
          <p className="sm-sync-counts">
            <span>电脑多 {ahead} 次</span>
            <span>网上多 {behind} 次</span>
          </p>
        )}

        {result && (
          <div className={'sm-result sm-result--' + result.tone} role="status">
            {result.tone === 'ok' ? <CheckCircle2 size={26} /> : <AlertTriangle size={26} />}
            <div>
              <div>{result.title}</div>
              {result.detail && <div className="sm-result__detail">{result.detail}</div>}
            </div>
          </div>
        )}
        {error && <SmError error={error} />}

        <div className="sm-sync-actions">
          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" disabled={primaryDisabled} onClick={primaryAction}>
            {primaryLabel}
          </button>
          {needsUpload && (
            <button type="button" className="sm-btn sm-btn--secondary sm-btn--block" disabled={!!busy} onClick={() => void doPull()}>
              {busy === 'pull' ? <><Spinner size={22} /> 正在下载…</> : <><ArrowDownToLine size={22} /> 下载最新内容</>}
            </button>
          )}
        </div>
      </section>

      <details className="sm-tech">
        <summary>技术细节</summary>
        <dl>
          <dt>项目分支</dt><dd>{info.branch}</dd>
          <dt>对应的网上版本</dt><dd>{upstreamName || '还没有设置'}</dd>
          <dt>网上位置</dt><dd>{remoteName}{remote?.pushUrl ? ' · ' + remote.pushUrl : ''}</dd>
          <dt>电脑领先 / 落后</dt><dd>{ahead} / {behind}</dd>
        </dl>
      </details>
    </div>
  );
}
