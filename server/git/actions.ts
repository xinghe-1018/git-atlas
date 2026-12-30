import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import * as ops from './ops.ts';
import { runGit } from './exec.ts';
import { resolveRepoPaths, normKey, normPath, samePath, detectOperation } from './repo-paths.ts';
import { freshSnapshot, getSnapshot } from './session.ts';
import { actorState } from './actor.ts';
import { stagePaths, unstagePaths, discardPaths, stageHunk, stageLines, restoreFile, commitChanges } from './worktree.ts';
import { SaveCommand, UndoSaveCommand, SaveMarkerStore, withRepoLock, redactCredentials } from './save-pipeline.ts';
import { HttpError, badRequest, conflict, firstLine, notFound } from '../errors.ts';
import { ACTION_BY_ID, ACTION_DEFS, type ActionDef } from '../../shared/actions.ts';
import type { SaveInput, UndoSaveInput, WorktreeStatus } from '../../shared/types.ts';

// ---------- 统一写执行器：锁、前置校验、幂等、救援快照、oplog、逆向执行 ----------

const markers = new SaveMarkerStore();
const saveCommand = new SaveCommand({ markers, lock: false });
const undoCommand = new UndoSaveCommand({ markers, lock: false });

export interface RepoStateCapture {
  head: string | null;
  branch: string | null;
  indexTree: string | null;
  stash: string | null;
  refs: Record<string, string>;
  operation: string | null;
}

export type Inverse =
  | { kind: 'undo-save'; sha: string }
  | { kind: 'reset-soft'; sha: string }
  | { kind: 'restore-index'; tree: string }
  | { kind: 'restore-wip'; wipId: string }
  | { kind: 'reset-state'; before: RepoStateCapture; wipId: string | null }
  | { kind: 'abort-op'; expectedHead: string | null; before: RepoStateCapture; wipId: string | null }
  | { kind: 'branch-create-undo'; name: string; checkedOut: boolean; prevBranch: string | null; prevHead: string | null }
  | { kind: 'goto'; branch: string | null; head: string | null }
  | { kind: 'ref-restore'; ref: string; sha: string | null }
  | { kind: 'rename-branch'; from: string; to: string }
  | { kind: 'stash-pop'; expectedStash: string | null }
  | { kind: 'stash-store'; sha: string; message: string }
  | { kind: 'worktree-remove'; worktreePath: string; branch: string | null }
  | { kind: 'bisect-reset' };

export interface OplogEntry {
  id: string;
  time: number;
  repo: string;
  action: string;
  params: Record<string, unknown>;
  source: string;
  before: RepoStateCapture;
  after: RepoStateCapture;
  result: unknown;
  undoable: boolean;
  inverse: Inverse | null;
  undone: boolean;
  undoneAt?: number;
  inverseOf?: string;
  clientRequestId?: string;
}

function atlasHome(): string {
  return process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');
}
function oplogFile(): string {
  return path.join(atlasHome(), 'op-log.jsonl');
}
function idemFile(): string {
  return path.join(atlasHome(), 'action-idempotency.json');
}

async function tryGit(repo: string, args: string[]): Promise<string | null> {
  const r = await runGit(repo, args, { silent: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const r = await runGit(repo, args);
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr.trim() || r.stdout.trim() || 'git 执行失败'), {
      code: 'GIT_FAILED',
      detail: (r.stderr || r.stdout || '').trim(),
      command: r.command,
    });
  }
  return r.stdout.trim();
}

async function getHeadBranch(repo: string): Promise<{ head: string | null; branch: string | null }> {
  const [head, branch] = await Promise.all([
    tryGit(repo, ['rev-parse', '--verify', '-q', 'HEAD']),
    tryGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ]);
  return { head: head || null, branch: branch || null };
}

function parseRefs(raw: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const i = line.indexOf('\0');
    if (i <= 0) continue;
    out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

export async function captureState(repo: string): Promise<RepoStateCapture> {
  const [hb, indexTree, stash, refsRaw] = await Promise.all([
    getHeadBranch(repo),
    tryGit(repo, ['write-tree']),
    tryGit(repo, ['rev-parse', '--verify', '-q', 'refs/stash']),
    tryGit(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags']),
  ]);
  const paths = resolveRepoPaths(repo);
  const op = paths ? await detectOperation(paths.gitDir) : null;
  return { head: hb.head, branch: hb.branch, indexTree: indexTree || null, stash: stash || null, refs: parseRefs(refsRaw), operation: op ? op.type : null };
}

function stateMoved(before: RepoStateCapture, after: RepoStateCapture): boolean {
  if (before.head !== after.head || before.branch !== after.branch) return true;
  const keys = new Set([...Object.keys(before.refs), ...Object.keys(after.refs)]);
  for (const k of keys) if (before.refs[k] !== after.refs[k]) return true;
  return false;
}

// ---------- WIP 救援快照 ----------

interface WipEntry { path: string; kind: 'file' | 'symlink' | 'absent'; target?: string }
interface WipMeta { version: 1; opId: string; repo: string; action: string; time: number; indexTree: string | null; entries: WipEntry[] }

function safeRelPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '' || p === '.' || p === '.git')) return null;
  return rel;
}

