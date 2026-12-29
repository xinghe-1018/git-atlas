export function relTime(iso?: string | null): string {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 0) return fmtDate(iso);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分钟前';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + ' 小时前';
  const day = Math.floor(hr / 24);
  if (day < 30) return day + ' 天前';
  const mon = Math.floor(day / 30);
  if (mon < 12) return mon + ' 个月前';
  return Math.floor(day / 365) + ' 年前';
}

function pad(n: number): string { return n < 10 ? '0' + n : String(n); }

export function fmtDate(iso?: string | null, withTime = true): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const base = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  return withTime ? base + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) : base;
}

export function fmtClock(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

export function shortSha(sha?: string | null): string {
  return sha ? sha.slice(0, 7) : '—';
}

export function fileBase(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

export function fileDir(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(0, i) : '';
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(2) + 's';
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export function joinPath(dir: string, name: string): string {
  const d = dir.replace(/[\\/]+$/, '');
  if (!d) return name;
  const sep = d.includes('\\') && !d.includes('/') ? '\\' : '/';
  return d + sep + name;
}

export function parentPath(p: string): string | null {
  const norm = p.replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(norm)) return null;
  if (norm === '' || norm === '/') return null;
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  if (i < 0) return null;
  if (i === 0) return '/';
  if (i === 2 && norm[1] === ':') return norm.slice(0, 2) + '\\';
  return norm.slice(0, i);
}

export function basename(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

export function statusLabel(code: string): string {
  switch (code) {
    case 'A': return '新增';
    case 'M': return '修改';
    case 'D': return '删除';
    case 'R': return '重命名';
    case 'C': return '复制';
    case 'U': return '冲突';
    case '?': return '未跟踪';
    case 'T': return '类型变更';
    default: return code;
  }
}

export function diffLineStats(unified: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of unified.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

export function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* ignore */ }
  document.body.removeChild(ta);
  return Promise.resolve();
}
