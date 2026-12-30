import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, buildQueryKey, keyPrefix, repoKeyPrefix, isAbortError } from '../web/src/lib/query.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test('query key encodes repo/kind/ref/path/range/args deterministically', () => {
  const a = buildQueryKey({ repo: 'D:/repo a', kind: 'history/log', ref: 'main', path: 'src/a b.ts', range: { offset: 0, limit: 60 }, args: { b: 2, a: 1 } });
  const b = buildQueryKey({ repo: 'D:/repo a', kind: 'history/log', ref: 'main', path: 'src/a b.ts', range: { offset: 0, limit: 60 }, args: { a: 1, b: 2 } });
  assert.equal(a, b);
  assert.ok(a.startsWith(repoKeyPrefix('D:/repo a')));
  assert.ok(a.startsWith(keyPrefix({ repo: 'D:/repo a', kind: 'history/log', ref: 'main', path: 'src/a b.ts' })));
  const c = buildQueryKey({ repo: 'D:/repo a', kind: 'history/log', ref: 'main', path: 'src/a b.ts', range: { offset: 0, limit: 60 }, args: { a: 1, b: 3 } });
  assert.notEqual(a, c);
});

test('cache hit returns stored data without calling the fetcher again', async () => {
  let now = 1000;
  const client = new QueryClient({ now: () => now });
  const key = buildQueryKey({ repo: 'r1', kind: 'log', args: { limit: 60 } });
  let calls = 0;
  const fetcher = async () => { calls++; return { commits: [calls] }; };
  const first = await client.fetch(key, fetcher, { staleTime: 5000 });
  assert.deepEqual(first, { commits: [1] });
  now += 1000;
  const second = await client.fetch(key, fetcher, { staleTime: 5000 });
  assert.deepEqual(second, { commits: [1] });
  assert.equal(calls, 1);
  const snap = client.peek<{ commits: number[] }>(key, 5000);
  assert.equal(snap?.hasData, true);
  assert.equal(snap?.stale, false);
  assert.equal(snap?.fetching, false);
});

test('stale-while-revalidate returns cached data first and updates cache in background', async () => {
  let now = 10_000;
  const client = new QueryClient({ now: () => now });
  const key = buildQueryKey({ repo: 'r1', kind: 'log' });
  let version = 1;
  let calls = 0;
  const gate = deferred<void>();
  const fetcher = async () => {
    calls++;
    const mine = version;
    if (calls === 2) await gate.promise;
    return { v: mine };
  };
  await client.fetch(key, fetcher, { staleTime: 100 });
  assert.deepEqual(client.peek(key, 100)?.data, { v: 1 });
  now += 500;
  version = 2;
  const notifications: string[] = [];
  const unsub = client.subscribe(key, () => {
    const snap = client.peek<{ v: number }>(key, 100);
    notifications.push(`${snap?.data?.v}:${snap?.fetching}`);
  });
  const swr = await client.fetch(key, fetcher, { staleTime: 100 });
  assert.deepEqual(swr, { v: 1 }, 'stale call resolves immediately with cached data');
  assert.equal(calls, 2, 'background refresh started');
  assert.equal(client.peek(key, 100)?.fetching, true);
  gate.resolve();
  await tick();
  assert.deepEqual(client.peek(key, 100)?.data, { v: 2 });
  assert.equal(client.peek(key, 100)?.fetching, false);
  assert.ok(notifications.some((n) => n.startsWith('2:')), 'subscriber saw refreshed value');
  unsub();
  const again = await client.fetch(key, fetcher, { staleTime: 100 });
  assert.deepEqual(again, { v: 2 });
  assert.equal(calls, 2, 'fresh cache hit after revalidation');
});

test('invalidate aborts and discards an older response after a newer request wins', async () => {
  let now = 1000;
  const client = new QueryClient({ now: () => now });
  const key = buildQueryKey({ repo: 'r1', kind: 'detail', ref: 'sha1' });
  const oldGate = deferred<string>();
  let oldSignal: AbortSignal | null = null;
  const oldPromise = client.fetch(key, async (signal) => {
    oldSignal = signal;
    return oldGate.promise;
  });
  await tick();
  assert.equal(client.peek(key)?.fetching, true);
  const invalidated = client.invalidate(repoKeyPrefix('r1'));
  assert.equal(invalidated, 1);
  assert.equal(oldSignal?.aborted, true, 'in-flight request was aborted');
  const newData = await client.revalidate(key, async () => 'newer');
  assert.equal(newData, 'newer');
  oldGate.resolve('older');
  await assert.rejects(oldPromise, (err) => isAbortError(err));
  await tick();
  assert.equal(client.peek<string>(key)?.data, 'newer', 'late older response did not overwrite newer data');
  assert.equal(client.peek<string>(key)?.hasData, true);
});

test('external AbortSignal cancels the request and never caches late data', async () => {
  const client = new QueryClient();
  const key = buildQueryKey({ repo: 'r2', kind: 'blame', path: 'a.ts' });
  const gate = deferred<string>();
  let seenSignal: AbortSignal | null = null;
  const controller = new AbortController();
  const promise = client.fetch(key, async (signal) => {
    seenSignal = signal;
    return gate.promise;
  }, { signal: controller.signal });
  await tick();
  controller.abort();
  assert.equal(seenSignal?.aborted, true);
  gate.resolve('late');
  await assert.rejects(promise, (err) => isAbortError(err));
  assert.equal(client.peek(key)?.hasData, false);
  assert.equal(client.peek(key)?.data, undefined);
});