function wipDir(opId: string): string {
  return path.join(atlasHome(), 'wip', opId);
}

function pruneOldWips(maxAgeMs = 24 * 60 * 60 * 1000): void {
  const root = path.join(atlasHome(), 'wip');
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      try {
        const st = fs.statSync(dir);
        if (now - st.mtimeMs > maxAgeMs) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function captureWip(repo: string, action: string, opId: string, relPaths: string[], indexTree: string | null, includeMissing = false): Promise<string | null> {
  const paths = resolveRepoPaths(repo);
  if (!paths) return null;
  const top = paths.top;
  const unique = [...new Set(relPaths.map(safeRelPath).filter((x): x is string => !!x))].sort();
  const entries: WipEntry[] = [];
  for (const rel of unique) {
    const src = path.resolve(top, rel);
    if (src !== top && !src.startsWith(top + path.sep)) continue;
    let st: fs.Stats;
    try { st = fs.lstatSync(src); } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (includeMissing && (code === 'ENOENT' || code === 'ENOTDIR')) entries.push({ path: rel, kind: 'absent' });
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        const target = fs.readlinkSync(src);
        entries.push({ path: rel, kind: 'symlink', target });
      } catch { /* ignore */ }
    } else if (st.isFile()) {
      entries.push({ path: rel, kind: 'file' });
    }
  }
  if (entries.length === 0) return null;
  const dir = wipDir(opId);
  try {
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    for (const e of entries) {
      const src = path.resolve(top, e.path);
      const dst = path.join(dir, 'files', e.path);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (e.kind === 'file') fs.copyFileSync(src, dst);
    }
    const meta: WipMeta = { version: 1, opId, repo: normPath(repo), action, time: Date.now(), indexTree, entries };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta), 'utf8');
  } catch {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    return null;
  }
  pruneOldWips();
  return opId;
}

function readWip(wipId: string): WipMeta | null {
  try {
    const raw = fs.readFileSync(path.join(wipDir(wipId), 'meta.json'), 'utf8');
    const meta = JSON.parse(raw) as WipMeta;
    if (!meta || meta.version !== 1 || !Array.isArray(meta.entries)) return null;
    return meta;
  } catch { return null; }
}

/** 只恢复工作区文件（不动 index）；用于 reset-state / abort-op 在重置索引之后回填。 */
function restoreWipFiles(repo: string, wipId: string): boolean {
  const meta = readWip(wipId);
  const paths = resolveRepoPaths(repo);
  if (!meta || !paths) return false;
  const top = paths.top;
  const dir = wipDir(wipId);
  for (const e of meta.entries) {
    const rel = safeRelPath(e.path);
    if (!rel) continue;
    const dest = path.resolve(top, rel);
    if (dest !== top && !dest.startsWith(top + path.sep)) continue;
    const src = path.join(dir, 'files', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* ignore */ }
    if (e.kind === 'file') {
      if (fs.existsSync(src)) fs.copyFileSync(src, dest);
    } else if (e.kind === 'symlink' && e.target) {
      fs.symlinkSync(e.target, dest, 'file');
    }
  }
  return true;
}

// ---------- oplog ----------

export function readOplog(): OplogEntry[] {
  let raw: string;
  try { raw = fs.readFileSync(oplogFile(), 'utf8'); } catch { return []; }
  const out: OplogEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as OplogEntry;
      if (e && typeof e.id === 'string' && typeof e.action === 'string' && typeof e.time === 'number') out.push(e);
    } catch { /* 损坏行忽略 */ }
  }
  return out;
}

function writeOplog(entries: OplogEntry[]): void {
  const file = oplogFile();
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, file);
}

function appendOplog(entry: OplogEntry): void {
  const file = oplogFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
  // 控制文件大小：超过 5000 条压缩为最近 3000 条（仍然保留未撤销记录）。
  try {
    if (fs.statSync(file).size > 8 * 1024 * 1024) {
      const all = readOplog();
      writeOplog(all.slice(-3000));
    }
  } catch { /* ignore */ }
}

