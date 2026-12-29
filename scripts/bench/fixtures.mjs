#!/usr/bin/env node
// 生成可重复的基准仓库（默认落在 E:/git-atlas-data/cache/git-atlas-bench，可用 GITATLAS_BENCH_DIR 覆盖）。
// bench-big: 1250 个提交、80 个包文件、5000 行 app.ts；HEAD 提交重写 app.ts（约 10000 行 diff）和 80 个文件。
// bench-ui : 2 个提交，HEAD 重写 app.ts，用于测量 10000 行 diff 与 5000 行 blame 的渲染成本。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_BENCH_DIR =
  process.env.GITATLAS_BENCH_DIR ||
  (process.platform === 'win32' ? 'E:/git-atlas-data/cache/git-atlas-bench' : path.join(REPO_ROOT, '.out', 'bench'));

const BIG_COMMITS = 1250;
const UI_COMMITS = 2;
const PACKAGES = 80;
const BIG_LINES = 5000;

function git(args, cwd, opts = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) {
    throw new Error('git ' + args.join(' ') + ' 失败: ' + (r.stderr || r.stdout || r.error?.message || ''));
  }
  return r.stdout;
}

function dataBlock(text) {
  const buf = Buffer.from(text, 'utf8');
  return 'data ' + buf.length + '\n' + text;
}

function lines(prefix, count) {
  const out = [];
  for (let i = 1; i <= count; i++) out.push(prefix + String(i).padStart(4, '0') + ' = ' + i + ';');
  return out.join('\n') + '\n';
}

function appInitial() {
  const out = [];
  for (let i = 1; i <= BIG_LINES; i++) out.push('export const value_' + String(i).padStart(4, '0') + ': number = ' + i + ';');
  return out.join('\n') + '\n';
}

function appFinal() {
  const out = [];
  for (let i = 1; i <= BIG_LINES; i++) out.push('export const updated_' + String(i).padStart(4, '0') + ': number = ' + (i + 1000) + ';');
  return out.join('\n') + '\n';
}

function packageFiles(version) {
  const files = [];
  for (let i = 1; i <= PACKAGES; i++) {
    const name = 'pkg-' + String(i).padStart(3, '0');
    files.push({
      path: 'packages/' + name + '/index.ts',
      content: 'export const ' + (version === 1 ? 'pkg' : 'pkgNext') + String(i).padStart(3, '0') + ' = ' + (version === 1 ? 0 : i) + ';\n// ' + name + '\nexport default ' + (version === 1 ? 'pkg' : 'pkgNext') + String(i).padStart(3, '0') + ';\n',
    });
  }
  return files;
}

function commitHeader({ mark, parent, timestamp, message }) {
  const ident = 'GitAtlas Bench <bench@example.invalid> ' + timestamp + ' +0000';
  const parts = ['commit refs/heads/main', 'mark :' + mark, 'author ' + ident, 'committer ' + ident, dataBlock(message)];
  if (parent) parts.push('from :' + parent);
  return parts.join('\n') + '\n';
}

function inlineModify(file) {
  return 'M 100644 inline ' + file.path + '\n' + dataBlock(file.content);
}

