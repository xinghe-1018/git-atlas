import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git, runGit, gitResult, type GitResult } from './exec.ts';
import { getGitDir, detectOperation, safeRef, requireString } from './repo.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { githubAuthConfigEnv } from './github-auth.ts';
import { gitProxyEnv } from './proxy.ts';
import { toRepoRelPath, assertRepoPath, absRepoPath } from './paths.ts';
import { fileExistsSync } from './repo-paths.ts';
import type {
  OpResult, RemoteInfo, BranchInfo, BranchesResult, TagInfo, StashEntry, ReflogEntry,
  ConflictFile, ConflictFileContent, RebasePlanCommit, WorktreeInfo, SubmoduleInfo,
  BisectState, BisectLogEntry, CleanPreview, OperationState,
} from '../../shared/types.ts';

// ---------- helpers ----------

/** 网络类操作的 git 环境：关闭交互提示，并在已登录 GitHub 时为 github.com 注入认证头（不落盘、不进日志）。 */
function netEnv(extra: Record<string, string> = {}): Record<string, string> {
  // 同时带上系统代理（Windows WinINET / 已有环境变量），否则从桌面启动的 git 可能直连失败。
  return { GIT_TERMINAL_PROMPT: '0', ...gitProxyEnv(), ...githubAuthConfigEnv(), ...extra };
}

function combineOutput(r: GitResult): string {
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  if (out && err) return out + '\n' + err;
  return out || err;
}

function joinOutputs(...parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join('\n');
}

function throwGit(r: GitResult, fallback = 'Git 命令执行失败'): never {
  throw new HttpError(422, firstLine(r.stderr || r.stdout || fallback), {
    code: 'GIT_FAILED',
    detail: (r.stderr || r.stdout || '').trim(),
    command: r.command,
  });
}

async function unmergedFiles(repo: string): Promise<string[]> {
  const r = await runGit(repo, ['diff', '--name-only', '--diff-filter=U', '-z'], { silent: true });
  if (r.code !== 0) return [];
  return r.stdout.split('\0').map((s) => s.trim()).filter(Boolean);
}

/** 当前仓库是否处于冲突状态：存在 unmerged 条目，或 rebase/cherry-pick/revert 因冲突停在半途。 */
export async function isConflicted(repo: string): Promise<boolean> {
  if ((await unmergedFiles(repo)).length > 0) return true;
  try {
    const gitDir = await getGitDir(repo);
    const op = await detectOperation(gitDir);
    return op !== null && (op.type === 'rebase' || op.type === 'cherry-pick' || op.type === 'revert');
  } catch {
    return false;
  }
}

export interface OpRunOptions {
  conflict?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  input?: string;
}

/** 运行可能冲突的操作：冲突返回 Ok(conflicted=true)，真正失败抛 422。 */
export async function runOp(repo: string, args: string[], opts: OpRunOptions = {}): Promise<OpResult> {
  const wasConflicted = opts.conflict ? await isConflicted(repo) : false;
  const r = await gitResult(repo, args, { env: opts.env, timeoutMs: opts.timeoutMs, input: opts.input });
  if (r.code === 0) return { ok: true, conflicted: false, output: combineOutput(r) };
  // 只有当本次调用新产生冲突时才视为“冲突成功”；仓库原本就停在冲突中时，失败必须如实抛出。
  if (opts.conflict && !wasConflicted && await isConflicted(repo)) {
    return { ok: true, conflicted: true, output: combineOutput(r) };
  }
  throwGit(r);
}

/** 仓库内相对路径统一为 posix 形式，拒绝绝对路径与 .. 穿越。 */
export function toPosixRelPath(input: unknown, field = 'path'): string {
  return toRepoRelPath(input, field);
}

function requireIndex(v: unknown, field = 'index', defaultIndex?: number): number {
  if (v === undefined || v === null || v === '') {
    if (defaultIndex !== undefined) return defaultIndex;
    throw badRequest(`缺少参数 ${field}`);
  }
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isInteger(n) || n < 0) throw badRequest(`无效的 ${field}：${String(v)}`);
  return n;
}

function optionalString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gb18030 = new TextDecoder('gb18030', { fatal: false, ignoreBOM: true });

/** 冲突内容解码：NUL 判二进制；非 UTF-8（如 GBK/GB18030 中文文件）按 GB18030 超集解码，不再误判 binary。 */
function decodeConflictBuffer(buf: Buffer): { text: string | null; binary: boolean } {
  for (let i = 0; i < Math.min(buf.length, 8000); i++) if (buf[i] === 0) return { text: null, binary: true };
  try {
    return { text: utf8Strict.decode(buf), binary: false };
  } catch {
    // GBK/GB18030 编码的中文文本：按超集解码（非法序列用替换字符保留可见内容）。
    return { text: gb18030.decode(buf), binary: false };
  }
}

// ---------- branches ----------

export async function listBranches(repo: string): Promise<BranchesResult> {
  const fmt = '%(refname)%00%(refname:short)%00%(objectname)%00%(objectname:short)%00%(HEAD)%00%(symref)%00%(upstream:short)%00%(upstream:track)%00%(subject)%00%(committerdate:iso-strict)%00%(authorname)%1e';
  const out = await git(repo, ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes']);
  const local: BranchInfo[] = [];
  const remote: BranchInfo[] = [];

  for (const rec of out.split('\x1e')) {
    const clean = rec.replace(/^[\r\n]+/, '');
    if (!clean.trim()) continue;
    const f = clean.split('\0');
    if (f.length < 11) continue;
    const [refname, short, sha, shortSha, headMark, symref, upstreamShort, track, subject, date, author] = f;
    if (symref && symref.trim() !== '') continue; // origin/HEAD 符号引用
    const isRemote = refname.startsWith('refs/remotes/');
    if (isRemote) {
      const slash = short.indexOf('/');
      const remoteName = slash > 0 ? short.slice(0, slash) : undefined;
      const name = short;
      remote.push({
        name, fullName: refname, isRemote: true, remote: remoteName,
        sha, shortSha, current: false, upstream: null, ahead: 0, behind: 0,
        subject: subject || '', date: date || '', author: author || '',
      });
    } else {
      const up = (upstreamShort || '').trim();
      const tr = (track || '').trim();
      const aheadM = /ahead (\d+)/.exec(tr);
      const behindM = /behind (\d+)/.exec(tr);
      const gone = /\bgone\b/.test(tr);
      local.push({
        name: short, fullName: refname, isRemote: false,
        sha, shortSha, current: headMark === '*',
        upstream: up || null,
        ahead: aheadM ? Number(aheadM[1]) : 0,
        behind: behindM ? Number(behindM[1]) : 0,
        ...(gone ? { gone: true } : {}),
        subject: subject || '', date: date || '', author: author || '',
      });
    }
  }

  const headRes = await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true });
  const headSha = headRes.code === 0 ? headRes.stdout.trim() || null : null;
  const currentBranch = local.find((b) => b.current)?.name ?? null;
  const detached = currentBranch === null && headSha !== null;
  return { local, remote, current: currentBranch, detached, headSha };
}