export function getOplog(repo: string, limit = 100): { entries: OplogEntry[]; lastUndoableId: string | null } {
  const target = normPath(repo);
  const all = readOplog().filter((e) => samePath(e.repo, target));
  const n = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 500) : 100;
  const entries = all.slice(-n).reverse();
  const last = [...all].reverse().find((e) => e.undoable && !e.undone);
  return { entries, lastUndoableId: last ? last.id : null };
}

// ---------- 幂等 ----------

interface IdemEntry { action: string; paramsHash: string; at: number; result: unknown }
interface IdemFile { version: 1; entries: Record<string, IdemEntry> }

function paramsHashFor(action: string, body: Record<string, unknown>): string {
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(body).sort()) {
    if (k === 'repo' || k === 'clientRequestId' || k === 'expectedHead' || k === 'expectedBranch' || k === 'expectedVersion' || k === 'source') continue;
    clean[k] = body[k];
  }
  return createHash('sha1').update(action + '|' + JSON.stringify(clean)).digest('hex');
}

function idemKey(repo: string, requestId: string): string {
  return normKey(repo) + '|' + requestId;
}

function readIdem(): IdemFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(idemFile(), 'utf8')) as IdemFile;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') return parsed;
  } catch { /* ignore */ }
  return { version: 1, entries: {} };
}

function idemLookup(repo: string, requestId: string, action: string, hash: string): { hit: true; result: unknown } | { hit: false } {
  const file = readIdem();
  const now = Date.now();
  let changed = false;
  for (const [k, v] of Object.entries(file.entries)) {
    if (!v || now - v.at > 24 * 60 * 60 * 1000) { delete file.entries[k]; changed = true; }
  }
  if (changed) writeIdem(file);
  const hit = file.entries[idemKey(repo, requestId)];
  if (!hit) return { hit: false };
  if (hit.action !== action || hit.paramsHash !== hash) {
    throw conflict('同一个请求编号被用于不同的操作', 'IDEMPOTENCY_CONFLICT', { detail: hit.action });
  }
  return { hit: true, result: hit.result };
}

function writeIdem(file: IdemFile): void {
  const target = idemFile();
  const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(file), 'utf8');
    fs.renameSync(tmp, target);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function idemStore(repo: string, requestId: string, action: string, hash: string, result: unknown): void {
  const file = readIdem();
  file.entries[idemKey(repo, requestId)] = { action, paramsHash: hash, at: Date.now(), result };
  const keys = Object.keys(file.entries);
  if (keys.length > 500) {
    keys.sort((a, b) => file.entries[a].at - file.entries[b].at);
    for (const k of keys.slice(0, keys.length - 500)) delete file.entries[k];
  }
  writeIdem(file);
}

// ---------- 参数与结果摘要 ----------

function sanitizeParams(def: ActionDef, body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of def.params ?? []) {
    if (!(p.name in body)) continue;
    const raw = body[p.name];
    if (raw === undefined) continue;
    if (p.name === 'content' || p.name === 'password' || p.name === 'token') { out[p.name] = '[omitted]'; continue; }
    if (p.name === 'steps' && Array.isArray(raw)) {
      out[p.name] = raw.slice(0, 100).map((s: any) => ({ action: s?.action, sha: s?.sha }));
      continue;
    }
    if (Array.isArray(raw)) {
      out[p.name] = raw.slice(0, 50).map((v) => (typeof v === 'string' ? redactCredentials(v).slice(0, 200) : v));
      continue;
    }
    if (typeof raw === 'string') { out[p.name] = redactCredentials(raw).slice(0, 200); continue; }
    if (typeof raw === 'boolean' || typeof raw === 'number' || raw === null) { out[p.name] = raw; continue; }
    out[p.name] = String(raw).slice(0, 120);
  }
  return out;
}

function summarizeResult(action: string, result: any): unknown {
  if (!result || typeof result !== 'object') return result ?? null;
  if (action === 'save') {
    const push = result.push;
    return {
      ok: result.ok !== false, created: result.created === true, sha: result.commit?.sha ?? null, subject: result.commit?.subject ?? null,
      pushOk: push?.ok === true, pushSkipped: push?.skipped ?? null, pushCode: push?.code ?? null,
    };
  }
  if (action === 'undo-save') return { ok: result.ok !== false, undoneSha: result.undoneSha, head: result.head, subject: result.subject };
  if ('ok' in result) return { ok: result.ok !== false, conflicted: result.conflicted === true, message: result.message ?? null, output: typeof result.output === 'string' ? redactCredentials(result.output).slice(0, 500) : undefined };
  return { ok: true };
}

