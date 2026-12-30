import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit, type GitResult } from './exec.ts';
import { freshSnapshot } from './session.ts';
import { pushRemote } from './ops.ts';
import { safeRef } from './repo.ts';
import { normKey, normPath } from './repo-paths.ts';
import { HttpError, badRequest, conflict, firstLine } from '../errors.ts';
import type {
  FileStatus, PushFailureCode, PushSkipReason, RemoteInfo, SaveCommitFile, SaveCommitInfo,
  SaveFileStatus, SaveInput, SavePushResult, SaveResult, SaveUndoInfo, UndoSaveInput, UndoSaveResult,
  WorktreeStatus,
} from '../../shared/types.ts';

// ---------- constants / helpers ----------

const MESSAGE_MAX_LENGTH = 20000;
const SAVE_FILE_STATUSES: SaveFileStatus[] = ['A', 'M', 'D', 'R', 'C', 'T'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 没填说明时的默认保存名，例如「保存修改 · 12月30日 14:30」（本地时区，时/分补零）。 */
export function formatAutoSaveMessage(date: Date = new Date()): string {
  return '保存修改 · ' + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}

/** git 失败输出：stderr 优先，合并 stdout 以保留 hook / 远程输出。 */
function failureText(r: GitResult): string {
  const err = (r.stderr || '').trim();
  const out = (r.stdout || '').trim();
  if (err && out) return out.includes(err) ? out : err + '\n' + out;
  return err || out;
}

/** 提交失败原因分类（hook 优先于 signing，其余 other）。 */
export function classifyCommitFailure(text: string): 'hook' | 'signing' | 'other' {
  if (/hook|pre-commit|commit-msg|prepare-commit-msg/i.test(text)) return 'hook';
  if (/gpg|signing|sign/i.test(text)) return 'signing';
  return 'other';
}

/** 把工作树文件状态映射为保存结果里的单字母状态。 */
export function mapSaveFileStatus(f: Pick<FileStatus, 'indexCode' | 'worktreeCode' | 'untracked'>): SaveFileStatus {
  if (f.untracked) return 'A';
  for (const code of [f.indexCode, f.worktreeCode]) {
    if (code && (SAVE_FILE_STATUSES as string[]).includes(code)) return code as SaveFileStatus;
  }
  return 'M';
}

/** 去掉 URL 中的用户信息（://user:pass@host、://token@host → ://***@host）。 */
export function redactCredentials(text: string): string {
  return text.replace(/:\/\/([^/@\s:]+)(?::([^/@\s]+))?@/g, '://***@');
}

/** 推送失败分类（顺序：认证 → 拒绝 → 网络 → 其它）。 */
export function classifyPushFailure(text: string): PushFailureCode {
  if (/Authentication failed|could not read Username|Permission denied|\b401\b|\b403\b|invalid username|terminal prompts disabled|could not read Password/i.test(text)) {
    return 'PUSH_AUTH_FAILED';
  }
  if (/rejected|non-fast-forward|fetch first|failed to push some refs|Updates were rejected/i.test(text)) {
    return 'PUSH_REJECTED';
  }
  if (/Could not resolve host|unable to access|Connection (?:refused|reset|timed out)|timed out|Failed to connect|Could not read from remote repository|Network is unreachable|Operation timed out/i.test(text)) {
    return 'PUSH_NETWORK';
  }
  return 'PUSH_FAILED';
}

/** 把 upstream（如 origin/feat/x）拆成 remote + 分支名；优先按已知 remote 名匹配。 */
export function splitUpstream(upstream: string, remotes: RemoteInfo[]): { remote: string | null; branch: string | null } {
  const sorted = [...remotes].sort((a, b) => b.name.length - a.name.length);
  for (const r of sorted) {
    if (upstream === r.name) return { remote: r.name, branch: null };
    if (upstream.startsWith(r.name + '/')) return { remote: r.name, branch: upstream.slice(r.name.length + 1) || null };
  }
  const idx = upstream.indexOf('/');
  if (idx > 0) return { remote: upstream.slice(0, idx), branch: upstream.slice(idx + 1) || null };
  return { remote: null, branch: null };
}

// ---------- per-repo FIFO mutex (save / undo-save only) ----------

const lockTails = new Map<string, Promise<void>>();

export function saveLockTimeoutMs(): number {
  const raw = process.env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return 15000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 15000;
}

/** 每仓库一把 FIFO 互斥锁；等待超时抛 409 REPO_BUSY，超时节点等前驱释放后立即放行自己的 gate。 */
export async function withRepoLock<T>(repo: string, fn: () => Promise<T>, timeoutMs: number = saveLockTimeoutMs()): Promise<T> {
  const key = normKey(normPath(repo));
  const prev = lockTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  lockTails.set(key, tail);
  void tail.then(() => { if (lockTails.get(key) === tail) lockTails.delete(key); });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      prev,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HttpError(409, '仓库正忙，请稍后重试', { code: 'REPO_BUSY' })), timeoutMs);
      }),
    ]);
  } catch (e) {
    prev.finally(() => release());
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

// ---------- save marker store ----------

export interface SaveMarker {
  sha: string;
  subject: string;
  /** 写入时刻（ms）。规范字段；同时写 at 兼容 05 文档形状。 */
  createdAt: number;
  at?: number;
  branch: string | null;
  pushed: boolean;
}

export interface SaveMarkerFile { version: 1; markers: Record<string, SaveMarker> }

function defaultStateDir(): string {
  return process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');
}

let tmpSeq = 0;

/** save-markers.json：key = normKey(normPath(repo))；读写均同步 + 原子替换，单进程内不会丢更新；损坏按空处理。 */
export class SaveMarkerStore {
  private readonly stateDir?: string;
  constructor(stateDir?: string) {
    this.stateDir = stateDir;
  }
  private get file(): string {
    return path.join(this.stateDir ?? defaultStateDir(), 'save-markers.json');
  }
  private read(): SaveMarkerFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as any;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.markers || typeof parsed.markers !== 'object' || Array.isArray(parsed.markers)) {
        return { version: 1, markers: {} };
      }
      const markers: Record<string, SaveMarker> = {};
      for (const [rawKey, rawVal] of Object.entries(parsed.markers)) {
        if (!rawVal || typeof rawVal !== 'object') continue;
        const o = rawVal as any;
        const at = typeof o.createdAt === 'number' && Number.isFinite(o.createdAt)
          ? o.createdAt
          : typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : null;
        if (typeof o.sha !== 'string' || o.sha.trim() === '' || at === null) continue;
        if (o.pushed !== undefined && typeof o.pushed !== 'boolean') continue;
        if (o.subject !== undefined && typeof o.subject !== 'string') continue;
        if (o.branch !== undefined && o.branch !== null && typeof o.branch !== 'string') continue;
        const key = normKey(normPath(rawKey));
        markers[key] = {
          sha: o.sha,
          subject: typeof o.subject === 'string' ? o.subject : '',
          createdAt: at,
          at,
          branch: typeof o.branch === 'string' ? o.branch : null,
          pushed: o.pushed === true,
        };
      }
      return { version: 1, markers };
    } catch {
      return { version: 1, markers: {} };
    }
  }
  private write(file: SaveMarkerFile): void {
    const filePath = this.file;
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(file, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
  get(repo: string): SaveMarker | null {
    return this.read().markers[normKey(normPath(repo))] ?? null;
  }
  set(repo: string, marker: SaveMarker): void {
    const file = this.read();
    file.markers[normKey(normPath(repo))] = { ...marker };
    this.write(file);
  }
  clear(repo: string): void {
    const file = this.read();
    const key = normKey(normPath(repo));
    if (key in file.markers) {
      delete file.markers[key];
      this.write(file);
    }
  }
}

// ---------- push (commit already done; never throws) ----------

/** push:true 的推送段：任何失败只返回结果，不抛错、不回滚提交。 */
export async function performSavePush(repo: string, status: WorktreeStatus, requestedRemote?: string): Promise<SavePushResult> {
  const info = status.repo;
  if (info.detached) return { attempted: false, ok: false, skipped: 'DETACHED_HEAD' };
  if (!info.branch) return { attempted: false, ok: false, skipped: 'NO_BRANCH' };
  const branch = info.branch;
  if (info.remotes.length === 0) return { attempted: false, ok: false, skipped: 'NO_REMOTE' };
  let remote: string | null = null;
  let targetBranch: string | null = branch;
  let args: { remote?: string; branch?: string; setUpstream?: boolean };
  if (info.upstream) {
    const parsed = splitUpstream(info.upstream, info.remotes);
    remote = parsed.remote;
    targetBranch = parsed.branch ?? branch;
    const context: Partial<SavePushResult> = {
      ...(remote ? { remote } : {}),
      ...(targetBranch ? { branch: targetBranch } : {}),
    };
    if (info.behind > 0) return { attempted: false, ok: false, skipped: 'BEHIND', ...context };
    args = {};
  } else {
    remote = requestedRemote
      ?? (info.remotes.some((r) => r.name === 'origin') ? 'origin' : info.remotes.length === 1 ? info.remotes[0].name : null);
    if (!remote) return { attempted: false, ok: false, skipped: 'AMBIGUOUS_REMOTE', branch };
    targetBranch = branch;
    args = { remote, branch, setUpstream: true };
  }
  const context: Partial<SavePushResult> = {
    ...(remote ? { remote } : {}),
    ...(targetBranch ? { branch: targetBranch } : {}),
  };
  try {
    const res = await pushRemote(repo, args);
    return { attempted: true, ok: true, ...context, output: res.output ?? '' };
  } catch (err) {
    const isHttp = err instanceof HttpError;
    const rawDetail = isHttp
      ? String((err as any).detail ?? (err as any).extra?.detail ?? '')
      : err instanceof Error ? err.message : String(err);
    const detail = redactCredentials(rawDetail.trim());
    const rawMessage = err instanceof Error ? err.message : '推送失败';
    const message = redactCredentials(isHttp ? rawMessage : '推送失败');
    const code = classifyPushFailure(rawDetail + '\n' + rawMessage);
    return {
      attempted: true,
      ok: false,
      code,
      message,
      detail,
      output: detail,
      ...context,
    };
  }
}

// ---------- save command ----------

export interface SaveSessions {
  freshSnapshot(repo: string): Promise<WorktreeStatus>;
}

export interface SaveDeps {
  sessions?: SaveSessions;
  markers?: SaveMarkerStore;
  lockTimeoutMs?: number;
  now?: () => number;
  /** false 时由调用方持锁（Action Registry 统一 FIFO 队列），命令本身不再二次加锁。 */
  lock?: boolean;
}

export class SaveCommand {
  private readonly markers: SaveMarkerStore;
  private readonly now: () => number;
  private readonly lockTimeoutMs?: number;
  private readonly sessions: SaveSessions;
  private readonly useLock: boolean;

  constructor(deps: SaveDeps = {}) {
    this.markers = deps.markers ?? new SaveMarkerStore();
    this.now = deps.now ?? (() => Date.now());
    this.lockTimeoutMs = deps.lockTimeoutMs;
    this.sessions = deps.sessions ?? { freshSnapshot };
    this.useLock = deps.lock !== false;
  }

  private snapshot(repo: string): Promise<WorktreeStatus> {
    return this.sessions.freshSnapshot(repo);
  }

  private async freshOr(repo: string, fallback: WorktreeStatus): Promise<WorktreeStatus> {
    try {
      return await freshSnapshot(repo);
    } catch {
      try { return await freshSnapshot(repo); } catch { return fallback; }
    }
  }

  async execute(input: SaveInput): Promise<SaveResult> {
    const repo = input.repo;
    if (typeof repo !== 'string' || repo.trim() === '') throw badRequest('缺少 repo 参数（仓库路径）');
    const timeoutMs = this.lockTimeoutMs ?? saveLockTimeoutMs();
    if (!this.useLock) return this.executeLocked(input, repo);
    return withRepoLock(repo, () => this.executeLocked(input, repo), timeoutMs);
  }

  private async executeLocked(input: SaveInput, repo: string): Promise<SaveResult> {
    const status = await this.snapshot(repo);
    const info = status.repo;
    if (info.operation !== null) {
      throw conflict('仓库正在执行 Git 操作，暂时不能保存', 'OPERATION_IN_PROGRESS', {
        detail: info.operation.type,
        operation: info.operation.type,
      });
    }
    if (status.counts.conflicted > 0) {
      throw conflict('存在冲突文件，请先解决冲突再保存', 'REPO_CONFLICTED', {
        detail: `${status.counts.conflicted} 个文件存在冲突`,
      });
    }

    const includeUntracked = input.includeUntracked !== false;
    const pushRequested = input.push === true;
    const message = typeof input.message === 'string' ? input.message.replace(/\r\n/g, '\n') : '';
    if (message.includes('\0') || message.length > MESSAGE_MAX_LENGTH) {
      throw badRequest(`提交信息过长或包含非法字符（最多 ${MESSAGE_MAX_LENGTH} 字符，不能包含 NUL）`);
    }
    let remoteName: string | undefined;
    if (input.remote !== undefined) {
      if (typeof input.remote !== 'string' || input.remote.trim() === '') throw badRequest('remote 必须是非空字符串');
      remoteName = safeRef(input.remote, 'remote');
      if (!info.remotes.some((r) => r.name === remoteName)) throw badRequest(`远端不存在：${remoteName}`);
    }
    const autoMessage = message.trim() === '';
    const finalMessage = autoMessage ? formatAutoSaveMessage(new Date(this.now())) : message;
    const dirty = status.files.filter((f) => includeUntracked || !f.untracked);
    const paths = dirty.map((f) => f.path);

    if (paths.length === 0) {
      if (!pushRequested) return { ok: true, created: false, commit: null, status };
      const push = await performSavePush(repo, status, remoteName);
      if (push.ok) {
        const current = this.markers.get(repo);
        if (current && current.sha === info.headSha) this.markers.set(repo, { ...current, pushed: true });
      }
      const after = push.ok ? await this.freshOr(repo, status) : status;
      return { ok: true, created: false, commit: null, push, status: after };
    }

    // 身份预检：必须在 git add 之前，失败时不触碰索引。
    const [authorIdent, committerIdent] = await Promise.all([
      runGit(repo, ['var', 'GIT_AUTHOR_IDENT'], { silent: true }),
      runGit(repo, ['var', 'GIT_COMMITTER_IDENT'], { silent: true }),
    ]);
    const identFail = authorIdent.code !== 0 ? authorIdent : committerIdent.code !== 0 ? committerIdent : null;
    if (identFail) {
      const raw = failureText(identFail);
      throw new HttpError(422, firstLine(raw || '未配置 Git 用户身份（user.name / user.email）'), {
        code: 'IDENTITY_MISSING',
        detail: raw,
        command: identFail.command,
      });
    }

    // 暂存：includeUntracked=true → git add -A；false → git add -u（只暂存已跟踪改动）。
    const stageRes = await runGit(repo, includeUntracked ? ['add', '-A'] : ['add', '-u'], { timeoutMs: 60_000 });
    if (stageRes.code !== 0) {
      const detail = failureText(stageRes);
      throw new HttpError(422, firstLine(stageRes.stderr.trim() || stageRes.stdout.trim() || '暂存失败'), {
        code: 'GIT_FAILED',
        step: 'stage',
        staged: false,
        reason: 'other',
        detail,
        command: stageRes.command,
      });
    }

    // 提交：整份索引；失败不回滚暂存（hook 可能已改文件，用户可修复后重试保存）。
    const commitRes = await runGit(repo, ['commit', '-m', finalMessage], { timeoutMs: 120_000 });
    if (commitRes.code !== 0) {
      const detail = failureText(commitRes);
      throw new HttpError(422, firstLine(commitRes.stderr.trim() || commitRes.stdout.trim() || '提交失败'), {
        code: 'GIT_FAILED',
        step: 'commit',
        staged: true,
        reason: classifyCommitFailure(detail),
        detail,
        command: commitRes.command,
      });
    }

    const [shaRes, subjectRes, parentsRes] = await Promise.all([
      runGit(repo, ['rev-parse', 'HEAD'], { silent: true }),
      runGit(repo, ['log', '-1', '--format=%s'], { silent: true }),
      runGit(repo, ['rev-list', '--parents', '-n', '1', 'HEAD'], { silent: true }),
    ]);
    const sha = shaRes.code === 0 ? shaRes.stdout.trim() : '';
    if (shaRes.code !== 0 || subjectRes.code !== 0 || parentsRes.code !== 0 || sha === '') {
      const failed = shaRes.code !== 0 ? shaRes : subjectRes.code !== 0 ? subjectRes : parentsRes.code !== 0 ? parentsRes : shaRes;
      throw new HttpError(500, '提交可能已完成，但读取提交信息失败', {
        code: 'INTERNAL',
        committed: true,
        detail: failureText(failed),
        command: failed.command,
      });
    }
    const subject = subjectRes.stdout.trim();
    const parents = parentsRes.stdout.trim().split(/\s+/).filter(Boolean);
    const parentCount = Math.max(0, parents.length - 1);
    let branch: string | null = null;
    if (!info.detached) {
      const branchRes = await runGit(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], { silent: true });
      branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : info.branch;
    }
    const files: SaveCommitFile[] = dirty.map((f) => ({ path: f.path, status: mapSaveFileStatus(f) }));

    const markerTime = this.now();
    // 先写标记再取 fresh status / 推送：即便后续异常，撤销入口也能识别这次保存。
    this.markers.set(repo, {
      sha,
      subject,
      createdAt: markerTime,
      at: markerTime,
      branch,
      pushed: false,
    });

    let after = await this.freshOr(repo, status);
    let push: SavePushResult | undefined;
    if (pushRequested) {
      push = await performSavePush(repo, after, remoteName);
      if (push.ok) {
        const current = this.markers.get(repo);
        if (current && current.sha === sha) this.markers.set(repo, { ...current, pushed: true });
        after = await this.freshOr(repo, after);
      }
    }

    let undo: SaveUndoInfo;
    if (branch === null) undo = { available: false, reason: 'detached' };
    else if (parentCount === 0) undo = { available: false, reason: 'root' };
    else if (parentCount >= 2) undo = { available: false, reason: 'merge' };
    else if (push?.ok === true) undo = { available: false, reason: 'pushed' };
    else undo = { available: true };

    const commit: SaveCommitInfo = {
      sha,
      subject,
      message: finalMessage,
      autoMessage,
      headBefore: info.headSha,
      branch,
      files,
      undo,
    };
    return { ok: true, created: true, commit, ...(pushRequested ? { push: push as SavePushResult } : {}), status: after };
  }
}