test('concurrent fetches for the same key are deduped into one request', async () => {
  const client = new QueryClient();
  const key = buildQueryKey({ repo: 'r1', kind: 'log', args: { page: 1 } });
  const gate = deferred<number[]>();
  let calls = 0;
  const fetcher = async () => { calls++; return gate.promise; };
  const p1 = client.fetch(key, fetcher);
  const p2 = client.fetch(key, fetcher);
  const p3 = client.revalidate(key, fetcher);
  assert.equal(calls, 1);
  gate.resolve([1, 2, 3]);
  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results, [[1, 2, 3], [1, 2, 3], [1, 2, 3]]);
  assert.equal(client.stats().inFlight, 0);
});

test('invalidate marks matching keys stale, keeps other repos fresh, and invalidateKey targets one key', async () => {
  let now = 5000;
  const client = new QueryClient({ now: () => now });
  const logKey = buildQueryKey({ repo: 'r1', kind: 'log' });
  const diffKey = buildQueryKey({ repo: 'r1', kind: 'diff', path: 'a.ts' });
  const otherKey = buildQueryKey({ repo: 'r2', kind: 'log' });
  await client.fetch(logKey, async () => 'log');
  await client.fetch(diffKey, async () => 'diff');
  await client.fetch(otherKey, async () => 'other');
  const n = client.invalidate(keyPrefix({ repo: 'r1', kind: 'log' }));
  assert.equal(n, 1);
  assert.equal(client.peek(logKey, 60_000)?.stale, true);
  assert.equal(client.peek(diffKey, 60_000)?.stale, false);
  assert.equal(client.peek(otherKey, 60_000)?.stale, false);
  assert.equal(client.peek(logKey, 60_000)?.data, 'log', 'invalidate keeps cached data for SWR');
  let calls = 0;
  const swr = await client.fetch(logKey, async () => { calls++; return 'log2'; }, { staleTime: 60_000 });
  assert.equal(swr, 'log');
  await tick();
  assert.equal(calls, 1);
  assert.equal(client.peek(logKey, 60_000)?.data, 'log2');
  assert.equal(client.invalidate(repoKeyPrefix('r2')), 1);
  assert.equal(client.peek(otherKey, 60_000)?.stale, true);
  assert.equal(client.peek(diffKey, 60_000)?.stale, false);
  client.invalidateKey(diffKey);
  assert.equal(client.peek(diffKey, 60_000)?.stale, true);
  assert.equal(client.peek(diffKey, 60_000)?.data, 'diff');
});

test('clear(repo) drops that repo entries and in-flight requests; clear() drops everything', async () => {
  const client = new QueryClient();
  const k1 = buildQueryKey({ repo: 'r1', kind: 'log' });
  const k2 = buildQueryKey({ repo: 'r2', kind: 'log' });
  await client.fetch(k1, async () => 'a');
  await client.fetch(k2, async () => 'b');
  const gate = deferred<string>();
  let signal: AbortSignal | null = null;
  const pending = client.fetch(buildQueryKey({ repo: 'r1', kind: 'slow' }), async (s) => { signal = s; return gate.promise; });
  await tick();
  client.clear('r1');
  assert.equal(signal?.aborted, true);
  assert.equal(client.peek(k1), undefined);
  assert.ok(client.peek(k2));
  gate.resolve('late');
  await assert.rejects(pending, (err) => isAbortError(err));
  client.clear();
  assert.equal(client.stats().entries, 0);
  assert.equal(client.stats().bytes, 0);
});

test('entry and byte caps evict least-recently-used entries', async () => {
  let now = 100;
  const client = new QueryClient({ maxEntries: 2, now: () => now });
  const a = buildQueryKey({ repo: 'r', kind: 'a' });
  const b = buildQueryKey({ repo: 'r', kind: 'b' });
  const c = buildQueryKey({ repo: 'r', kind: 'c' });
  await client.fetch(a, async () => 'aaaa');
  now++; await client.fetch(b, async () => 'bbbb');
  now++; await client.fetch(a, async () => { throw new Error('fresh'); }, { staleTime: 60_000 });
  now++; await client.fetch(c, async () => 'cccc');
  assert.ok(client.peek(a), 'recently used a survives');
  assert.ok(client.peek(c));
  assert.equal(client.peek(b), undefined, 'least recently used b evicted');
  const small = new QueryClient({ maxBytes: 8, maxEntries: 100 });
  const big = buildQueryKey({ repo: 'r', kind: 'big' });
  const smallKey = buildQueryKey({ repo: 'r', kind: 'small' });
  await small.fetch(big, async () => '123456');
  await small.fetch(smallKey, async () => '12');
  assert.ok(small.stats().bytes <= 8, 'byte cap respected');
  const huge = new QueryClient({ maxBytes: 4 });
  const hugeKey = buildQueryKey({ repo: 'r', kind: 'huge' });
  assert.equal(await huge.fetch(hugeKey, async () => '0123456789'), '0123456789');
  assert.equal(huge.peek(hugeKey), undefined, 'oversized value is returned but not retained');
});