// ---------- 动作表 ----------

const RESCUE_STATUS = new Set(['branch-reset', 'branch-merge', 'branch-cherry-pick', 'branch-revert', 'branch-rebase', 'rebase-interactive', 'remote-pull']);

type Handler = (repo: string, body: Record<string, unknown>) => Promise<any>;

const HANDLERS: Record<string, Handler> = {
  save: (repo, body) => saveCommand.execute({ ...(body as unknown as SaveInput), repo }),
  'undo-save': (repo, body) => undoCommand.execute({ ...(body as unknown as UndoSaveInput), repo }),
  stage: (repo, body) => stagePaths(repo, body.paths),
  unstage: (repo, body) => unstagePaths(repo, body.paths),
  discard: (repo, body) => discardPaths(repo, body.paths),
  'stage-hunk': (repo, body) => stageHunk(repo, { path: body.path, hunkIndex: body.hunkIndex, staged: body.staged }),
  'stage-lines': (repo, body) => stageLines(repo, { path: body.path, hunkIndex: body.hunkIndex, lines: body.lines, staged: body.staged }),
  'restore-file': (repo, body) => restoreFile(repo, { path: body.path, sha: body.sha, all: body.all }),
  commit: (repo, body) => commitChanges(repo, body),
  clean: (repo, body) => ops.cleanUntracked(repo, body),
  'branch-create': (repo, body) => ops.createBranch(repo, body),
  'branch-checkout': (repo, body) => ops.checkoutBranch(repo, body),
  'branch-delete': (repo, body) => ops.deleteBranch(repo, body),
  'branch-rename': (repo, body) => ops.renameBranch(repo, body),
  'branch-merge': (repo, body) => ops.mergeBranch(repo, body),
  'branch-rebase': (repo, body) => ops.rebaseBranch(repo, body),
  'branch-cherry-pick': (repo, body) => ops.cherryPick(repo, body),
  'branch-reset': (repo, body) => ops.resetBranch(repo, body),
  'branch-revert': (repo, body) => ops.revertCommit(repo, body),
  'ops-continue': (repo) => ops.controlOperation(repo, 'continue'),
  'ops-abort': (repo) => ops.controlOperation(repo, 'abort'),
  'ops-skip': (repo) => ops.controlOperation(repo, 'skip'),
  'remote-add': (repo, body) => ops.addRemote(repo, body),
  'remote-remove': (repo, body) => ops.removeRemote(repo, body),
  'remote-rename': (repo, body) => ops.renameRemote(repo, body),
  'remote-set-url': (repo, body) => ops.setRemoteUrl(repo, body),
  'remote-fetch': (repo, body) => ops.fetchRemote(repo, body),
  'remote-pull': (repo, body) => ops.pullRemote(repo, body),
  'remote-push': (repo, body) => ops.pushRemote(repo, body),
  'tag-create': (repo, body) => ops.createTag(repo, body),
  'tag-delete': (repo, body) => ops.deleteTag(repo, body),
  'tag-push': (repo, body) => ops.pushTag(repo, body),
  'stash-push': (repo, body) => ops.stashPush(repo, body),
  'stash-apply': (repo, body) => ops.stashApply(repo, body),
  'stash-drop': (repo, body) => ops.stashDrop(repo, body),
  'conflict-resolve': (repo, body) => ops.resolveConflict(repo, body),
  'conflict-mark-resolved': (repo, body) => ops.markResolved(repo, body),
  'rebase-interactive': (repo, body) => ops.rebaseInteractive(repo, body),
  'worktree-add': (repo, body) => ops.addWorktree(repo, body),
  'worktree-remove': (repo, body) => ops.removeWorktree(repo, body),
  'worktree-prune': (repo) => ops.pruneWorktrees(repo),
  'submodule-update': (repo, body) => ops.updateSubmodules(repo, body),
  'submodule-sync': (repo, body) => ops.syncSubmodules(repo, body),
  'submodule-add': (repo, body) => ops.addSubmodule(repo, body),
  'bisect-start': (repo, body) => ops.startBisect(repo, body),
  'bisect-mark': (repo, body) => ops.markBisect(repo, body),
  'bisect-reset': (repo) => ops.resetBisect(repo),
};