export async function createBranch(repo: string, input: { name?: unknown; startPoint?: unknown; checkout?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  const start = optionalString(input.startPoint);
  const args = input.checkout ? ['switch', '-c', name] : ['branch', name];
  if (start) args.push(safeRef(start, 'startPoint'));
  return runOp(repo, args);
}

export async function checkoutBranch(repo: string, input: { name?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  const localRef = await runGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], { silent: true });
  if (localRef.code === 0) return runOp(repo, ['switch', name]);
  if (/^[0-9a-fA-F]{4,64}$/.test(name)) return runOp(repo, ['switch', '--detach', name]);
  const tracked = await gitResult(repo, ['switch', '--track', name]);
  if (tracked.code === 0) return { ok: true, conflicted: false, output: combineOutput(tracked) };
  const rev = await runGit(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`], { silent: true });
  if (rev.code === 0) return runOp(repo, ['switch', '--detach', name]);
  throwGit(tracked, '切换分支失败');
}

export async function deleteBranch(repo: string, input: { name?: unknown; force?: unknown; remote?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  if (input.remote) {
    const slash = name.indexOf('/');
    if (slash <= 0 || slash === name.length - 1) throw badRequest('删除远程分支需要 name 为 <remote>/<branch> 形式');
    const remoteName = safeRef(name.slice(0, slash), 'name');
    const branchName = safeRef(name.slice(slash + 1), 'name');
    return runOp(repo, ['push', remoteName, '--delete', branchName], { timeoutMs: 120_000, env: netEnv() });
  }
  return runOp(repo, ['branch', input.force ? '-D' : '-d', name]);
}

export async function renameBranch(repo: string, input: { oldName?: unknown; newName?: unknown; force?: unknown }): Promise<OpResult> {
  const oldName = safeRef(input.oldName, 'oldName');
  const newName = safeRef(input.newName, 'newName');
  return runOp(repo, ['branch', input.force ? '-M' : '-m', oldName, newName]);
}

export async function mergeBranch(repo: string, input: { branch?: unknown; noFf?: unknown; squash?: unknown; message?: unknown }): Promise<OpResult> {
  const branch = safeRef(input.branch, 'branch');
  const args = ['merge'];
  if (input.noFf) args.push('--no-ff');
  if (input.squash) args.push('--squash');
  if (typeof input.message === 'string' && input.message.trim() !== '') args.push('-m', input.message);
  else args.push('--no-edit');
  args.push('--', branch);
  return runOp(repo, args, { conflict: true });
}

export async function rebaseBranch(repo: string, input: { onto?: unknown }): Promise<OpResult> {
  const onto = safeRef(input.onto, 'onto');
  return runOp(repo, ['rebase', onto], {
    conflict: true,
    env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
  });
}

export async function cherryPick(repo: string, input: { sha?: unknown; noCommit?: unknown }): Promise<OpResult> {
  const sha = safeRef(input.sha, 'sha');
  const args = ['cherry-pick'];
  if (input.noCommit) args.push('--no-commit');
  args.push(sha);
  return runOp(repo, args, { conflict: true, env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } });
}

export async function resetBranch(repo: string, input: { sha?: unknown; mode?: unknown }): Promise<OpResult> {
  const sha = safeRef(input.sha, 'sha');
  const mode = String(input.mode ?? '');
  if (!['soft', 'mixed', 'hard'].includes(mode)) throw badRequest('mode 必须是 soft / mixed / hard');
  return runOp(repo, ['reset', `--${mode}`, sha]);
}

export async function revertCommit(repo: string, input: { sha?: unknown; noCommit?: unknown }): Promise<OpResult> {
  const sha = safeRef(input.sha, 'sha');
  const args = ['revert', '--no-edit'];
  if (input.noCommit) args.push('--no-commit');
  args.push(sha);
  return runOp(repo, args, { conflict: true, env: { GIT_EDITOR: 'true' } });
}

export type OperationAction = 'continue' | 'abort' | 'skip';

const REBASE_STATE_DIR = 'git-atlas-rebase';

async function cleanupRebaseState(repo: string): Promise<void> {
  try {
    const gitDir = await getGitDir(repo);
    await fsp.rm(path.join(gitDir, REBASE_STATE_DIR), { recursive: true, force: true });
  } catch { /* ignore */ }
}

/** 交互式 rebase 冲突后继续/跳过时沿用持久化的编辑器脚本，避免 reword/squash 自定义消息在 continue 时丢失。 */
async function rebaseStateEnv(gitDir: string): Promise<Record<string, string>> {
  const dir = path.join(gitDir, REBASE_STATE_DIR);
  const statePath = path.join(dir, 'state.json');
  if (!fileExistsSync(statePath)) return { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
  const nodeBin = process.execPath.replace(/\\/g, '/');
  const toPosix = (p: string) => p.replace(/\\/g, '/');
  const editorCmd = (script: string) => `"${nodeBin}" "${toPosix(script)}"`;
  return {
    GIT_EDITOR: editorCmd(path.join(dir, 'message-editor.mjs')),
    GIT_SEQUENCE_EDITOR: editorCmd(path.join(dir, 'sequence-editor.mjs')),
    GIT_ATLAS_REBASE_STATE: toPosix(statePath),
  };
}

export async function controlOperation(repo: string, action: OperationAction): Promise<OpResult> {
  const gitDir = await getGitDir(repo);
  const op: OperationState | null = await detectOperation(gitDir);
  if (!op) throw badRequest('当前没有进行中的 Git 操作');
  const env = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
  const rebaseEnv = op.type === 'rebase' ? await rebaseStateEnv(gitDir) : env;

  if (action === 'abort') {
    if (op.type === 'rebase') {
      const result = await runOp(repo, ['rebase', '--abort']);
      await cleanupRebaseState(repo);
      return result;
    }
    if (op.type === 'merge') return runOp(repo, ['merge', '--abort']);
    if (op.type === 'cherry-pick') return runOp(repo, ['cherry-pick', '--abort']);
    if (op.type === 'revert') return runOp(repo, ['revert', '--abort']);
    if (op.type === 'am') return runOp(repo, ['am', '--abort']);
  }
  if (action === 'skip') {
    if (op.type === 'rebase') {
      const result = await runOp(repo, ['rebase', '--skip'], { conflict: true, env: rebaseEnv });
      if (!result.conflicted) await cleanupRebaseState(repo);
      return result;
    }
    if (op.type === 'cherry-pick') return runOp(repo, ['cherry-pick', '--skip'], { conflict: true, env });
    if (op.type === 'revert') return runOp(repo, ['revert', '--skip'], { conflict: true, env });
    throw badRequest(`${op.label} 不支持跳过（skip）`);
  }
  // continue
  if (op.type === 'rebase') {
    const result = await runOp(repo, ['rebase', '--continue'], { conflict: true, env: rebaseEnv });
    if (!result.conflicted) await cleanupRebaseState(repo);
    return result;
  }
  // --cleanup=strip：解决冲突后 MERGE_MSG 里残留的 “# Conflicts:” 注释行必须清掉。
  if (op.type === 'merge') return runOp(repo, ['commit', '--no-edit', '--cleanup=strip'], { conflict: true });
  if (op.type === 'cherry-pick') return runOp(repo, ['cherry-pick', '--continue'], { conflict: true, env });
  if (op.type === 'revert') return runOp(repo, ['revert', '--continue'], { conflict: true, env });
  if (op.type === 'am') return runOp(repo, ['am', '--continue'], { conflict: true, env });
  throw badRequest('未知的操作类型');
}

// ---------- remotes ----------

function parseRemotes(out: string): RemoteInfo[] {
  const map = new Map<string, RemoteInfo>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\S+)\t(.+?) \((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const [, name, url, kind] = m;
    let info = map.get(name);
    if (!info) { info = { name, fetchUrl: '', pushUrl: '' }; map.set(name, info); }
    if (kind === 'fetch') info.fetchUrl = url; else info.pushUrl = url;
  }
  return [...map.values()];
}

export async function listRemotes(repo: string): Promise<{ remotes: RemoteInfo[] }> {
  const out = await git(repo, ['remote', '-v']);
  return { remotes: parseRemotes(out) };
}

export async function addRemote(repo: string, input: { name?: unknown; url?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  const url = safeRef(input.url, 'url');
  return runOp(repo, ['remote', 'add', name, url]);
}

export async function removeRemote(repo: string, input: { name?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  return runOp(repo, ['remote', 'remove', name]);
}

export async function renameRemote(repo: string, input: { oldName?: unknown; newName?: unknown }): Promise<OpResult> {
  const oldName = safeRef(input.oldName, 'oldName');
  const newName = safeRef(input.newName, 'newName');
  return runOp(repo, ['remote', 'rename', oldName, newName]);
}

export async function setRemoteUrl(repo: string, input: { name?: unknown; url?: unknown; push?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  const url = safeRef(input.url, 'url');
  const args = ['remote', 'set-url'];
  if (input.push) args.push('--push');
  args.push(name, url);
  return runOp(repo, args);
}

export async function fetchRemote(repo: string, input: { remote?: unknown; prune?: unknown }): Promise<OpResult> {
  const remote = optionalString(input.remote);
  const prune = input.prune === undefined ? true : Boolean(input.prune);
  const args = ['fetch'];
  if (remote) {
    if (prune) args.push('--prune');
    args.push(safeRef(remote, 'remote'));
  } else {
    args.push('--all');
    if (prune) args.push('--prune');
  }
  return runOp(repo, args, { timeoutMs: 120_000, env: netEnv() });
}

export async function pullRemote(repo: string, input: { remote?: unknown; branch?: unknown; mode?: unknown; autostash?: unknown }): Promise<OpResult> {
  const mode = String(input.mode ?? '');
  if (!['ff-only', 'merge', 'rebase'].includes(mode)) throw badRequest('mode 必须是 ff-only / merge / rebase');
  let remote = optionalString(input.remote);
  let branch = optionalString(input.branch);
  if (branch) branch = safeRef(branch, 'branch');
  if (remote) remote = safeRef(remote, 'remote');
  if (branch && !remote) {
    let inferred = 'origin';
    const cur = await runGit(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], { silent: true });
    if (cur.code === 0 && cur.stdout.trim()) {
      const up = await runGit(repo, ['config', '--get', `branch.${cur.stdout.trim()}.remote`], { silent: true });
      if (up.code === 0 && up.stdout.trim()) inferred = up.stdout.trim();
    }
    remote = safeRef(inferred, 'remote');
  }
  const args = ['pull'];
  if (input.autostash) args.push('--autostash');
  if (mode === 'ff-only') args.push('--ff-only');
  else if (mode === 'merge') args.push('--no-rebase', '--no-edit');
  else args.push('--rebase');
  if (remote) args.push(remote);
  if (branch) args.push(branch);
  return runOp(repo, args, {
    conflict: true,
    timeoutMs: 120_000,
    env: netEnv({ GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' }),
  });
}

export async function pushRemote(repo: string, input: { remote?: unknown; branch?: unknown; setUpstream?: unknown; forceWithLease?: unknown; tags?: unknown; delete?: unknown }): Promise<OpResult> {
  let remote = optionalString(input.remote);
  let branch = optionalString(input.branch);
  if (remote) remote = safeRef(remote, 'remote');
  if (branch) branch = safeRef(branch, 'branch');
  const args = ['push'];
  if (input.setUpstream) args.push('--set-upstream');
  if (input.forceWithLease) args.push('--force-with-lease');
  if (input.tags) args.push('--tags');
  if (input.delete) {
    if (!branch) throw badRequest('删除远程分支需要 branch 参数');
    remote = remote || 'origin';
    args.push(remote, '--delete', branch);
  } else if (branch) {
    if (!remote) remote = 'origin';
    args.push(remote, branch);
  } else if (remote) {
    args.push(remote);
  }
  return runOp(repo, args, { timeoutMs: 120_000, env: netEnv() });
}

// ---------- tags ----------

export async function listTags(repo: string): Promise<{ tags: TagInfo[] }> {
  // 附注标签的 objectname 是标签对象本身；用 peeled（*）字段指向真正的提交，界面显示与复制才有意义。
  const fmt = '%(refname:short)%00%(objectname)%00%(objectname:short)%00%(*objectname)%00%(*objectname:short)%00%(objecttype)%00%(contents:subject)%00%(taggername)%00%(creatordate:iso-strict)%00%(subject)%1e';
  const out = await git(repo, ['for-each-ref', `--format=${fmt}`, 'refs/tags']);
  const tags: TagInfo[] = [];
  for (const rec of out.split('\x1e')) {
    const clean = rec.replace(/^[\r\n]+/, '');
    if (!clean.trim()) continue;
    const f = clean.split('\0');
    if (f.length < 8) continue;
    const [name, objectSha, objectShort, peeledSha, peeledShort, objecttype, contentsSubject, taggername, date, subject] = f;
    const sha = peeledSha || objectSha;
    const shortSha = peeledShort || objectShort;
    const annotated = objecttype === 'tag';
    tags.push({
      name, sha, shortSha, annotated,
      ...(annotated && contentsSubject ? { message: contentsSubject } : {}),
      ...(taggername ? { tagger: taggername } : {}),
      ...(date ? { date } : {}),
      ...(subject ? { subject } : {}),
    });
  }
  return { tags };
}

export async function createTag(repo: string, input: { name?: unknown; target?: unknown; message?: unknown; force?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  const target = optionalString(input.target);
  const args = ['tag'];
  if (input.force) args.push('-f');
  if (typeof input.message === 'string' && input.message !== '') args.push('-a', '-m', input.message);
  args.push(name);
  if (target) args.push(safeRef(target, 'target'));
  return runOp(repo, args);
}

export async function deleteTag(repo: string, input: { name?: unknown; remoteName?: unknown }): Promise<OpResult> {
  const name = safeRef(input.name, 'name');
  const local = await runOp(repo, ['tag', '-d', name]);
  let output = local.output;
  const remoteName = optionalString(input.remoteName);
  if (remoteName) {
    const remote = safeRef(remoteName, 'remoteName');
    const remoteRes = await runOp(repo, ['push', remote, '--delete', `refs/tags/${name}`], {
      timeoutMs: 120_000,
      env: netEnv(),
    });
    output = joinOutputs(output, remoteRes.output);
  }
  return { ok: true, conflicted: false, output };
}

export async function pushTag(repo: string, input: { remote?: unknown; name?: unknown }): Promise<OpResult> {
  const remote = safeRef(input.remote, 'remote');
  const name = optionalString(input.name);
  const args = ['push', remote];
  if (name) args.push(`refs/tags/${safeRef(name, 'name')}`);
  else args.push('--tags');
  return runOp(repo, args, { timeoutMs: 120_000, env: netEnv() });
}

// ---------- stash ----------

export async function listStashes(repo: string): Promise<{ stashes: StashEntry[] }> {
  const fmt = '%gd%x00%H%x00%gs%x00%cI%x1e';
  const out = await git(repo, ['stash', 'list', `--format=${fmt}`]);
  const stashes: StashEntry[] = [];
  for (const rec of out.split('\x1e')) {
    const clean = rec.replace(/^[\r\n]+/, '');
    if (!clean.trim()) continue;
    const f = clean.split('\0');
    if (f.length < 4) continue;
    const [ref, sha, gs, date] = f;
    const idxM = /@\{(\d+)\}/.exec(ref);
    const index = idxM ? Number(idxM[1]) : stashes.length;
    let branch: string | null = null;
    let message = gs;
    const m = /^(?:WIP on|On) ([^:]+):\s?(.*)$/s.exec(gs);
    if (m) {
      branch = m[1].trim();
      message = m[2].trim();
    }
    stashes.push({ index, ref, sha, message, branch, date: date || '' });
  }
  return { stashes };
}

export async function stashPush(repo: string, input: { message?: unknown; includeUntracked?: unknown; stagedOnly?: unknown }): Promise<OpResult> {
  const args = ['stash', 'push'];
  if (input.includeUntracked) args.push('-u');
  if (input.stagedOnly) args.push('--staged');
  if (typeof input.message === 'string' && input.message.trim() !== '') args.push('-m', input.message);
  return runOp(repo, args);
}

export async function stashApply(repo: string, input: { index?: unknown; pop?: unknown }): Promise<OpResult> {
  const index = requireIndex(input.index, 'index');
  return runOp(repo, ['stash', input.pop ? 'pop' : 'apply', `stash@{${index}}`], { conflict: true });
}

export async function stashDrop(repo: string, input: { index?: unknown }): Promise<OpResult> {
  const index = requireIndex(input.index, 'index');
  return runOp(repo, ['stash', 'drop', `stash@{${index}}`]);
}

export async function stashShow(repo: string, input: { index?: unknown }): Promise<{ unified: string; binary: boolean }> {
  const index = requireIndex(input.index, 'index', 0);
  const out = await git(repo, ['stash', 'show', '-p', `stash@{${index}}`]);
  const binary = /^Binary files .* differ$/m.test(out) || /^GIT binary patch$/m.test(out);
  return { unified: out, binary };
}

// ---------- conflicts ----------

export async function listConflicts(repo: string): Promise<{ files: ConflictFile[]; operation: OperationState | null }> {
  const gitDir = await getGitDir(repo);
  const [files, operation] = await Promise.all([unmergedFiles(repo), detectOperation(gitDir)]);
  return { files: files.map((p) => ({ path: p })), operation };
}

async function readStage(repo: string, stage: 1 | 2 | 3, relPath: string): Promise<{ exists: boolean; text: string | null; binary: boolean }> {
  const r = await runGit(repo, ['show', `:${stage}:${relPath}`], { silent: true, rawStdout: true });
  if (r.code !== 0) return { exists: false, text: null, binary: false };
  const decoded = decodeConflictBuffer(r.stdoutBuffer ?? Buffer.from(r.stdout, 'utf8'));
  return { exists: true, text: decoded.text, binary: decoded.binary };
}

export async function conflictFile(repo: string, pathInput: unknown): Promise<ConflictFileContent> {
  const rel = toPosixRelPath(pathInput, 'path');
  // 只允许读取当前真正处于 unmerged 状态的文件，避免变成任意工作树文件读取接口。
  const conflicts = await unmergedFiles(repo);
  if (!conflicts.includes(rel)) throw new HttpError(404, `文件当前没有冲突：${rel}`, { code: 'NOT_CONFLICTED' });
  await assertRepoPath(repo, rel);
  const [base, ours, theirs] = await Promise.all([
    readStage(repo, 1, rel),
    readStage(repo, 2, rel),
    readStage(repo, 3, rel),
  ]);
  let worktree: string | null = null;
  let worktreeBinary = false;
  try {
    const buf = await fsp.readFile(absRepoPath(repo, rel));
    const decoded = decodeConflictBuffer(buf);
    if (decoded.binary) worktreeBinary = true; else worktree = decoded.text;
  } catch { /* 文件不存在 */ }
  const binary = base.binary || ours.binary || theirs.binary || worktreeBinary;
  return {
    path: rel,
    base: binary ? null : base.text,
    ours: binary ? null : ours.text,
    theirs: binary ? null : theirs.text,
    worktree: binary ? null : worktree,
    binary,
    hasBase: base.exists,
    hasOurs: ours.exists,
    hasTheirs: theirs.exists,
  };
}

async function writeRepoFile(repo: string, relPosix: string, content: string): Promise<void> {
  await assertRepoPath(repo, relPosix);
  const abs = absRepoPath(repo, relPosix);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  // 再次确认目标不是指向仓库外的符号链接（mkdir 后父目录已存在）。
  await assertRepoPath(repo, relPosix);
  await fsp.writeFile(abs, content, 'utf8');
}

export async function resolveConflict(repo: string, input: { path?: unknown; strategy?: unknown; content?: unknown }): Promise<OpResult> {
  const rel = toPosixRelPath(input.path, 'path');
  const conflicts = await unmergedFiles(repo);
  if (!conflicts.includes(rel)) throw badRequest(`文件当前没有冲突：${rel}`);
  await assertRepoPath(repo, rel);
  const strategy = String(input.strategy ?? '');
  if (!['ours', 'theirs', 'both', 'content'].includes(strategy)) {
    throw badRequest('strategy 必须是 ours / theirs / both / content');
  }
  if (strategy === 'ours' || strategy === 'theirs') {
    const r1 = await runOp(repo, ['checkout', `--${strategy}`, '--', rel]);
    const r2 = await runOp(repo, ['add', '--', rel]);
    return { ok: true, conflicted: false, output: joinOutputs(r1.output, r2.output) };
  }
  if (strategy === 'both') {
    const cf = await conflictFile(repo, rel);
    if (cf.binary) throw badRequest('二进制冲突不支持 both 策略');
    if (cf.ours === null && cf.theirs === null) throw badRequest('无法读取冲突双方的文本内容');
    let merged: string;
    if (cf.ours === null) merged = cf.theirs!;
    else if (cf.theirs === null) merged = cf.ours;
    else {
      // 保留两边改动，但不重复共同的前缀/后缀行（朴素 ours + '\n' + theirs 会整段重复）。
      const a = cf.ours.replace(/\n$/, '').split('\n');
      const b = cf.theirs.replace(/\n$/, '').split('\n');
      let prefix = 0;
      while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
      let suffix = 0;
      while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
      const midA = a.slice(prefix, a.length - suffix).join('\n');
      const midB = b.slice(prefix, b.length - suffix).join('\n');
      const parts = [a.slice(0, prefix).join('\n'), midA, midB, a.slice(a.length - suffix).join('\n')].filter((p) => p !== '');
      // 两个改动块之间保留空行分隔，避免拼接后两行黏在一起难以辨认。
      merged = parts.join('\n\n') + (mergedEndsWithNewline(cf.ours, cf.theirs) ? '\n' : '');
    }
    await writeRepoFile(repo, rel, merged);
    const r = await runOp(repo, ['add', '--', rel]);
    return { ok: true, conflicted: false, output: r.output };
  }
  if (typeof input.content !== 'string') throw badRequest('content 策略需要提供 content 文本');
  await writeRepoFile(repo, rel, input.content);
  const r = await runOp(repo, ['add', '--', rel]);
  return { ok: true, conflicted: false, output: r.output };
}

export async function markResolved(repo: string, input: { path?: unknown }): Promise<OpResult> {
  const rel = toPosixRelPath(input.path, 'path');
  const conflicts = await unmergedFiles(repo);
  if (!conflicts.includes(rel)) throw badRequest(`文件当前没有冲突：${rel}`);
  await assertRepoPath(repo, rel);
  return runOp(repo, ['add', '--', rel]);
}

function mergedEndsWithNewline(ours: string, theirs: string): boolean {
  return ours.endsWith('\n') || theirs.endsWith('\n');
}

// ---------- advanced: interactive rebase ----------

function planCommitMessage(c: RebasePlanCommit): string {
  const subj = c.subject || '';
  const body = (c.body || '').trim();
  return body ? `${subj}\n\n${body}` : subj;
}

/** 没有显式给 base 时自动推导交互式 rebase 的基线：优先上游分叉点（且不等于 HEAD），其次 main / master。 */
async function autoRebaseBase(repo: string): Promise<string> {
  const headRes = await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true });
  if (headRes.code !== 0) throw badRequest('当前仓库还没有任何提交，无法 rebase');
  const headSha = headRes.stdout.trim();
  const upRes = await runGit(repo, ['rev-parse', '--verify', '-q', '@{u}'], { silent: true });
  const candidates: string[] = [];
  if (upRes.code === 0) candidates.push(upRes.stdout.trim());
  for (const name of ['main', 'master', 'origin/main', 'origin/master']) candidates.push(name);
  for (const cand of candidates) {
    const mb = await runGit(repo, ['merge-base', 'HEAD', cand], { silent: true });
    if (mb.code !== 0) continue;
    const base = mb.stdout.trim();
    if (base && base !== headSha) return base;
  }
  if (upRes.code === 0) {
    throw badRequest('当前分支没有领先于上游的本地提交');
  }
  throw badRequest('无法自动推导 rebase 基线（没有上游分支，也没有 main / master），请手动填写基线');
}

export async function rebasePlan(repo: string, baseInput: unknown): Promise<{ base: string; commits: RebasePlanCommit[] }> {
  const rawBase = typeof baseInput === 'string' ? baseInput.trim() : '';
  const base = rawBase ? safeRef(rawBase, 'base') : await autoRebaseBase(repo);
  const fmt = '%H%x00%h%x00%s%x00%b%x00%an%x00%aI%x1e';
  const out = await git(repo, ['log', '--reverse', '--topo-order', `--format=${fmt}`, `${base}..HEAD`]);
  const commits: RebasePlanCommit[] = [];
  for (const rec of out.split('\x1e')) {
    const clean = rec.replace(/^[\r\n]+/, '');
    if (!clean.trim()) continue;
    const f = clean.split('\0');
    if (f.length < 6) continue;
    const [sha, shortSha, subject, body, author, date] = f;
    commits.push({ sha, shortSha, subject: subject || '', body: (body || '').trim(), author: author || '', date: date || '' });
  }
  return { base, commits };
}

const SEQUENCE_EDITOR_SOURCE = [
  "import fs from 'node:fs';",
  "const statePath = process.env.GIT_ATLAS_REBASE_STATE;",
  "if (!statePath) process.exit(1);",
  "const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));",
  "fs.writeFileSync(process.argv[2], state.todo, 'utf8');",
  '',
].join('\n');

const MESSAGE_EDITOR_SOURCE = [
  "import fs from 'node:fs';",
  "const statePath = process.env.GIT_ATLAS_REBASE_STATE;",
  "if (!statePath) process.exit(1);",
  "const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));",
  "const events = Array.isArray(state.events) ? state.events : [];",
  "const file = process.argv[2];",
  "let cur = '';",
  "try { cur = fs.readFileSync(file, 'utf8'); } catch {}",
  "const norm = (s) => s.replace(/\\r\\n/g, '\\n').trim();",
  "const stripComments = (s) => s.replace(/\\r\\n/g, '\\n').split('\\n').filter((line) => !line.startsWith('#')).join('\\n').trim();",
  "const curN = stripComments(cur);",
  "const curLines = curN.split('\\n');",
  "function matches(ev) {",
  "  const orig = stripComments(ev.orig || '');",
  "  if (!orig) return true;",
  "  if (curN === orig) return true;",
  "  // squash: git's editor buffer contains the combined messages; require every original line.",
  "  return orig.split('\\n').every((line) => curLines.includes(line));",
  "}",
  "let idx = -1;",
  "for (let i = 0; i < events.length; i++) {",
  "  if (events[i].used) continue;",
  "  if (matches(events[i])) { idx = i; break; }",
  "}",
  "// No unconsumed event matches this message (e.g. rebase --continue for a plain pick): keep git's message.",
  "if (idx < 0) process.exit(0);",
  "const ev = events[idx];",
  "events[idx].used = true;",
  "try { fs.writeFileSync(statePath, JSON.stringify(state), 'utf8'); } catch {}",
  "if (typeof ev.message === 'string') {",
  "  const msg = ev.message.replace(/\\r\\n/g, '\\n').replace(/\\n*$/, '\\n');",
  "  fs.writeFileSync(file, msg, 'utf8');",
  "}",
  '',
].join('\n');

export async function rebaseInteractive(repo: string, input: { base?: unknown; steps?: unknown }): Promise<OpResult> {
  if (!Array.isArray(input.steps) || input.steps.length === 0) throw badRequest('steps 不能为空');
  const plan = await rebasePlan(repo, input.base);
  const base = plan.base;
  const byFull = new Map<string, RebasePlanCommit>();
  for (const c of plan.commits) byFull.set(c.sha, c);

  const allowed = new Set(['pick', 'reword', 'squash', 'fixup', 'drop']);
  interface ResolvedStep {
    action: 'pick' | 'reword' | 'squash' | 'fixup' | 'drop';
    commit: RebasePlanCommit;
    message?: string;
  }
  const resolved: ResolvedStep[] = [];
  for (const raw of input.steps as Array<Record<string, unknown>>) {
    const action = String(raw?.action ?? '');
    if (!allowed.has(action)) throw badRequest(`无效的 rebase 步骤 action：${action}`);
    const shaIn = safeRef(raw?.sha, 'sha');
    let commit = byFull.get(shaIn);
    if (!commit) {
      const matches = plan.commits.filter((c) => c.sha.startsWith(shaIn));
      if (matches.length > 1) throw badRequest(`提交 ${shaIn} 不唯一`);
      if (matches.length === 1) commit = matches[0];
    }
    if (!commit) throw badRequest(`提交 ${shaIn} 不在 ${base}..HEAD 范围内`);
    const message = typeof raw?.message === 'string' ? raw.message : undefined;
    resolved.push({ action: action as ResolvedStep['action'], commit, message });
  }

  const todoLines: string[] = [];
  const events: Array<{ orig: string; message: string; used?: boolean }> = [];
  let currentMsg: string | null = null;
  for (const st of resolved) {
    const subjectOneLine = (st.commit.subject || '').replace(/[\r\n]+/g, ' ').trim();
    const origMsg = planCommitMessage(st.commit);
    todoLines.push(`${st.action} ${st.commit.sha} ${subjectOneLine}`);
    if (st.action === 'pick') {
      currentMsg = origMsg;
    } else if (st.action === 'reword') {
      const msg = st.message !== undefined ? st.message : origMsg;
      currentMsg = msg;
      events.push({ orig: origMsg, message: msg });
    } else if (st.action === 'squash') {
      let msg: string;
      if (st.message !== undefined) msg = st.message;
      else if (currentMsg !== null) msg = currentMsg.replace(/\n*$/, '') + '\n\n' + origMsg;
      else msg = origMsg;
      currentMsg = msg;
      events.push({ orig: origMsg, message: msg });
    }
    // fixup: git 不打开编辑器，沿用当前提交消息
  }

  // 计划持久化在 .git/git-atlas-rebase：冲突后 continue/skip 仍能读取自定义 reword/squash 消息与计数器，
  // 直到 rebase 完成或 abort 时才清理（见 controlOperation / cleanupRebaseState）。
  const gitDir = await getGitDir(repo);
  const tmpDir = path.join(gitDir, REBASE_STATE_DIR);
  await fsp.rm(tmpDir, { recursive: true, force: true });
  await fsp.mkdir(tmpDir, { recursive: true });
  try {
    const seqScript = path.join(tmpDir, 'sequence-editor.mjs');
    const msgScript = path.join(tmpDir, 'message-editor.mjs');
    const statePath = path.join(tmpDir, 'state.json');
    await fsp.writeFile(seqScript, SEQUENCE_EDITOR_SOURCE, 'utf8');
    await fsp.writeFile(msgScript, MESSAGE_EDITOR_SOURCE, 'utf8');
    await fsp.writeFile(statePath, JSON.stringify({ todo: todoLines.join('\n') + '\n', events }), 'utf8');

    const nodeBin = process.execPath.replace(/\\/g, '/');
    const toPosix = (p: string) => p.replace(/\\/g, '/');
    const editorCmd = (script: string) => `"${nodeBin}" "${toPosix(script)}"`;
    const env = {
      GIT_SEQUENCE_EDITOR: editorCmd(seqScript),
      GIT_EDITOR: editorCmd(msgScript),
      GIT_ATLAS_REBASE_STATE: toPosix(statePath),
    };
    const result = await runOp(repo, ['rebase', '-i', base], { conflict: true, env, timeoutMs: 120_000 });
    if (!result.conflicted) await cleanupRebaseState(repo);
    return result;
  } catch (err) {
    // 真正失败（非冲突）时不留半截计划；冲突由 runOp 返回 conflicted=true，不会走到这里。
    await cleanupRebaseState(repo);
    throw err;
  }
}

// ---------- advanced: worktrees ----------

export async function listWorktrees(repo: string): Promise<{ worktrees: WorktreeInfo[] }> {
  const out = await git(repo, ['worktree', 'list', '--porcelain']);
  const blocks = out.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean);
  const worktrees: WorktreeInfo[] = [];
  blocks.forEach((block, idx) => {
    const info: WorktreeInfo = {
      path: '', head: '', shortHead: '', branch: null, detached: false,
      bare: false, locked: false, prunable: false, isMain: idx === 0,
    };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) info.path = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) {
        info.head = line.slice('HEAD '.length).trim();
        info.shortHead = info.head.slice(0, 7);
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        info.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'detached') info.detached = true;
      else if (line === 'bare') info.bare = true;
      else if (line === 'locked' || line.startsWith('locked ')) info.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) info.prunable = true;
    }
    if (info.path) worktrees.push(info);
  });
  return { worktrees };
}

function resolveWorktreePath(repo: string, input: unknown): string {
  const raw = requireString(input, 'path');
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repo, raw);
}

export async function addWorktree(repo: string, input: { path?: unknown; branch?: unknown; newBranch?: unknown; commitish?: unknown }): Promise<OpResult> {
  const target = resolveWorktreePath(repo, input.path);
  const branch = optionalString(input.branch);
  const newBranch = optionalString(input.newBranch);
  const commitish = optionalString(input.commitish);
  const args = ['worktree', 'add'];
  if (newBranch) {
    args.push('-b', safeRef(newBranch, 'newBranch'), target);
    if (commitish) args.push(safeRef(commitish, 'commitish'));
  } else if (branch) {
    args.push(target, safeRef(branch, 'branch'));
  } else {
    args.push('--detach', target);
    if (commitish) args.push(safeRef(commitish, 'commitish'));
  }
  return runOp(repo, args, { timeoutMs: 120_000 });
}

export async function removeWorktree(repo: string, input: { path?: unknown; force?: unknown }): Promise<OpResult> {
  const target = resolveWorktreePath(repo, input.path);
  const args = ['worktree', 'remove'];
  if (input.force) args.push('--force');
  args.push(target);
  return runOp(repo, args);
}

export async function pruneWorktrees(repo: string): Promise<OpResult> {
  return runOp(repo, ['worktree', 'prune']);
}

// ---------- advanced: submodules ----------

export async function listSubmodules(repo: string): Promise<{ submodules: SubmoduleInfo[] }> {
  const [statusRes, cfgRes] = await Promise.all([
    runGit(repo, ['submodule', 'status', '--recursive'], { silent: true }),
    runGit(repo, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url|branch)$'], { silent: true }),
  ]);

  interface CfgEntry { name: string; path?: string; url?: string; branch?: string }
  const cfgMap = new Map<string, CfgEntry>();
  for (const line of cfgRes.stdout.split(/\r?\n/)) {
    const m = /^submodule\.(.+)\.(path|url|branch)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, name, key, value] = m;
    let entry = cfgMap.get(name);
    if (!entry) { entry = { name }; cfgMap.set(name, entry); }
    if (key === 'path') entry.path = value.trim().replace(/\\/g, '/');
    else if (key === 'url') entry.url = value.trim();
    else entry.branch = value.trim();
  }

  interface StatusEntry { flag: string; sha: string; path: string; describe: string }
  const statusMap = new Map<string, StatusEntry>();
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = /^([-+U ]?)([0-9a-fA-F]+)\s+(.+?)(?:\s+\(([^()]*)\))?$/.exec(line);
    if (!m) continue;
    const [, flag, sha, rawPath, describe] = m;
    const p = rawPath.replace(/\\/g, '/');
    statusMap.set(p, { flag: flag || ' ', sha, path: p, describe: describe || '' });
  }

  const submodules: SubmoduleInfo[] = [];
  const seen = new Set<string>();
  const pushEntry = (name: string, p: string, cfg?: CfgEntry, st?: StatusEntry) => {
    if (seen.has(p)) return;
    seen.add(p);
    submodules.push({
      name,
      path: p,
      url: cfg?.url ?? '',
      branch: cfg?.branch ?? null,
      configured: Boolean(cfg),
      status: st ? (st.flag || ' ') : ' ',
      sha: st ? st.sha : null,
      describe: st ? st.describe : '',
    });
  };
  for (const [p, st] of statusMap) {
    const cfg = [...cfgMap.values()].find((c) => c.path === p);
    pushEntry(cfg?.name ?? path.posix.basename(p), p, cfg, st);
  }
  for (const cfg of cfgMap.values()) {
    if (!cfg.path) continue;
    pushEntry(cfg.name, cfg.path, cfg, statusMap.get(cfg.path));
  }
  return { submodules };
}

export async function updateSubmodules(repo: string, input: { init?: unknown; recursive?: unknown; path?: unknown }): Promise<OpResult> {
  const args = ['submodule', 'update'];
  if (input.init) args.push('--init');
  if (input.recursive) args.push('--recursive');
  const p = optionalString(input.path);
  if (p) args.push('--', toPosixRelPath(p, 'path'));
  return runOp(repo, args, { timeoutMs: 120_000, env: netEnv() });
}

export async function syncSubmodules(repo: string, input: { recursive?: unknown }): Promise<OpResult> {
  const args = ['submodule', 'sync'];
  if (input.recursive) args.push('--recursive');
  return runOp(repo, args, { timeoutMs: 120_000, env: netEnv() });
}

export async function addSubmodule(repo: string, input: { url?: unknown; path?: unknown }): Promise<OpResult> {
  const url = safeRef(input.url, 'url');
  const rel = toPosixRelPath(input.path, 'path');
  return runOp(repo, ['submodule', 'add', url, rel], { timeoutMs: 120_000, env: netEnv() });
}

// ---------- advanced: bisect ----------

async function readTextIfExists(p: string): Promise<string | null> {
  try { return await fsp.readFile(p, 'utf8'); } catch { return null; }
}

export async function getBisectState(repo: string): Promise<BisectState> {
  const gitDir = await getGitDir(repo);
  const logRaw = await readTextIfExists(path.join(gitDir, 'BISECT_LOG'));
  if (logRaw === null) return { active: false, log: [] };

  const termsRaw = await readTextIfExists(path.join(gitDir, 'BISECT_TERMS'));
  const termLines = (termsRaw || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const badTerms = new Set<string>(['bad']);
  const goodTerms = new Set<string>(['good']);
  const skipTerms = new Set<string>(['skip']);
  if (termLines[0]) badTerms.add(termLines[0].toLowerCase());
  if (termLines[1]) goodTerms.add(termLines[1].toLowerCase());

  const log: BisectLogEntry[] = [];
  for (const line of logRaw.split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    const mk = (kind: BisectLogEntry['kind'], sha: string, subject: string): BisectLogEntry => ({
      sha, shortSha: sha ? sha.slice(0, 7) : '', subject, kind, raw,
    });
    if (/^git bisect start\b/.test(raw)) {
      const rest = raw.replace(/^git bisect start\s*/, '').trim();
      const tokens = rest ? rest.split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')) : [];
      const first = tokens.find((t) => /^[0-9a-fA-F]{4,64}$/.test(t)) ?? tokens[0] ?? '';
      log.push(mk('start', first, ''));
      continue;
    }
    const cmdM = /^git bisect (\S+)(?:\s+(.*))?$/.exec(raw);
    if (cmdM) {
      const term = cmdM[1].toLowerCase();
      const arg = (cmdM[2] || '').trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '') || '';
      if (term === 'reset') { log.push(mk('other', '', '')); continue; }
      if (badTerms.has(term)) log.push(mk('bad', arg, ''));
      else if (goodTerms.has(term)) log.push(mk('good', arg, ''));
      else if (skipTerms.has(term)) log.push(mk('skip', arg, ''));
      else log.push(mk('other', arg, ''));
      continue;
    }
    const commentM = /^#\s*([^:]+):\s*(.*)$/.exec(raw);
    if (commentM) {
      const label = commentM[1].trim().toLowerCase();
      const rest = commentM[2].trim();
      const bracket = /^\[([0-9a-fA-F]+)\]\s*(.*)$/.exec(rest);
      const sha = bracket ? bracket[1] : '';
      const subject = bracket ? bracket[2] : rest;
      if (label === 'first bad commit') log.push(mk('range', sha, subject));
      else if (badTerms.has(label)) log.push(mk('bad', sha, subject));
      else if (goodTerms.has(label)) log.push(mk('good', sha, subject));
      else if (skipTerms.has(label)) log.push(mk('skip', sha, subject));
      else log.push(mk('other', sha, subject));
      continue;
    }
    log.push(mk('other', '', ''));
  }

  const headRes = await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true });
  const currentSha = headRes.code === 0 ? headRes.stdout.trim() || undefined : undefined;
  let currentSubject: string | undefined;
  if (currentSha) {
    const subjRes = await runGit(repo, ['log', '-1', '--format=%s'], { silent: true });
    if (subjRes.code === 0) currentSubject = subjRes.stdout.trim();
  }
  const startRaw = (await readTextIfExists(path.join(gitDir, 'BISECT_START')))?.trim() || undefined;
  let startSha: string | undefined = startRaw;
  if (startRaw) {
    const resolved = await runGit(repo, ['rev-parse', '--verify', '-q', `${startRaw}^{commit}`], { silent: true });
    if (resolved.code === 0 && resolved.stdout.trim()) startSha = resolved.stdout.trim();
  }

  // 最后一个已知 bad 提交用于估算剩余提交数
  let badSha: string | undefined;
  for (const e of log) {
    if ((e.kind === 'bad' || e.kind === 'range') && /^[0-9a-fA-F]{4,64}$/.test(e.sha)) badSha = e.sha;
  }
  let remaining: number | undefined;
  if (currentSha && badSha) {
    const cnt = await runGit(repo, ['rev-list', '--count', `${currentSha}..${badSha}`], { silent: true });
    if (cnt.code === 0) {
      const n = Number(cnt.stdout.trim());
      if (Number.isFinite(n) && n >= 0) remaining = n;
    }
  }

  const goodSet = new Set<string>();
  const badSet = new Set<string>();
  for (const e of log) {
    if (e.kind === 'good' && e.sha) goodSet.add(e.sha);
    if (e.kind === 'bad' && e.sha) badSet.add(e.sha);
  }

  const state: BisectState = {
    active: true,
    ...(currentSha ? { currentSha } : {}),
    ...(currentSubject !== undefined ? { currentSubject } : {}),
    ...(startSha ? { startSha } : {}),
    log,
    ...(remaining !== undefined ? { remaining } : {}),
    steps: { good: goodSet.size, bad: badSet.size },
  };
  return state;
}

export async function startBisect(repo: string, input: { bad?: unknown; good?: unknown }): Promise<OpResult> {
  const bad = optionalString(input.bad);
  const badRef = bad ? safeRef(bad, 'bad') : undefined;
  let goods: string[] = [];
  if (Array.isArray(input.good)) {
    goods = input.good
      .filter((g) => g !== undefined && g !== null && String(g).trim() !== '')
      .map((g) => safeRef(g, 'good'));
  } else if (typeof input.good === 'string' && input.good.trim() !== '') {
    goods = input.good.trim().split(/[,\s]+/).filter(Boolean).map((g) => safeRef(g, 'good'));
  }
  const args = ['bisect', 'start'];
  if (badRef) {
    args.push(badRef);
    for (const g of goods) args.push(g);
  } else if (goods.length > 0) {
    args.push('HEAD');
    for (const g of goods) args.push(g);
  }
  return runOp(repo, args, { timeoutMs: 120_000 });
}

export async function markBisect(repo: string, input: { term?: unknown }): Promise<OpResult> {
  const term = requireString(input.term, 'term');
  if (!['good', 'bad', 'skip'].includes(term)) throw badRequest('term 必须是 good / bad / skip');
  return runOp(repo, ['bisect', term], { timeoutMs: 120_000 });
}

export async function resetBisect(repo: string): Promise<OpResult> {
  return runOp(repo, ['bisect', 'reset'], { timeoutMs: 120_000 });
}

// ---------- advanced: clean ----------

export async function cleanPreview(repo: string, includeIgnored = false): Promise<CleanPreview> {
  // 预览与执行使用同一组 flags：includeIgnored 时预览也必须列出被忽略的文件（-x）。
  const out = await git(repo, includeIgnored ? ['clean', '-ndx'] : ['clean', '-nd']);
  const files: string[] = [];
  const dirs: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const m = /^Would remove (.+)$/.exec(t);
    if (!m) continue;
    const p = m[1].trim().replace(/\\/g, '/');
    if (p.endsWith('/')) dirs.push(p.replace(/\/+$/, ''));
    else files.push(p);
  }
  return { files, dirs };
}

export async function cleanUntracked(repo: string, input: { includeIgnored?: unknown; paths?: unknown }): Promise<OpResult> {
  const args = ['clean', '-fd'];
  const includeIgnored = input.includeIgnored === true || input.includeIgnored === 'true' || input.includeIgnored === '1' || input.includeIgnored === 1;
  if (includeIgnored) args.push('-x');
  if (input.paths !== undefined && input.paths !== null) {
    if (!Array.isArray(input.paths)) throw badRequest('paths 必须是数组');
    const paths = input.paths.map((p) => toPosixRelPath(p, 'path'));
    if (paths.length > 0) {
      // 只允许清理预览里确实会删除的路径，避免执行范围与用户确认的预览不一致。
      const preview = await cleanPreview(repo, includeIgnored);
      const removable = [...preview.files, ...preview.dirs];
      for (const p of paths) {
        const covered = removable.some((item) => p === item || p.startsWith(item + '/'));
        if (!covered) throw badRequest(`路径不在可清理的预览列表中：${p}`);
      }
      args.push('--', ...paths);
    }
  }
  return runOp(repo, args);
}

// ---------- reflog ----------

export async function listReflog(repo: string, input: { limit?: unknown } = {}): Promise<{ entries: ReflogEntry[] }> {
  let limit = 100;
  if (input.limit !== undefined && input.limit !== null && String(input.limit).trim() !== '') {
    const n = Number(String(input.limit).trim());
    if (!Number.isInteger(n) || n <= 0) throw badRequest('无效的 limit');
    limit = Math.min(n, 1000);
  }
  const fmt = '%H%x00%h%x00%gd%x00%gs%x00%cI%x1e';
  const r = await runGit(repo, ['reflog', `--format=${fmt}`, '-n', String(limit)]);
  if (r.code !== 0) return { entries: [] };
  const entries: ReflogEntry[] = [];
  for (const rec of r.stdout.split('\x1e')) {
    const clean = rec.replace(/^[\r\n]+/, '');
    if (!clean.trim()) continue;
    const f = clean.split('\0');
    if (f.length < 5) continue;
    const [sha, shortSha, selector, gs, date] = f;
    const idxM = /@\{(\d+)\}/.exec(selector);
    const index = idxM ? Number(idxM[1]) : entries.length;
    const colon = gs.indexOf(': ');
    let action = gs;
    let message = '';
    if (colon >= 0) {
      action = gs.slice(0, colon).trim();
      message = gs.slice(colon + 2).trim();
    }
    entries.push({ index, selector, sha, shortSha, action, message, date: date || '' });
  }
  return { entries };
}
