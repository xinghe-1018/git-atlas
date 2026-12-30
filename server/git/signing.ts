import { runGit } from './exec.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';

export interface SigningInfo {
  configured: boolean;
  enabled: boolean;
  format: string;
  key: string;
}

export const SIGNING_FORMATS = ['openpgp', 'ssh', 'x509'] as const;

function firstLineOfConfigError(stderr: string): string {
  return firstLine(stderr);
}

async function getConfig(repo: string, key: string): Promise<string> {
  const r = await runGit(repo, ['config', '--local', '--get', key], { silent: true });
  if (r.code !== 0) return '';
  return r.stdout.replace(/\r?\n$/, '');
}

function asBool(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === 'on' || v === '1';
}

export async function getSigningInfo(repo: string): Promise<SigningInfo> {
  const [enabledRaw, keyRaw, formatRaw] = await Promise.all([
    getConfig(repo, 'commit.gpgsign'),
    getConfig(repo, 'user.signingkey'),
    getConfig(repo, 'gpg.format'),
  ]);
  const key = keyRaw.trim();
  const format = formatRaw.trim() || 'openpgp';
  const formatValid = (SIGNING_FORMATS as readonly string[]).includes(format);
  return {
    configured: key.length > 0 && formatValid,
    enabled: asBool(enabledRaw),
    format,
    key,
  };
}

async function setConfig(repo: string, key: string, value: string): Promise<void> {
  const r = await runGit(repo, ['config', '--local', '--replace-all', key, value]);
  if (r.code !== 0) {
    throw new HttpError(422, firstLineOfConfigError(r.stderr || r.stdout) || `写入配置 ${key} 失败`, {
      code: 'GIT_FAILED',
      detail: (r.stderr || r.stdout || '').trim(),
      command: r.command,
    });
  }
}

export async function setSigningInfo(repo: string, rawBody: Record<string, unknown>): Promise<SigningInfo> {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};
  let enabled: boolean | undefined;
  let key: string | undefined;
  let format: 'openpgp' | 'ssh' | 'x509' | undefined;

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw badRequest('无效的 enabled：必须是布尔值');
    enabled = body.enabled;
  }
  if (body.key !== undefined) {
    if (typeof body.key !== 'string') throw badRequest('无效的签名密钥');
    key = body.key.trim();
    if (/[\0\r\n]/.test(key)) throw badRequest('签名密钥不能包含换行或空字符');
  }
  if (body.format !== undefined) {
    if (typeof body.format !== 'string') throw badRequest('无效的签名格式：仅支持 openpgp、ssh、x509');
    const normalized = body.format.trim().toLowerCase();
    if (!(SIGNING_FORMATS as readonly string[]).includes(normalized)) {
      throw badRequest(`无效的签名格式：${body.format}（仅支持 openpgp、ssh、x509）`, undefined, { code: 'INVALID_SIGNING_FORMAT' });
    }
    format = normalized as 'openpgp' | 'ssh' | 'x509';
  }

  if (enabled !== undefined) {
    // 签名开关同时作用于提交与附注标签：只关 commit.gpgsign 时，全局 tag.gpgsign=true 会让新建附注标签意外触发签名失败。
    await setConfig(repo, 'commit.gpgsign', enabled ? 'true' : 'false');
    await setConfig(repo, 'tag.gpgsign', enabled ? 'true' : 'false');
  }
  if (key !== undefined) await setConfig(repo, 'user.signingkey', key);
  if (format !== undefined) await setConfig(repo, 'gpg.format', format);

  return getSigningInfo(repo);
}