// 为兼容旧路由而导出的统一执行入口：所有写操作（含 save/undo-save）都走同一把锁。
export async function runAction(repo: string, actionId: string, body: Record<string, unknown> = {}): Promise<any> {
  const def = ACTION_BY_ID[actionId];
  // undo-last 自身需要获取仓库写锁并读取 oplog；在进入 runAction 的外层锁之前处理，避免重入。
  if (actionId === 'undo-last') {
    if (!def) throw notFound('未知操作：' + actionId, 'UNKNOWN_ACTION');
    return undoLast(repo, { opId: typeof body.opId === 'string' && body.opId ? body.opId : undefined });
  }
  const handler = HANDLERS[actionId];
  if (!def || !handler) throw notFound('未知操作：' + actionId, 'UNKNOWN_ACTION');
  const requestId = typeof body.clientRequestId === 'string' && body.clientRequestId.trim() ? body.clientRequestId.trim().slice(0, 128) : null;
  const hash = paramsHashFor(actionId, body);
  return withRepoLock(repo, async () => {
    // 先让会话层用状态签名感知外部 git 改动（若有），确保 expectedVersion 基于最新分区版本。
    await getSnapshot(repo);
    if (requestId) {
      const hit = idemLookup(repo, requestId, actionId, hash);
      if (hit.hit) return hit.result;
    }
    const pre = await getHeadBranch(repo);
    const version = actorState(repo).version;
    // 前置校验在锁内执行（读一次 HEAD/branch 后比较，避免与其它写操作交错）。
    if (body.expectedVersion !== undefined && typeof body.expectedVersion === 'string' && body.expectedVersion !== '' && body.expectedVersion !== version) {
      throw conflict('仓库状态已变化，请刷新后重试', 'STALE_STATE', { detail: 'expectedVersion', current: { head: pre.head, branch: pre.branch, version } });
    }
    if (body.expectedHead !== undefined) {
      const exp = body.expectedHead === null ? null : String(body.expectedHead || '') || null;
      if (exp !== pre.head) throw conflict('仓库状态已变化，请刷新后重试', 'STALE_STATE', { detail: 'expectedHead', current: { head: pre.head, branch: pre.branch, version } });
    }
    if (body.expectedBranch !== undefined) {
      const exp = body.expectedBranch === null ? null : String(body.expectedBranch || '') || null;
      if (exp !== pre.branch) throw conflict('仓库状态已变化，请刷新后重试', 'STALE_STATE', { detail: 'expectedBranch', current: { head: pre.head, branch: pre.branch, version } });
    }
    const before = await captureState(repo);
    const opId = randomUUID();
    let rescueId: string | null = null;
    let cleanPreviewPaths: string[] | null = null;
    if (actionId === 'clean') cleanPreviewPaths = await expandCleanPaths(repo, body.includeIgnored === true);
    if (actionId === 'discard') rescueId = await captureWip(repo, actionId, opId, stringArray(body.paths), before.indexTree);
    else if (actionId === 'clean') rescueId = await captureWip(repo, actionId, opId, cleanPreviewPaths ?? [], before.indexTree);
    else if (actionId === 'restore-file') rescueId = await captureWip(repo, actionId, opId, [typeof body.path === 'string' ? body.path : ''], before.indexTree, true);
    else if (RESCUE_STATUS.has(actionId)) {
      const status = await freshSnapshot(repo);
      rescueId = await captureWip(repo, actionId, opId, status.files.map((f) => f.path), before.indexTree);
    }
    const cleanBody: Record<string, unknown> = { ...body };
    delete cleanBody.repo; delete cleanBody.clientRequestId; delete cleanBody.expectedHead; delete cleanBody.expectedBranch; delete cleanBody.expectedVersion; delete cleanBody.source;
    const result = await handler(repo, cleanBody);
    const after = await captureState(repo);
    const inverse = computeInverse(actionId, cleanBody, before, after, result, rescueId);
    const entry: OplogEntry = {
      id: opId, time: Date.now(), repo: normPath(repo), action: actionId, params: sanitizeParams(def, cleanBody),
      source: typeof body.source === 'string' && body.source ? body.source.slice(0, 40) : 'api',
      before, after, result: summarizeResult(actionId, result), undoable: inverse !== null, inverse, undone: false,
      ...(requestId ? { clientRequestId: requestId } : {}),
    };
    appendOplog(entry);
    if (requestId) idemStore(repo, requestId, actionId, hash, result);
    return result;
  });
}

function stringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string');
}

async function expandCleanPaths(repo: string, includeIgnored: boolean): Promise<string[]> {
  const preview = await ops.cleanPreview(repo, includeIgnored);
  const paths = resolveRepoPaths(repo);
  const out: string[] = [...preview.files];
  if (paths) {
    const walk = (rel: string): void => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(path.join(paths.top, rel), { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const child = rel + '/' + ent.name;
        if (ent.isDirectory()) walk(child);
        else out.push(child);
      }
    };
    for (const d of preview.dirs) {
      const rel = safeRelPath(d);
      if (rel) walk(rel);
    }
  }
  return out;
}