// ---------- undo-save command ----------

export class UndoSaveCommand {
  private readonly markers: SaveMarkerStore;
  private readonly lockTimeoutMs?: number;
  private readonly sessions: SaveSessions;
  private readonly useLock: boolean;

  constructor(deps: SaveDeps = {}) {
    this.markers = deps.markers ?? new SaveMarkerStore();
    this.lockTimeoutMs = deps.lockTimeoutMs;
    this.sessions = deps.sessions ?? { freshSnapshot };
    this.useLock = deps.lock !== false;
  }

  private snapshot(repo: string): Promise<WorktreeStatus> {
    return this.sessions.freshSnapshot(repo);
  }

  async execute(input: UndoSaveInput): Promise<UndoSaveResult> {
    const repo = input.repo;
    if (typeof repo !== 'string' || repo.trim() === '') throw badRequest('缺少 repo 参数（仓库路径）');
    const rawSha = input.sha;
    if (typeof rawSha !== 'string' || rawSha.trim() === '') throw badRequest('缺少 sha 参数');
    if (!/^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/.test(rawSha)) throw badRequest('无效的 sha 参数');
    const sha = rawSha.toLowerCase();
    const timeoutMs = this.lockTimeoutMs ?? saveLockTimeoutMs();
    if (!this.useLock) return this.executeLocked(input, repo, sha);
    return withRepoLock(repo, () => this.executeLocked(input, repo, sha), timeoutMs);
  }

