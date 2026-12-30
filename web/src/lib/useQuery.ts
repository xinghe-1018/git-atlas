import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_STALE_MS, isAbortError, queryClient, type QueryClient, type QuerySnapshot } from './query';

export interface UseQueryOptions {
  staleTime?: number;
  client?: QueryClient;
  /** Changing this value background-revalidates the key while keeping cached data visible. */
  refreshToken?: string | number;
  enabled?: boolean;
}

export interface UseQueryResult<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  fetching: boolean;
  stale: boolean;
  reload: () => Promise<T | undefined>;
}

const EMPTY: QuerySnapshot<never> = {
  data: undefined, error: null, hasData: false, fetching: false, stale: false, updatedAt: 0,
};

/**
 * Subscribe a component to one keyed query in the shared QueryClient.
 * Shows cached data immediately (SWR), refreshes stale entries in the background, and
 * reloads() forces a network revalidation. Aborted/superseded responses never overwrite
 * newer data because the client guards every write by sequence number.
 */
export function useQuery<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  opts: UseQueryOptions = {},
): UseQueryResult<T> {
  const client = opts.client ?? queryClient;
  const staleTime = opts.staleTime ?? DEFAULT_STALE_MS;
  const enabled = opts.enabled !== false;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [state, setState] = useState<{ key: string | null; snap: QuerySnapshot<T> }>(() => ({
    key,
    snap: key && enabled ? client.peek<T>(key, staleTime) ?? EMPTY : EMPTY,
  }));
  // Never show a previous key's data for even one frame after key changes.
  const snap = state.key === key
    ? state.snap
    : key && enabled ? client.peek<T>(key, staleTime) ?? EMPTY : EMPTY;

  const sync = useCallback(() => {
    const currentKey = key;
    setState((prev) => {
      const next = key && enabled ? client.peek<T>(key, staleTime) : undefined;
      if (!next) {
        if (prev.key === currentKey && prev.snap === EMPTY) return prev;
        return { key: currentKey, snap: EMPTY };
      }
      const prevSnap = prev.key === currentKey ? prev.snap : null;
      if (
        prevSnap && prevSnap.data === next.data && prevSnap.error === next.error && prevSnap.fetching === next.fetching
        && prevSnap.stale === next.stale && prevSnap.updatedAt === next.updatedAt
      ) return prev;
      return { key: currentKey, snap: next };
    });
  }, [client, key, enabled, staleTime]);

  useEffect(() => {
    if (!key || !enabled) {
      setState({ key, snap: EMPTY });
      return undefined;
    }
    setState({ key, snap: client.peek<T>(key, staleTime) ?? EMPTY });
    const unsub = client.subscribe(key, sync);
    void client.fetch<T>(key, (signal) => fetcherRef.current(signal), { staleTime }).then(sync, (err) => {
      if (!isAbortError(err)) sync();
    });
    return unsub;
  }, [client, key, enabled, staleTime, sync]);

  const tokenRef = useRef(opts.refreshToken);
  useEffect(() => {
    if (opts.refreshToken === undefined || tokenRef.current === opts.refreshToken) return;
    tokenRef.current = opts.refreshToken;
    if (!key || !enabled) return;
    client.invalidateKey(key);
    void client.revalidate<T>(key, (signal) => fetcherRef.current(signal)).then(sync, (err) => {
      if (!isAbortError(err)) sync();
    });
  }, [client, key, enabled, opts.refreshToken, sync]);

  const reload = useCallback(async (): Promise<T | undefined> => {
    if (!key || !enabled) return undefined;
    try {
      const data = await client.revalidate<T>(key, (signal) => fetcherRef.current(signal));
      sync();
      return data;
    } catch (err) {
      if (!isAbortError(err)) sync();
      return undefined;
    }
  }, [client, key, enabled, sync]);

  const loading = Boolean(key && enabled && !snap.hasData && snap.error == null);
  return { data: snap.data, error: snap.error, loading, fetching: snap.fetching, stale: snap.stale, reload };
}