// ---------- 逆向推导 ----------

function computeInverse(action: string, body: Record<string, unknown>, before: RepoStateCapture, after: RepoStateCapture, result: any, rescueId: string | null): Inverse | null {
  if (!result || typeof result !== 'object') return null;
  if (result.ok === false && result.conflicted !== true) return null;
  const resultConflicted = result.conflicted === true;
  const ref = (r: RepoStateCapture, name: string): string | undefined => r.refs[name];
  switch (action) {
    case 'save': {
      if (result.created !== true) return null;
      if (result.push?.ok === true) return null;
      if (!after.head || after.head === before.head) return null;
      return { kind: 'undo-save', sha: after.head };
    }
    case 'undo-save': {
      if (!before.head || !after.head) return null;
      return { kind: 'reset-soft', sha: before.head };
    }
    case 'stage':
    case 'unstage':
    case 'stage-hunk':
    case 'stage-lines':
      return before.indexTree ? { kind: 'restore-index', tree: before.indexTree } : null;
    case 'discard':
    case 'clean':
      return rescueId ? { kind: 'restore-wip', wipId: rescueId } : null;
    case 'restore-file':
      return rescueId ? { kind: 'restore-wip', wipId: rescueId } : null;
    case 'commit':
      return before.head && after.head && before.head !== after.head ? { kind: 'reset-soft', sha: before.head } : null;
    case 'branch-create': {
      const name = typeof body.name === 'string' ? body.name : '';
      if (!name) return null;
      const r = 'refs/heads/' + name;
      if (ref(before, r) !== undefined || ref(after, r) === undefined) return null;
      const checkedOut = before.branch !== after.branch || before.head !== after.head;
      return { kind: 'branch-create-undo', name, checkedOut, prevBranch: before.branch, prevHead: before.head };
    }
    case 'branch-checkout': {
      if (before.branch === after.branch && before.head === after.head) return null;
      return { kind: 'goto', branch: before.branch, head: before.head };
    }
    case 'branch-delete': {
      if (body.remote === true) return null;
      const name = typeof body.name === 'string' ? body.name : '';
      if (!name) return null;
      const r = 'refs/heads/' + name;
      const old = ref(before, r);
      if (!old || ref(after, r) !== undefined) return null;
      return { kind: 'ref-restore', ref: r, sha: old };
    }
    case 'branch-rename': {
      const oldName = typeof body.oldName === 'string' ? body.oldName : '';
      const newName = typeof body.newName === 'string' ? body.newName : '';
      if (!oldName || !newName || oldName === newName) return null;
      if (ref(before, 'refs/heads/' + oldName) === undefined) return null;
      if (ref(after, 'refs/heads/' + newName) === undefined) return null;
      if (ref(after, 'refs/heads/' + oldName) !== undefined) return null;
      return { kind: 'rename-branch', from: newName, to: oldName };
    }
    case 'branch-merge':
    case 'branch-cherry-pick':
    case 'branch-revert':
    case 'branch-rebase':
    case 'rebase-interactive':
    case 'remote-pull': {
      if (resultConflicted || after.operation !== null) {
        return { kind: 'abort-op', expectedHead: after.head, before, wipId: rescueId };
      }
      if (stateMoved(before, after)) return { kind: 'reset-state', before, wipId: rescueId };
      return null;
    }
    case 'branch-reset':
      return stateMoved(before, after) || before.indexTree !== after.indexTree ? { kind: 'reset-state', before, wipId: rescueId } : null;
    case 'tag-create': {
      const name = typeof body.name === 'string' ? body.name : '';
      if (!name) return null;
      const r = 'refs/tags/' + name;
      if (ref(before, r) !== undefined || ref(after, r) === undefined) return null;
      return { kind: 'ref-restore', ref: r, sha: null };
    }
    case 'tag-delete': {
      const name = typeof body.name === 'string' ? body.name : '';
      if (!name) return null;
      const r = 'refs/tags/' + name;
      const old = ref(before, r);
      if (!old || ref(after, r) !== undefined) return null;
      return { kind: 'ref-restore', ref: r, sha: old };
    }
    case 'stash-push': {
      if (!after.stash || after.stash === before.stash) return null;
      return { kind: 'stash-pop', expectedStash: after.stash };
    }
    case 'stash-drop': {
      const index = body.index === undefined ? 0 : Number(body.index);
      if (index !== 0) return null;
      if (!before.stash || before.stash === after.stash) return null;
      return { kind: 'stash-store', sha: before.stash, message: 'undo stash drop' };
    }
    case 'worktree-add': {
      const wtPath = typeof body.path === 'string' ? body.path : '';
      if (!wtPath) return null;
      const nb = typeof body.newBranch === 'string' && body.newBranch ? body.newBranch : (typeof body.branch === 'string' && body.branch ? body.branch : '');
      let branch: string | null = null;
      if (nb && ref(before, 'refs/heads/' + nb) === undefined && ref(after, 'refs/heads/' + nb) !== undefined) branch = nb;
      return { kind: 'worktree-remove', worktreePath: wtPath, branch };
    }
    case 'bisect-start':
      return { kind: 'bisect-reset' };
    default:
      return null;
  }
}

