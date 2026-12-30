#!/usr/bin/env node
// GitAtlas Phase 3 spikes benchmark.
// Run: node --import tsx scripts/bench/phase3.mjs [--n 200] [--workers 1] [--size 16384] [--scan-groups 20] [--scan-subdirs 20] [--json]
//
// Sections:
//   1) catfile: spawn `git show HEAD:sample.txt` per call vs persistent CatFilePool.read() (N reads, default 200)
//   2) commit-graph: detect hint + commitCount/sizeBytes read-only probe timing
//   3) incremental scan: full scan vs cached second scan vs one deep new repo scan (visitedDirs / reusedDirs / elapsed)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';

function fail(msg) {
  process.stderr.write(msg + String.fromCharCode(10));
  process.exit(1);
}

let catfileMod;
let scannerMod;
let cgMod;
let execMod;
try {
  [catfileMod, scannerMod, cgMod, execMod] = await Promise.all([
    import('../../server/git/catfile.ts'),
    import('../../server/git/scanner.ts'),
    import('../../server/git/commit-graph.ts'),
    import('../../server/git/exec.ts'),
  ]);
} catch (err) {
  fail('This benchmark imports TypeScript sources. Run with: node --import tsx scripts/bench/phase3.mjs');
  throw err;
}
const { CatFilePool, fallbackRead } = catfileMod;
const { LocalRepoScanner } = scannerMod;
const { detectCommitGraph } = cgMod;
const { runGit, runGitResult } = execMod;

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return fallback;
}
const N = Math.max(1, Math.trunc(Number(arg('n', '200')) || 200));
const WORKERS = Math.min(2, Math.max(1, Math.trunc(Number(arg('workers', '1')) || 1)));
const SIZE = Math.max(64, Math.trunc(Number(arg('size', '16384')) || 16384));
const SCAN_GROUPS = Math.max(2, Math.trunc(Number(arg('scan-groups', '20')) || 20));
const SCAN_SUBDIRS = Math.max(2, Math.trunc(Number(arg('scan-subdirs', '20')) || 20));
const JSON_OUT = process.argv.includes('--json');

const BASE = process.env.GIT_ATLAS_TEST_TMP
  || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : os.tmpdir());
fs.mkdirSync(BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(BASE, 'git-atlas-phase3-bench-'));

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Atlas Bench',
      GIT_AUTHOR_EMAIL: 'bench@example.com',
      GIT_COMMITTER_NAME: 'Atlas Bench',
      GIT_COMMITTER_EMAIL: 'bench@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(durations) {
  const sorted = [...durations].sort((a, b) => a - b);
  const total = durations.reduce((a, b) => a + b, 0);
  return {
    n: durations.length,
    totalMs: Number(total.toFixed(2)),
    meanMs: Number((total / durations.length).toFixed(3)),
    minMs: Number(Math.min(...durations).toFixed(3)),
    p50Ms: Number(pct(sorted, 50).toFixed(3)),
    p95Ms: Number(pct(sorted, 95).toFixed(3)),
    maxMs: Number(Math.max(...durations).toFixed(3)),
    opsPerSec: Number((durations.length / (total / 1000)).toFixed(1)),
  };
}

const out = {
  meta: { node: process.version, platform: process.platform, git: '' },
  catfile: null,
  commitGraph: null,
  incrementalScan: null,
};

function line(s) {
  if (!JSON_OUT) process.stdout.write(s + String.fromCharCode(10));
}

