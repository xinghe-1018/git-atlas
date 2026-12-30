import { git } from './exec.ts';
import type { FileStatus } from '../../shared/types.ts';

export interface ParsedStatus {
  files: FileStatus[];
  branch: { oid?: string; head?: string; upstream?: string; ahead?: number; behind?: number };
}

function makeFile(p: string, x: string, y: string): FileStatus {
  return {
    path: p,
    indexCode: x === ' ' ? '.' : x,
    worktreeCode: y === ' ' ? '.' : y,
    staged: x !== '.' && x !== ' ',
    unstaged: y !== '.' && y !== ' ',
    untracked: false,
    conflicted: false,
  };
}

export function parsePorcelainV2(out: string): ParsedStatus {
  const tokens = out.split('\0');
  const files: FileStatus[] = [];
  const branch: ParsedStatus['branch'] = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (t.startsWith('# ')) {
      if (t.startsWith('# branch.oid ')) branch.oid = t.slice('# branch.oid '.length);
      else if (t.startsWith('# branch.head ')) branch.head = t.slice('# branch.head '.length);
      else if (t.startsWith('# branch.upstream ')) branch.upstream = t.slice('# branch.upstream '.length);
      else if (t.startsWith('# branch.ab ')) {
        const m = /\+(\d+) -(\d+)/.exec(t);
        if (m) { branch.ahead = Number(m[1]); branch.behind = Number(m[2]); }
      }
      continue;
    }
    if (t.startsWith('1 ')) {
      const parts = t.split(' ');
      const xy = parts[1] || '..';
      const p = parts.slice(8).join(' ');
      files.push(makeFile(p, xy[0], xy[1]));
      continue;
    }
    if (t.startsWith('2 ')) {
      const parts = t.split(' ');
      const xy = parts[1] || '..';
      const p = parts.slice(9).join(' ');
      const orig = tokens[i + 1] || '';
      i += 1;
      const f = makeFile(p, xy[0], xy[1]);
      f.origPath = orig;
      files.push(f);
      continue;
    }
    if (t.startsWith('u ')) {
      const parts = t.split(' ');
      const xy = parts[1] || 'UU';
      const p = parts.slice(10).join(' ');
      const f = makeFile(p, xy[0], xy[1]);
      f.conflicted = true;
      f.staged = false;
      f.unstaged = false;
      files.push(f);
      continue;
    }
    if (t.startsWith('? ')) {
      const p = t.slice(2);
      files.push({ path: p, indexCode: '?', worktreeCode: '?', staged: false, unstaged: false, untracked: true, conflicted: false });
      continue;
    }
    if (t.startsWith('! ')) {
      continue;
    }
  }
  // sort: conflicted, then by path
  files.sort((a, b) => Number(b.conflicted) - Number(a.conflicted) || a.path.localeCompare(b.path, 'zh-CN'));
  return { files, branch };
}

export async function rawStatus(repo: string, opts: { silent?: boolean } = {}): Promise<ParsedStatus> {
  const out = await git(repo, ['status', '--porcelain=v2', '-b', '-z', '--untracked-files=all'], opts.silent ? { silent: true } : {});
  return parsePorcelainV2(out);
}