// ---------- 逆向执行 ----------

async function assertAfterState(repo: string, entry: OplogEntry): Promise<void> {
  const cur = await getHeadBranch(repo);
  if ((entry.after.head ?? null) !== cur.head || (entry.after.branch ?? null) !== cur.branch) {
    throw conflict('之后又有新的操作，无法撤销这一步', 'STALE_STATE', {
      detail: '当前 ' + String(cur.branch) + '@' + String(cur.head) + '，记录为 ' + String(entry.after.branch) + '@' + String(entry.after.head),
      current: { head: cur.head, branch: cur.branch, version: actorState(repo).version },
    });
  }
}

async function performInverse(repo: string, entry: OplogEntry): Promise<void> {
  const inv = entry.inverse;
  if (!inv) throw conflict('这一步不可撤销', 'NOT_UNDOABLE');
  switch (inv.kind) {
    case 'undo-save': {
      const res = await undoCommand.execute({ repo, sha: inv.sha });
      if (!res.ok) throw conflict('撤销保存失败', 'UNDO_SAVE_FAILED');
      return;
    }
    case 'reset-soft': {
      await assertAfterState(repo, entry);
      await mustGit(repo, ['reset', '--soft', inv.sha]);
      if (entry.action === 'undo-save') {
        const subject = (await tryGit(repo, ['log', '-1', '--format=%s'])) || '';
        markers.set(repo, { sha: inv.sha, subject, createdAt: Date.now(), branch: entry.after.branch, pushed: false });
      }
      return;
    }
    case 'restore-index': {
      await assertAfterState(repo, entry);
      await mustGit(repo, ['read-tree', inv.tree]);
      return;
    }
    case 'restore-wip': {
      await assertAfterState(repo, entry);
      const meta = readWip(inv.wipId);
      if (!meta) throw conflict('救援快照已过期，无法恢复', 'WIP_MISSING');
      if (meta.indexTree) await mustGit(repo, ['read-tree', meta.indexTree]);
      restoreWipFiles(repo, inv.wipId);
      return;
    }
    case 'reset-state': {
      await assertAfterState(repo, entry);
      const b = inv.before;
      const op = (await freshSnapshot(repo)).repo.operation;
      if (op) {
        const aborted = await ops.controlOperation(repo, 'abort');
        if (!aborted.ok) throw new HttpError(422, '无法中止当前操作', { code: 'ABORT_FAILED', detail: aborted.output });
      }
      if (b.branch) {
        const cur = await getHeadBranch(repo);
        if (cur.branch !== b.branch) await mustGit(repo, ['checkout', '-f', b.branch]);
        if (b.head) await mustGit(repo, ['reset', '--hard', b.head]);
      } else if (b.head) {
        await mustGit(repo, ['checkout', '--detach', '--force', b.head]);
      }
      if (b.indexTree) await mustGit(repo, ['read-tree', b.indexTree]);
      if (inv.wipId) restoreWipFiles(repo, inv.wipId);
      return;
    }
    case 'abort-op': {
      await assertAfterState(repo, entry);
      const status = await freshSnapshot(repo);
      if (!status.repo.operation) throw conflict('当前没有进行中的操作', 'NOT_IN_OPERATION');
      const aborted = await ops.controlOperation(repo, 'abort');
      if (!aborted.ok) throw new HttpError(422, '无法中止当前操作', { code: 'ABORT_FAILED', detail: aborted.output });
      if (inv.before.indexTree) await mustGit(repo, ['read-tree', inv.before.indexTree]);
      if (inv.wipId) restoreWipFiles(repo, inv.wipId);
      return;
    }
    case 'branch-create-undo': {
      await assertAfterState(repo, entry);
      if (inv.checkedOut) {
        if (inv.prevBranch) await mustGit(repo, ['checkout', inv.prevBranch]);
        else if (inv.prevHead) await mustGit(repo, ['checkout', '--detach', inv.prevHead]);
      }
      await mustGit(repo, ['branch', '-d', inv.name]);
      return;
    }
    case 'goto': {
      await assertAfterState(repo, entry);
      if (inv.branch) await mustGit(repo, ['checkout', inv.branch]);
      else if (inv.head) await mustGit(repo, ['checkout', '--detach', inv.head]);
      return;
    }
    case 'ref-restore': {
      const curRef = (await tryGit(repo, ['rev-parse', '--verify', '-q', inv.ref])) || null;
      const afterRef = entry.after.refs[inv.ref] ?? null;
      if (curRef !== afterRef) {
        throw conflict('之后引用又有变化，无法撤销', 'STALE_STATE', { detail: inv.ref });
      }
      if (inv.sha === null) await mustGit(repo, ['update-ref', '-d', inv.ref]);
      else await mustGit(repo, ['update-ref', inv.ref, inv.sha]);
      return;
    }
    case 'rename-branch': {
      await assertAfterState(repo, entry);
      await mustGit(repo, ['branch', '-m', inv.from, inv.to]);
      return;
    }
    case 'stash-pop': {
      const curStash = (await tryGit(repo, ['rev-parse', '--verify', '-q', 'refs/stash'])) || null;
      if (curStash !== inv.expectedStash) throw conflict('暂存箱有变化，无法撤销', 'STALE_STATE');
      await mustGit(repo, ['stash', 'pop', '--index']);
      return;
    }
    case 'stash-store': {
      await mustGit(repo, ['stash', 'store', '-m', inv.message, inv.sha]);
      return;
    }
    case 'worktree-remove': {
      await assertAfterState(repo, entry);
      await mustGit(repo, ['worktree', 'remove', inv.worktreePath]);
      if (inv.branch) await mustGit(repo, ['branch', '-d', inv.branch]);
      return;
    }
    case 'bisect-reset': {
      await assertAfterState(repo, entry);
      await mustGit(repo, ['bisect', 'reset']);
      return;
    }
    default:
      throw conflict('这一步不可撤销', 'NOT_UNDOABLE');
  }
}