function buildBig(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.name', 'GitAtlas Bench'], dir);
  git(['config', 'user.email', 'bench@example.invalid'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);

  const parts = [];
  let ts = 1700000000;
  const initialPkgs = packageFiles(1);
  const finalPkgs = packageFiles(2);

  // commit 1: root
  parts.push(commitHeader({ mark: 1, timestamp: ts, message: 'chore: initialize benchmark repository\n' }));
  parts.push('M 100644 inline README.md\n' + dataBlock('# GitAtlas bench-big\n\nSynthetic history for the GitAtlas performance baseline.\n'));
  parts.push('M 100644 inline app.ts\n' + dataBlock(appInitial()));
  for (const f of initialPkgs) parts.push(inlineModify(f));

  // commits 2..1249: one small notes change each (history depth without huge trees)
  for (let i = 2; i <= BIG_COMMITS - 1; i++) {
    ts += 60;
    parts.push(commitHeader({ mark: i, parent: i - 1, timestamp: ts, message: 'docs: update benchmark notes #' + i + '\n' }));
    parts.push('M 100644 inline notes.md\n' + dataBlock('revision ' + i + '\n'));
  }

  // commit 1250: rewrite app.ts and all package files (81 files; ~10000-line diff in app.ts)
  ts += 60;
  parts.push(commitHeader({ mark: BIG_COMMITS, parent: BIG_COMMITS - 1, timestamp: ts, message: 'feat: rewrite app and packages for benchmark\n' }));
  parts.push('M 100644 inline app.ts\n' + dataBlock(appFinal()));
  for (const f of finalPkgs) parts.push(inlineModify(f));

  // extra refs for graph lanes / tags (halfway commit and v0.1.0 at root)
  parts.push('reset refs/heads/feature/demo\nfrom :625\n');
  parts.push('reset refs/tags/v0.1.0\nfrom :1\n');
  parts.push('reset refs/tags/v0.2.0\nfrom :' + (BIG_COMMITS - 1) + '\n');

  const stream = parts.join('');
  const r = spawnSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('fast-import(big) 失败: ' + (r.stderr || r.error?.message || ''));
  git(['reset', '--hard', 'main'], dir);
  fs.writeFileSync(path.join(dir, '.git', 'bench-fixture.json'), JSON.stringify({ name: 'bench-big', version: 1, commits: BIG_COMMITS, packages: PACKAGES, appLines: BIG_LINES }) + '\n');
}

function buildUi(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.name', 'GitAtlas Bench'], dir);
  git(['config', 'user.email', 'bench@example.invalid'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);

  const parts = [];
  let ts = 1700000000;
  const initialPkgs = packageFiles(1);
  const finalPkgs = packageFiles(2);

  parts.push(commitHeader({ mark: 1, timestamp: ts, message: 'chore: initialize bench-ui\n' }));
  parts.push('M 100644 inline app.ts\n' + dataBlock(appInitial()));
  for (const f of initialPkgs) parts.push(inlineModify(f));

  ts += 60;
  parts.push(commitHeader({ mark: 2, parent: 1, timestamp: ts, message: 'feat: rewrite app.ts for UI benchmark\n' }));
  parts.push('M 100644 inline app.ts\n' + dataBlock(appFinal()));
  for (const f of finalPkgs) parts.push(inlineModify(f));

  const stream = parts.join('');
  const r = spawnSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('fast-import(ui) 失败: ' + (r.stderr || r.error?.message || ''));
  git(['reset', '--hard', 'main'], dir);
  fs.writeFileSync(path.join(dir, '.git', 'bench-fixture.json'), JSON.stringify({ name: 'bench-ui', version: 1, commits: UI_COMMITS, packages: PACKAGES, appLines: BIG_LINES }) + '\n');
}

export function fixturePaths(dir = DEFAULT_BENCH_DIR) {
  const root = path.resolve(dir);
  return { dir: root, big: path.join(root, 'bench-big'), ui: path.join(root, 'bench-ui'), trace: path.join(root, 'trace2.jsonl') };
}

function valid(dir, marker) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, '.git', 'bench-fixture.json'), 'utf8'));
    return m.name === marker.name && m.commits === marker.commits;
  } catch { return false; }
}

export function ensureFixtures({ dir = DEFAULT_BENCH_DIR, force = false, quiet = false } = {}) {
  const p = fixturePaths(dir);
  fs.mkdirSync(p.dir, { recursive: true });
  const needBig = force || !valid(p.big, { name: 'bench-big', commits: BIG_COMMITS });
  const needUi = force || !valid(p.ui, { name: 'bench-ui', commits: UI_COMMITS });
  if (needBig) {
    if (!quiet) console.log('[bench] 生成 bench-big（' + BIG_COMMITS + ' 提交）…');
    buildBig(p.big);
  }
  if (needUi) {
    if (!quiet) console.log('[bench] 生成 bench-ui（' + UI_COMMITS + ' 提交）…');
    buildUi(p.ui);
  }
  if (!quiet) console.log('[bench] fixtures 就绪：' + p.big + ' | ' + p.ui);
  return p;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const force = process.argv.includes('--force');
  const p = ensureFixtures({ force });
  const bigHead = git(['rev-parse', '--short', 'HEAD'], p.big).trim();
  const uiHead = git(['rev-parse', '--short', 'HEAD'], p.ui).trim();
  console.log('bench-big HEAD=' + bigHead + ' commits=' + git(['rev-list', '--count', 'HEAD'], p.big).trim());
  console.log('bench-ui  HEAD=' + uiHead + ' commits=' + git(['rev-list', '--count', 'HEAD'], p.ui).trim());
}
