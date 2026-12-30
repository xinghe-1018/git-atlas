import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { HttpError, firstLine } from '../errors.ts';
import type { JournalEntry } from '../../shared/types.ts';
import { bumpRepoVersion } from './repo-version.ts';

const MAX_JOURNAL = 500;
const journal: JournalEntry[] = [];
let journalSeq = 0;

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
  command: string;
  durationMs: number;
}

export interface GitRunOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
  input?: string;
  /** true 时不写入 journal（轮询类只读调用可用） */
  silent?: boolean;
}

export function quoteArg(arg: string): string {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

export function formatCommand(args: string[]): string {
  return 'git ' + args.map(quoteArg).join(' ');
}

const READ_ONLY_COMMANDS = new Set([
  'status', 'log', 'show', 'diff', 'diff-tree', 'diff-index', 'rev-parse', 'rev-list',
  'for-each-ref', 'ls-files', 'ls-tree', 'ls-remote', 'blame', 'describe', 'cat-file',
  'shortlog', 'name-rev', 'merge-base', 'show-ref', 'symbolic-ref', 'check-ignore',
  'count-objects', 'reflog', 'whatchanged', 'version', 'help', 'var', 'grep', 'config',
  'rev-parse', 'cherry', 'range-diff', 'patch-id', 'verify-commit', 'verify-tag',
]);

export function isMutating(args: string[]): boolean {
  // skip global options like -c key=val, --no-pager, -C dir
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '-c' || a === '-C' || a === '--git-dir' || a === '--work-tree') { i += 2; continue; }
    if (a.startsWith('-')) { i += 1; continue; }
    break;
  }
  const cmd = args[i];
  if (!cmd) return false;
  if (cmd === 'branch') {
    const flags = args.slice(i + 1);
    const listing = flags.length === 0 || flags.some((f) => ['--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose'].includes(f));
    const creating = flags.some((f) => ['-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy', '--set-upstream-to', '-u', '--unset-upstream'].includes(f));
    return !listing || creating;
  }
  if (cmd === 'tag') {
    const flags = args.slice(i + 1);
    const listing = flags.length === 0 || flags.some((f) => ['-l', '--list', '-n', '-v', '--verify'].includes(f));
    return !listing;
  }
  if (cmd === 'remote') {
    const sub = args[i + 1];
    return !(sub === undefined || sub === '-v' || sub === '--verbose' || sub === 'show' || sub === 'get-url');
  }
  if (cmd === 'stash') {
    const sub = args[i + 1];
    return !(sub === undefined || sub === 'list' || sub === 'show');
  }
  if (cmd === 'worktree') {
    return args[i + 1] === 'add' || args[i + 1] === 'remove' || args[i + 1] === 'prune' || args[i + 1] === 'lock' || args[i + 1] === 'unlock' || args[i + 1] === 'move';
  }
  if (cmd === 'submodule') {
    const sub = args[i + 1];
    return !(sub === undefined || sub === 'status' || sub === 'summary' || sub === 'foreach');
  }
  if (cmd === 'notes') {
    return !(args[i + 1] === undefined || args[i + 1] === 'list' || args[i + 1] === 'show');
  }
  if (cmd === 'bisect') {
    const sub = args[i + 1];
    return !(sub === undefined || sub === 'log');
  }
  if (cmd === 'reflog') {
    return args[i + 1] === 'expire' || args[i + 1] === 'delete';
  }
  if (cmd === 'config') {
    return args.slice(i + 1).some((f) => ['--set', '--unset', '--add', '--remove-section', '--rename-section', '--replace-all'].includes(f) || (!f.startsWith('-') && !f.includes('.')));
  }
  return !READ_ONLY_COMMANDS.has(cmd);
}

export async function runGit(repo: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const fullArgs = ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    LANG: 'C',
    ...(opts.env || {}),
  };
  // avoid inherited editor / pager overrides from the user's shell
  delete env.EDITOR;
  delete env.VISUAL;
  // 从 Git Bash / MSYS 等 shell 启动时，TMPDIR/TMP/TEMP 常是 POSIX 路径 `/tmp`；
  // 原生 Windows git 不认这个路径，提交时会报 `could not create temporary file`。
  // 只在这种值不是本机有效目录时回退到系统临时目录。
  if (process.platform === 'win32') {
    for (const key of ['TMPDIR', 'TMP', 'TEMP'] as const) {
      const value = env[key];
      if (value && (value.startsWith('/') || !existsSync(value))) env[key] = tmpdir();
    }
  }

  return new Promise<GitResult>((resolve) => {
    const child = spawn('git', fullArgs, { cwd: repo, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { stdout += d; });
    child.stderr.on('data', (d: string) => { stderr += d; });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const command = formatCommand(args);
      const mutating = isMutating(args);
      if (mutating) bumpRepoVersion(repo);
      const entry: JournalEntry = {
        id: ++journalSeq, time: new Date().toISOString(), repo, command,
        mutating, exitCode: 127, durationMs, stdout: '', stderr: String(err.message || err),
      };
      if (!opts.silent) pushJournal(entry);
      resolve({ stdout: '', stderr: String(err.message || err), code: 127, command, durationMs });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      let finalErr = stderr;
      if (timedOut) finalErr += (finalErr ? '\n' : '') + `操作超时（${Math.round(timeoutMs / 1000)}s）`;
      const command = formatCommand(args);
      const exitCode = timedOut ? 124 : (code ?? 1);
      const mutating = isMutating(args);
      if (mutating) bumpRepoVersion(repo);
      if (!opts.silent) {
        const clipped = stdout.length > 20000 || finalErr.length > 20000;
        pushJournal({
          id: ++journalSeq, time: new Date().toISOString(), repo, command,
          mutating, exitCode, durationMs,
          stdout: stdout.length > 20000 ? stdout.slice(0, 20000) + '\n…(截断)' : stdout,
          stderr: finalErr.length > 20000 ? finalErr.slice(0, 20000) + '\n…(截断)' : finalErr,
          ...(clipped ? { outputTruncated: true } : {}),
        });
      }
      resolve({ stdout, stderr: finalErr, code: exitCode, command, durationMs });
    });

    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

function pushJournal(entry: JournalEntry): void {
  journal.push(entry);
  if (journal.length > MAX_JOURNAL) journal.splice(0, journal.length - MAX_JOURNAL);
}

export function getJournal(repo?: string, limit = 200): JournalEntry[] {
  const list = repo ? journal.filter((e) => samePath(e.repo, repo)) : journal;
  return list.slice(-limit).reverse();
}

export function getJournalEntry(id: number): JournalEntry | undefined {
  return journal.find((e) => e.id === id);
}

export function clearJournal(): void {
  journal.length = 0;
}

function samePath(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
}

/** 执行 git，非 0 退出码抛出 HttpError(422)。 */
export async function git(repo: string, args: string[], opts: GitRunOptions = {}): Promise<string> {
  const r = await runGit(repo, args, opts);
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr || r.stdout || `git 退出码 ${r.code}`), {
      code: 'GIT_FAILED',
      detail: (r.stderr || r.stdout || '').trim(),
      command: r.command,
    });
  }
  return r.stdout;
}

/** 变体：返回完整 result，由调用方决定；用于可能冲突的操作。 */
export async function gitResult(repo: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return runGit(repo, args, opts);
}
