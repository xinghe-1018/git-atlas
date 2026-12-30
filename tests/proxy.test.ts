import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRegQueryOutput, parseProxyServer, normalizeProxyUrl, parseNoProxy, gitProxyEnv,
} from '../server/git/proxy.ts';

test('parseRegQueryOutput 解析 Windows 注册表代理设置', () => {
  const out = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:7890',
    '    ProxyOverride    REG_SZ    <local>;127.0.0.1;*.internal',
    '',
  ].join('\r\n');
  assert.deepEqual(parseRegQueryOutput(out), {
    enabled: true,
    server: '127.0.0.1:7890',
    override: '<local>;127.0.0.1;*.internal',
  });
});

test('parseRegQueryOutput 关闭时 enabled=false，空值返回 null', () => {
  const out = '    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    \n';
  assert.deepEqual(parseRegQueryOutput(out), { enabled: false, server: null, override: null });
});

test('parseProxyServer 处理单地址与分协议两种写法', () => {
  assert.deepEqual(parseProxyServer('127.0.0.1:7890'), {
    http: 'http://127.0.0.1:7890', https: 'http://127.0.0.1:7890', all: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080'), {
    http: 'http://127.0.0.1:8080', https: 'http://127.0.0.1:8443', all: 'socks5h://127.0.0.1:1080',
  });
  assert.deepEqual(parseProxyServer('http=127.0.0.1:8080'), {
    http: 'http://127.0.0.1:8080', https: 'http://127.0.0.1:8080', all: 'http://127.0.0.1:8080',
  });
  assert.deepEqual(parseProxyServer(''), { http: null, https: null, all: null });
  assert.deepEqual(parseProxyServer(null), { http: null, https: null, all: null });
});

test('normalizeProxyUrl 保留协议并补全默认协议', () => {
  assert.equal(normalizeProxyUrl('http://proxy.local:8080/'), 'http://proxy.local:8080');
  assert.equal(normalizeProxyUrl('proxy.local:8080'), 'http://proxy.local:8080');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080', 'http'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('  '), null);
});

test('parseNoProxy 把分号/逗号列表统一成逗号', () => {
  assert.equal(parseNoProxy('<local>;127.0.0.1;*.internal'), '<local>,127.0.0.1,*.internal');
  assert.equal(parseNoProxy('; ;'), null);
  assert.equal(parseNoProxy(null), null);
});

test('gitProxyEnv 尊重已有环境变量，不覆盖显式代理配置', () => {
  assert.deepEqual(gitProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:1111' }), {});
  assert.deepEqual(gitProxyEnv({ https_proxy: 'http://127.0.0.1:2222' }), {});
  assert.deepEqual(gitProxyEnv({ ALL_PROXY: 'socks5://127.0.0.1:3333' }), {});
});
