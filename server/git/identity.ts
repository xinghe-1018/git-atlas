import os from 'node:os';
import { runGit } from './exec.ts';
import { badRequest, firstLine, HttpError } from '../errors.ts';
import { bumpRepoVersion } from './repo-version.ts';
import { invalidateSessionCache } from './session.ts';

export interface IdentityInfo {
  repo: { name: string; email: string };
  global: { name: string; email: string };
  effective: { name: string; email: string };
  complete: boolean;
}

async function readConfig(cwd: string, scope: '--local' | '--global', key: string): Promise<string> {
  const r = await runGit(cwd, ['config', scope, '--get', key], { silent: true, timeoutMs: 15_000 });
  return r.code === 0 ? r.stdout.trim() : '';
}

export async function getIdentity(top: string): Promise<IdentityInfo> {
  const home = os.homedir();
  const [repoName, repoEmail, globalName, globalEmail] = await Promise.all([
    readConfig(top, '--local', 'user.name'),
    readConfig(top, '--local', 'user.email'),
    readConfig(home, '--global', 'user.name'),
    readConfig(home, '--global', 'user.email'),
  ]);
  const repo = { name: repoName, email: repoEmail };
  const global = { name: globalName, email: globalEmail };
  const effective = { name: repo.name || global.name, email: repo.email || global.email };
  return { repo, global, effective, complete: Boolean(effective.name && effective.email) };
}

function validateIdentity(input: Record<string, unknown>): { name: string; email: string; global: boolean } {
  const nameRaw = typeof input.name === 'string' ? input.name.trim() : '';
  const emailRaw = typeof input.email === 'string' ? input.email.trim() : '';
  if (!nameRaw) throw badRequest('用户名不能为空');
  if (/[\0\r\n]/.test(nameRaw)) throw badRequest('用户名不能包含换行或控制字符');
  if ([...nameRaw].length > 100) throw badRequest('用户名不能超过 100 个字符');
  if (!emailRaw) throw badRequest('邮箱不能为空');
  if (/[\0\r\n]/.test(emailRaw)) throw badRequest('邮箱不能包含换行或控制字符');
  if (emailRaw.length > 254) throw badRequest('邮箱过长');
  if (!/^[^\s@]+@[^\s@]+$/.test(emailRaw)) throw badRequest('邮箱格式不正确');
  if (input.global !== undefined && typeof input.global !== 'boolean') throw badRequest('global 必须是布尔值');
  return { name: nameRaw, email: emailRaw, global: input.global === true };
}

async function writeConfig(cwd: string, scope: '--local' | '--global', key: string, value: string): Promise<void> {
  const r = await runGit(cwd, ['config', scope, '--replace-all', key, value], { timeoutMs: 15_000 });
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr || r.stdout || '写入 git 配置失败'), {
      code: 'GIT_FAILED',
      detail: r.stderr || r.stdout,
      command: r.command,
    });
  }
}

export async function setIdentity(top: string, input: unknown): Promise<IdentityInfo> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('请求体必须是对象');
  const { name, email, global } = validateIdentity(input as Record<string, unknown>);
  const cwd = global ? os.homedir() : top;
  const scope = global ? '--global' : '--local';
  await writeConfig(cwd, scope, 'user.name', name);
  await writeConfig(cwd, scope, 'user.email', email);
  // 身份写入不依赖 runGit 的 isMutating 启发式：显式失效该仓库（全局写入则所有已缓存会话）的快照/元数据。
  invalidateSessionCache(global ? undefined : top);
  bumpRepoVersion(top);
  return getIdentity(top);
}