let pool = null;
try {
  out.meta.git = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();

  // ---------- 1. catfile ----------
  const repo = path.join(TMP, 'bench-repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Atlas Bench']);
  git(repo, ['config', 'user.email', 'bench@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  const baseBlock = 'The quick brown fox jumps over the lazy dog. 0123456789 abcdefghijklmnopqrstuvwxyz';
  let sample = '';
  while (sample.length < SIZE) sample += baseBlock + String.fromCharCode(10);
  sample = sample.slice(0, SIZE);
  fs.writeFileSync(path.join(repo, 'sample.txt'), sample);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'bench sample']);
  const sampleSha = createHash('sha256').update(sample).digest('hex');

  // warmup spawn path
  for (let i = 0; i < 3; i += 1) await runGit(repo, ['show', 'HEAD:sample.txt'], { rawStdout: true, silent: true, timeoutMs: 15000 });
  const spawnDurations = [];
  let spawnBytes = 0;
  for (let i = 0; i < N; i += 1) {
    const t0 = performance.now();
    const r = await runGit(repo, ['show', 'HEAD:sample.txt'], { rawStdout: true, silent: true, timeoutMs: 15000 });
    spawnDurations.push(performance.now() - t0);
    if (r.code !== 0) throw new Error('git show failed: ' + r.stderr);
    const buf = r.stdoutBuffer || Buffer.from(r.stdout, 'utf8');
    spawnBytes = buf.length;
    if (i === 0) {
      const h = createHash('sha256').update(buf).digest('hex');
      if (h !== sampleSha) throw new Error('spawn baseline output mismatch');
    }
  }

  // warmup pool
  pool = new CatFilePool(repo, { workers: WORKERS, timeoutMs: 10000 });
  for (let i = 0; i < 3; i += 1) {
    const w = await pool.read('HEAD:sample.txt');
    if (!w) throw new Error('pool warmup read failed');
  }
  const poolDurations = [];
  let poolMatches = 0;
  for (let i = 0; i < N; i += 1) {
    const t0 = performance.now();
    const obj = await pool.read('HEAD:sample.txt');
    poolDurations.push(performance.now() - t0);
    if (!obj || obj.type !== 'blob') throw new Error('pool read failed at iteration ' + String(i));
    if (obj.bytes.length === spawnBytes && createHash('sha256').update(obj.bytes).digest('hex') === sampleSha) poolMatches += 1;
  }
  const poolStats = pool.stats();
  const spawnStats = summarize(spawnDurations);
  const poolReadStats = summarize(poolDurations);

  // one-shot cat-file fallback baseline (flag-off path)
  for (let i = 0; i < 2; i += 1) await fallbackRead(repo, 'HEAD:sample.txt');
  const fallbackDurations = [];
  for (let i = 0; i < Math.min(N, 50); i += 1) {
    const t0 = performance.now();
    const obj = await fallbackRead(repo, 'HEAD:sample.txt');
    fallbackDurations.push(performance.now() - t0);
    if (!obj) throw new Error('fallback read failed');
  }
  const fallbackStats = summarize(fallbackDurations);

  out.catfile = {
    n: N,
    blobBytes: spawnBytes,
    workers: WORKERS,
    sha256: sampleSha,
    verifiedIdentical: poolMatches === N,
    spawnGitShow: spawnStats,
    poolRead: poolReadStats,
    oneShotCatFileBatch: fallbackStats,
    speedupMean: Number((spawnStats.meanMs / poolReadStats.meanMs).toFixed(2)),
    speedupTotal: Number((spawnStats.totalMs / poolReadStats.totalMs).toFixed(2)),
    poolStats,
  };
  line('== catfile: spawn git show vs persistent CatFilePool ==');
  line('N=' + String(N) + ' blob=' + String(spawnBytes) + 'B workers=' + String(WORKERS));
  line('  spawn git show      total=' + String(spawnStats.totalMs) + 'ms mean=' + String(spawnStats.meanMs) + 'ms p50=' + String(spawnStats.p50Ms) + 'ms p95=' + String(spawnStats.p95Ms) + 'ms ops/s=' + String(spawnStats.opsPerSec));
  line('  pool read           total=' + String(poolReadStats.totalMs) + 'ms mean=' + String(poolReadStats.meanMs) + 'ms p50=' + String(poolReadStats.p50Ms) + 'ms p95=' + String(poolReadStats.p95Ms) + 'ms ops/s=' + String(poolReadStats.opsPerSec));
  line('  one-shot cat-file   total=' + String(fallbackStats.totalMs) + 'ms mean=' + String(fallbackStats.meanMs) + 'ms (N=' + String(fallbackStats.n) + ')');
  line('  speedup mean=' + String(out.catfile.speedupMean) + 'x total=' + String(out.catfile.speedupTotal) + 'x verified=' + String(poolMatches) + '/' + String(N));
  line('  pool stats: ' + JSON.stringify(poolStats));
  await pool.dispose();
  pool = null;

  // ---------- 2. commit-graph ----------
  const cgBefore = await detectCommitGraph(repo);
  let cgWriteOk = false;
  try { git(repo, ['commit-graph', 'write', '--reachable']); cgWriteOk = true; } catch { cgWriteOk = false; }
  const cgHint = cgWriteOk ? await detectCommitGraph(repo) : cgBefore;
  const cgTimes = [];
  for (let i = 0; i < 50; i += 1) {
    const t0 = performance.now();
    await detectCommitGraph(repo);
    cgTimes.push(performance.now() - t0);
  }
  out.commitGraph = {
    absentBefore: cgBefore.present === false,
    writeSupported: cgWriteOk,
    hint: cgHint,
    detectMeanMs: Number(summarize(cgTimes).meanMs.toFixed(4)),
  };
  line('== commit-graph: read-only detection ==');
  line('  absentBefore=' + String(out.commitGraph.absentBefore) + ' writeSupported=' + String(cgWriteOk) + ' hint=' + JSON.stringify(cgHint) + ' detectMean=' + String(out.commitGraph.detectMeanMs) + 'ms');

  // ---------- 3. incremental scan ----------
  const scanRoot = path.join(TMP, 'bench-scan');
  fs.mkdirSync(scanRoot, { recursive: true });
  const repoDirs = [];
  const makeMarkerRepo = (dir) => {
    fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.git', 'refs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main' + String.fromCharCode(10));
    repoDirs.push(dir);
  };
  for (let g = 0; g < SCAN_GROUPS; g += 1) {
    const gd = path.join(scanRoot, 'g' + String(g).padStart(2, '0'));
    for (let d = 0; d < SCAN_SUBDIRS; d += 1) {
      const dd = path.join(gd, 'd' + String(d).padStart(2, '0'));
      fs.mkdirSync(dd, { recursive: true });
      if ((g === 0 && d === 0) || (g === 5 && d === 5) || (g === 10 && d === 10)) makeMarkerRepo(dd);
    }
  }
  const scanCache = path.join(TMP, 'bench-scan-cache.json');
  const scanner = new LocalRepoScanner();
  const scanBase = {
    roots: [scanRoot], depth: 4, mode: 'full', homeDir: path.join(TMP, 'not-home'),
    limits: { maxDirs: 20000, maxMs: 30000, maxRepos: 500 },
    maxDepthLimit: 8, incremental: true, cacheFile: scanCache, signal: new AbortController().signal,
  };
  const timedScan = async () => {
    const t0 = performance.now();
    const r = await scanner.scan(scanBase);
    return { elapsedMs: Number((performance.now() - t0).toFixed(2)), visitedDirs: r.visitedDirs, reusedDirs: r.reusedDirs || 0, skipped: r.skipped, repos: r.repos.map((x) => x.name).sort(), complete: r.complete, errors: r.errors.length };
  };
  const scanFirst = await timedScan();
  const scanSecond = await timedScan();
  const newRepo = path.join(scanRoot, 'g00', 'd01', 'newrepo');
  makeMarkerRepo(newRepo);
  const scanThird = await timedScan();
  const scanFull = await (async () => {
    const t0 = performance.now();
    const r = await scanner.scan({ ...scanBase, incremental: false });
    return { elapsedMs: Number((performance.now() - t0).toFixed(2)), visitedDirs: r.visitedDirs, reusedDirs: 0, skipped: r.skipped, repos: r.repos.map((x) => x.name).sort(), complete: r.complete, errors: r.errors.length };
  })();
  out.incrementalScan = {
    dirs: SCAN_GROUPS * (1 + SCAN_SUBDIRS) + 1,
    first: scanFirst,
    secondUnchanged: scanSecond,
    thirdAfterDeepNewRepo: scanThird,
    fullAfterChange: scanFull,
    identicalToFullAfterChange: JSON.stringify(scanThird.repos) === JSON.stringify(scanFull.repos) && scanThird.skipped === scanFull.skipped,
  };
  line('== incremental scan: dir mtime/size fingerprint cache ==');
  line('  dirs=' + String(out.incrementalScan.dirs) + ' first: visited=' + String(scanFirst.visitedDirs) + ' reused=' + String(scanFirst.reusedDirs) + ' skipped=' + String(scanFirst.skipped) + ' ms=' + String(scanFirst.elapsedMs) + ' repos=' + String(scanFirst.repos.length));
  line('  second unchanged: visited=' + String(scanSecond.visitedDirs) + ' reused=' + String(scanSecond.reusedDirs) + ' skipped=' + String(scanSecond.skipped) + ' ms=' + String(scanSecond.elapsedMs) + ' repos=' + String(scanSecond.repos.length));
  line('  third deep new repo: visited=' + String(scanThird.visitedDirs) + ' reused=' + String(scanThird.reusedDirs) + ' skipped=' + String(scanThird.skipped) + ' ms=' + String(scanThird.elapsedMs) + ' repos=' + String(scanThird.repos.length) + ' identicalToFull=' + String(out.incrementalScan.identicalToFullAfterChange));
  line('  full rescans (non-incremental): visited=' + String(scanFull.visitedDirs) + ' ms=' + String(scanFull.elapsedMs));
} catch (err) {
  if (pool) { try { await pool.dispose(); } catch { /* ignore */ } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  fail('benchmark failed: ' + (err && err.stack ? err.stack : String(err)));
} finally {
  if (pool) { try { await pool.dispose(); } catch { /* ignore */ } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

if (JSON_OUT) process.stdout.write(JSON.stringify(out, null, 2) + String.fromCharCode(10));
else line('done');
