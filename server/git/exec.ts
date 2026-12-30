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

// 单条 git 命令的输出上限（默认 16MB）与并发上限（默认 8），防止失控进程吃光内存。
const MAX_OUTPUT_BYTES = Math.max(64 * 1024, Number(process.env.GIT_ATLAS_MAX_GIT_OUTPUT_BYTES) || 16 * 1024 * 1024);
const MAX_CONCURRENCY = Math.max(1, Number(process.env.GIT_ATLAS_MAX_GIT_CONCURRENCY) || 8);
let activeGit = 0;
const gitWaiters: Array<() => void> = [];

function acquireGitSlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = () => {
      activeGit += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeGit = Math.max(0, activeGit - 1);
        const next = gitWaiters.shift();
        if (next) next();
      });
    };
    if (activeGit < MAX_CONCURRENCY) grant();
    else gitWaiters.push(grant);
  });
}

/** 脱敏：URL userinfo 与常见令牌形态，用于日志与错误输出。 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/(https?:\/\/)([^\s/@]+)@/gi, '$1***@')
    .replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic ***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***');
}

function killTree(child: ReturnType<typeof spawn>, pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { /* ignore */ });
    } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
  command: string;
  durationMs: number;
  outputTruncated?: boolean;
  /** 原始 stdout 字节（opts.rawStdout=true 时提供；用于非 UTF-8 文本如 GBK 的冲突内容）。 */
  stdoutBuffer?: Buffer;
}

export interface GitRunOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
  input?: string;
  /** true 时不写入 journal（轮询类只读调用可用） */
  silent?: boolean;
  /** true 时在结果里附带未解码的 stdoutBuffer（默认仍提供 UTF-8 字符串）。 */
  rawStdout?: boolean;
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
  };
  // 清掉从用户 shell / 宿主继承的配置注入与令牌（钩子子进程会继承 env，不能让它拿到凭据）。
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete env[key];
  }
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PAT', 'GH_ENTERPRISE_TOKEN', 'GIT_ASKPASS', 'SSH_ASKPASS', 'EDITOR', 'VISUAL']) {
    delete env[key];
  }
  Object.assign(env, opts.env || {});
  // 只在命令带 pathspec（`--`）时启用手面字面量匹配，防止用户路径被当通配符。
  // 不能全局设置：git stash push -u 内部会复用路径列表，GIT_LITERAL_PATHSPECS=1 时未跟踪文件不会被清走。
  if (args.includes('--') && env.GIT_LITERAL_PATHSPECS === undefined) env.GIT_LITERAL_PATHSPECS = '1';
  // 从 Git Bash / MSYS 等 shell 启动时，TMPDIR/TMP/TEMP 常是 POSIX 路径 `/tmp`；
  // 原生 Windows git 不认这个路径，提交时会报 `could not create temporary file`。
  // 只在这种值不是本机有效目录时回退到系统临时目录。
  if (process.platform === 'win32') {
    for (const key of ['TMPDIR', 'TMP', 'TEMP'] as const) {
      const value = env[key];
      if (value && (value.startsWith('/') || !existsSync(value))) env[key] = tmpdir();
    }
  }

  const release = await acquireGitSlot();
  return new Promise<GitResult>((resolve) => {
    const command = redactSecrets(formatCommand(args));
    const mutating = isMutating(args);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', fullArgs, { cwd: repo, env, windowsHide: true, detached: process.platform !== 'win32' });
    } catch (err) {
      release();
      const message = redactSecrets(String((err as Error)?.message || err));
      const entry: JournalEntry = {
        id: ++journalSeq, time: new Date().toISOString(), repo, command,
        mutating, exitCode: 127, durationMs: Date.now() - started, stdout: '', stderr: message,
      };
      if (!opts.silent) pushJournal(entry);
      resolve({ stdout: '', stderr: message, code: 127, command, durationMs: Date.now() - started });
      return;
    }

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let fallback: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;
    let spawnError: string | undefined;
    let blockedOutput = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallback) clearTimeout(fallback);
      release();
      const durationMs = Date.now() - started;
      const outBuffer = Buffer.concat(outChunks);
      let stdout = outBuffer.toString('utf8');
      let finalErr = Buffer.concat(errChunks).toString('utf8');
      if (timedOut) finalErr += (finalErr ? '\n' : '') + `操作超时（${Math.round(timeoutMs / 1000)}s）`;
      if (truncated) finalErr += (finalErr ? '\n' : '') + `输出超过上限（${Math.round(MAX_OUTPUT_BYTES / 1024)} KB），已终止`;
      if (spawnError) finalErr = spawnError;
      const exitCode = timedOut ? 124 : (code ?? 1);
      if (mutating) bumpRepoVersion(repo);
      const safeErr = redactSecrets(finalErr);
      const safeOut = opts.silent ? stdout : redactSecrets(stdout);
      if (!opts.silent) {
        const clipped = stdout.length > 20000 || safeErr.length > 20000;
        pushJournal({
          id: ++journalSeq, time: new Date().toISOString(), repo, command,
          mutating, exitCode, durationMs,
          stdout: safeOut.length > 20000 ? safeOut.slice(0, 20000) + '\n…(截断)' : safeOut,
          stderr: safeErr.length > 20000 ? safeErr.slice(0, 20000) + '\n…(截断)' : safeErr,
          ...(clipped || truncated || blockedOutput ? { outputTruncated: true } : {}),
        });
      }
      const result: GitResult = { stdout, stderr: safeErr, code: exitCode, command, durationMs };
      if (truncated) result.outputTruncated = true;
      if (opts.rawStdout) result.stdoutBuffer = outBuffer;
      resolve(result);
    };

    const armFallback = () => {
      if (fallback) return;
      // 孙进程可能继承管道导致 close 迟迟不来：兜底在 1.5s 后返回已收集输出。
      fallback = setTimeout(() => {
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
        finish(null);
      }, 1500);
      fallback.unref?.();
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child, child.pid);
      armFallback();
    }, timeoutMs);
    timer.unref?.();

    const collect = (chunk: Buffer, isOut: boolean) => {
      if (settled) return;
      const len = isOut ? outLen : errLen;
      const remain = MAX_OUTPUT_BYTES - len;
      if (truncated || remain <= 0) {
        blockedOutput = true;
        return;
      }
      if (chunk.length <= remain) {
        (isOut ? outChunks : errChunks).push(chunk);
        if (isOut) outLen += chunk.length; else errLen += chunk.length;
        return;
      }
      (isOut ? outChunks : errChunks).push(chunk.subarray(0, remain));
      if (isOut) outLen += remain; else errLen += remain;
      truncated = true;
      blockedOutput = true;
      killTree(child, child.pid);
      armFallback();
    };

    child.stdout?.on('data', (d: Buffer | string) => collect(Buffer.isBuffer(d) ? d : Buffer.from(d), true));
    child.stderr?.on('data', (d: Buffer | string) => collect(Buffer.isBuffer(d) ? d : Buffer.from(d), false));

    child.on('error', (err) => {
      spawnError = redactSecrets(String((err as Error)?.message || err));
      finish(127);
    });

    child.on('close', (code) => { finish(code); });

    // 子进程可能提前退出，stdin 写入/EPIPE 不能变成未捕获异常。
    child.stdin?.on('error', () => { /* ignore EPIPE */ });
    try {
      if (opts.input !== undefined) child.stdin?.write(opts.input);
      child.stdin?.end();
    } catch { /* ignore */ }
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
