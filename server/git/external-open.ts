import { spawn, spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { badRequest, HttpError } from '../errors.ts';
import { resolveSafeRepoPath } from './workspace-fs.ts';

export type OpenExternalTarget = 'explorer' | 'editor';

export interface OpenExternalResult {
  ok: true;
  opened: string;
}

function isDryRun(): boolean {
  const v = process.env.GIT_ATLAS_EXTERNAL_DRY_RUN;
  return v === '1' || v === 'true';
}

function findCommand(cmd: string, preferExts: RegExp[] = []): string | null {
  try {
    const r = process.platform === 'win32'
      ? spawnSync('where', [cmd], { windowsHide: true, encoding: 'utf8', timeout: 3000 })
      : spawnSync('which', [cmd], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
    if (r.status !== 0) return null;
    const lines = String(r.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const re of preferExts) {
      const hit = lines.find((l) => re.test(l));
      if (hit) return hit;
    }
    return lines[0] || null;
  } catch {
    return null;
  }
}

interface SpawnOutcome {
  ok: boolean;
  error?: string;
}

/** 脱离启动：detached + unref + stdio ignore；不等待退出，ENOENT 等错误转成返回值，不崩服务。 */
function spawnDetached(
  cmd: string,
  args: string[],
  opts: { windowsVerbatimArguments?: boolean } = {},
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        windowsVerbatimArguments: opts.windowsVerbatimArguments === true,
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (outcome: SpawnOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => done({ ok: true }), 2000);
    timer.unref?.();
    child.once('error', (err) => done({ ok: false, error: err.message }));
    child.once('spawn', () => {
      try { child.unref(); } catch { /* ignore */ }
      done({ ok: true });
    });
  });
}

async function openWithExplorer(abs: string, isFile: boolean): Promise<OpenExternalResult> {
  if (process.platform === 'win32') {
    const args = isFile ? ['/select,', abs] : [abs];
    const outcome = await spawnDetached('explorer.exe', args);
    if (!outcome.ok) {
      throw new HttpError(500, '无法打开资源管理器：' + (outcome.error || '启动进程失败'), { code: 'OPEN_FAILED' });
    }
    return { ok: true, opened: 'explorer:' + abs };
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const outcome = await spawnDetached(opener, [abs]);
  if (!outcome.ok) {
    throw new HttpError(500, '无法打开资源管理器：' + (outcome.error || '启动进程失败'), { code: 'OPEN_FAILED' });
  }
  return { ok: true, opened: opener + ':' + abs };
}

async function openWithEditor(abs: string, isDir: boolean): Promise<OpenExternalResult> {
  if (process.platform === 'win32') {
    const codePath = findCommand('code', [/\.exe$/i, /\.cmd$/i, /\.bat$/i]);
    if (codePath) {
      let outcome: SpawnOutcome;
      if (/\.(cmd|bat)$/i.test(codePath)) {
        const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
        const line = '""' + codePath + '" "' + abs + '""';
        outcome = await spawnDetached(comspec, ['/d', '/s', '/c', line], { windowsVerbatimArguments: true });
      } else {
        outcome = await spawnDetached(codePath, [abs]);
      }
      if (outcome.ok) return { ok: true, opened: 'code:' + abs };
    }
    if (isDir) {
      const outcome = await spawnDetached('explorer.exe', [abs]);
      if (outcome.ok) return { ok: true, opened: 'explorer:' + abs };
      throw new HttpError(500, '无法打开目录：' + (outcome.error || '启动进程失败'), { code: 'OPEN_FAILED' });
    }
    const outcome = await spawnDetached('notepad.exe', [abs]);
    if (outcome.ok) return { ok: true, opened: 'notepad:' + abs };
    throw new HttpError(500, '无法打开编辑器：' + (outcome.error || '启动进程失败'), { code: 'OPEN_FAILED' });
  }
  const codePath = findCommand('code');
  if (codePath) {
    const outcome = await spawnDetached(codePath, [abs]);
    if (outcome.ok) return { ok: true, opened: 'code:' + abs };
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const outcome = await spawnDetached(opener, [abs]);
  if (outcome.ok) return { ok: true, opened: opener + ':' + abs };
  throw new HttpError(500, '无法打开编辑器：' + (outcome.error || '启动进程失败'), { code: 'OPEN_FAILED' });
}

export async function openRepoExternal(
  top: string,
  input: { path?: unknown; target?: unknown },
): Promise<OpenExternalResult> {
  const target = input.target;
  if (target !== 'explorer' && target !== 'editor') {
    throw badRequest('target 必须是 explorer 或 editor', undefined, { code: 'BAD_TARGET' });
  }
  let abs = path.resolve(top);
  let isFile = false;
  let isDir = true;
  const hasPath = input.path !== undefined && input.path !== null && input.path !== '';
  if (hasPath) {
    if (typeof input.path !== 'string') throw badRequest('path 必须是字符串');
    const safe = await resolveSafeRepoPath(top, input.path);
    abs = safe.abs;
    let st;
    try {
      st = await fsp.stat(abs);
    } catch {
      throw badRequest('路径不存在', undefined, { code: 'PATH_NOT_FOUND' });
    }
    isFile = st.isFile();
    isDir = st.isDirectory();
    if (!isFile && !isDir) throw badRequest('仅支持打开普通文件或目录');
  } else {
    try {
      const st = await fsp.stat(abs);
      if (!st.isDirectory()) throw new Error('not dir');
    } catch {
      throw badRequest('仓库目录不存在', undefined, { code: 'PATH_NOT_FOUND' });
    }
  }
  if (isDryRun()) return { ok: true, opened: 'dry-run:' + target };
  return target === 'explorer' ? openWithExplorer(abs, isFile && hasPath) : openWithEditor(abs, isDir);
}