  private async executeLocked(input: UndoSaveInput, repo: string, sha: string): Promise<UndoSaveResult> {
    const status = await this.snapshot(repo);
    const op = status.repo.operation;
    if (op !== null) {
      throw conflict('仓库正在执行 Git 操作，暂时不能撤销保存', 'OPERATION_IN_PROGRESS', {
        detail: op.type,
        operation: op.type,
      });
    }
    if (status.repo.detached || status.repo.branch === null) {
      throw conflict('分离头状态下不能撤销保存', 'DETACHED_HEAD');
    }
    const marker = this.markers.get(repo);
    if (!marker || marker.sha !== sha) {
      throw conflict('没有可撤销的保存记录', 'UNDO_NOT_SAVE', {
        detail: marker ? '保存记录与请求的提交不一致' : '缺少保存记录',
      });
    }
    const head = status.repo.headSha;
    if (head !== sha) {
      throw conflict('HEAD 已移动，无法撤销这次保存', 'HEAD_MOVED', { detail: head ?? '' });
    }
    // 保存记录必须属于当前分支：切分支后即便 HEAD 恰好相同也不允许撤销（避免把别的分支的提交 reset 掉）。
    if (marker.branch !== null && marker.branch !== status.repo.branch) {
      throw conflict('当前分支已切换，不能撤销另一次保存', 'BRANCH_CHANGED', { detail: marker.branch + ' -> ' + status.repo.branch });
    }
    const parentsRes = await runGit(repo, ['rev-list', '--parents', '-n', '1', 'HEAD'], { silent: true });
    if (parentsRes.code !== 0) {
      const detail = failureText(parentsRes);
      throw new HttpError(422, firstLine(parentsRes.stderr.trim() || parentsRes.stdout.trim() || '读取提交信息失败'), {
        code: 'GIT_FAILED',
        detail,
        command: parentsRes.command,
      });
    }
    const tokens = parentsRes.stdout.trim().split(/\s+/).filter(Boolean);
    const parentCount = Math.max(0, tokens.length - 1);
    if (parentCount === 0) throw conflict('根提交不能撤销', 'UNDO_ROOT_COMMIT');
    if (parentCount >= 2) throw conflict('合并提交不能撤销', 'UNDO_MERGE_COMMIT');
    if (marker.pushed === true && input.allowPushed !== true) {
      throw conflict('该提交已推送，默认不能撤销', 'UNDO_PUSHED');
    }
    const subjectRes = await runGit(repo, ['log', '-1', '--format=%s'], { silent: true });
    const subject = subjectRes.code === 0 ? subjectRes.stdout.trim() : (marker.subject || '');
    const resetRes = await runGit(repo, ['reset', '--soft', 'HEAD^'], { timeoutMs: 60_000 });
    if (resetRes.code !== 0) {
      const detail = failureText(resetRes);
      throw new HttpError(422, firstLine(resetRes.stderr.trim() || resetRes.stdout.trim() || '撤销保存失败'), {
        code: 'GIT_FAILED',
        detail,
        command: resetRes.command,
      });
    }
    this.markers.clear(repo);
    const after = await this.snapshot(repo);
    return {
      ok: true,
      undoneSha: sha,
      head: after.repo.headSha,
      subject,
      status: after,
    };
  }
}