export async function undoLast(repo: string, input: { opId?: string } = {}): Promise<{ ok: true; undone: OplogEntry; entry: OplogEntry; status: WorktreeStatus }> {
  return withRepoLock(repo, async () => {
    const target = normPath(repo);
    const all = readOplog();
    let targetIndex = -1;
    if (input.opId) {
      targetIndex = all.findIndex((e) => e.id === input.opId && samePath(e.repo, target));
      if (targetIndex < 0) throw notFound('找不到这条操作记录', 'OPLOG_ENTRY_NOT_FOUND');
      if (!all[targetIndex].undoable || all[targetIndex].undone) throw conflict('这一步已经撤销或不可撤销', 'NOT_UNDOABLE');
    } else {
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const e = all[i];
        if (samePath(e.repo, target) && e.undoable && !e.undone && e.inverse) { targetIndex = i; break; }
      }
      if (targetIndex < 0) throw conflict('没有可撤销的操作', 'NOTHING_TO_UNDO');
    }
    const entry = all[targetIndex];
    const beforeUndo = await captureState(repo);
    await performInverse(repo, entry);
    const afterUndo = await captureState(repo);
    const undoEntry: OplogEntry = {
      id: randomUUID(), time: Date.now(), repo: target, action: 'undo', params: { opId: entry.id, action: entry.action },
      source: 'undo', before: beforeUndo, after: afterUndo, result: { ok: true, undoneAction: entry.action },
      undoable: false, inverse: null, undone: false, inverseOf: entry.id,
    };
    entry.undone = true; entry.undoneAt = Date.now();
    all[targetIndex] = entry;
    all.push(undoEntry);
    writeOplog(all);
    return { ok: true as const, undone: entry, entry: undoEntry, status: await freshSnapshot(repo) };
  });
}

export function listActionDefs() {
  return { actions: ACTION_DEFS };
}

export function clearOplog(repo?: string): { ok: true; removed: number } {
  const all = readOplog();
  if (!repo) { writeOplog([]); return { ok: true, removed: all.length }; }
  const target = normPath(repo);
  const kept = all.filter((e) => !samePath(e.repo, target));
  writeOplog(kept);
  return { ok: true, removed: all.length - kept.length };
}

// 供测试或管理接口读取的救援目录；不对外暴露文件内容。
export function wipRoot(): string { return path.join(atlasHome(), 'wip'); }
