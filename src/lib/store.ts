'use client';

/**
 * Minimal client data layer.
 *
 * A cache + subscription store rather than a data-fetching library: the app
 * needs exactly three things — share one in-flight request per key, revalidate
 * on focus, and let a mutation push an optimistic value — and hand-rolling them
 * is smaller and easier to reason about than bending a framework to the
 * offline-first behaviour the PWA needs.
 *
 * ## Offline
 *
 * The `Map` below is still the source of truth for rendering, but it is no
 * longer the only copy: every entry with data is mirrored into IndexedDB
 * (`offline-store.ts`) and restored on the next page load, which is what makes a
 * reload on a dead connection show the last data instead of a skeleton. Entries
 * are tagged with the session scope they belong to and are dropped when the
 * scope changes.
 *
 * Two rules make the offline behaviour coherent without any component knowing
 * about it:
 *
 *   1. A fetched response is NOT applied to a resource that has a pending queued
 *      write. The server's copy cannot contain the write yet, so applying it
 *      would roll the user's optimistic change back off the screen — the classic
 *      "I ticked it off, it un-ticked itself" bug. Once the queue drains, the
 *      prefixes are revalidated for real and the server wins again.
 *   2. When a queued write finally lands, the prefixes it affects are refetched
 *      through `invalidate()`, which reaches every mounted screen, not just the
 *      one that made the write (it may not exist any more).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, errorMessage } from './api-client';
import { isQueueUsable, matchesPrefix, pathnameOf, pendingAffects, subscribeQueue } from './offline-queue';
import { encodeEntry, persistEntry as persistRecord, forgetPersistedEntry, loadPersistedEntries, shouldApplyHydrated, clearPersistedEntries } from './offline-store';
import { insertProjectedEntity, projectQueuedCreate } from './offline-projections';
import { ensureOfflineSupport, invalidateServiceWorker, onScopeEvent, scopeForWrites } from './session-scope';
import { isReachable, startNetworkHealth, subscribeReachability } from './network-health';
import { startLiveSync } from './live-sync';

type Listener = () => void;

interface Entry<T = unknown> {
  data: T | undefined;
  error: string | null;
  isLoading: boolean;
  /** Monotonic token so a slow stale response cannot overwrite a fresh one. */
  version: number;
  promise?: Promise<unknown>;
  /** Epoch ms of the last successful load. */
  loadedAt: number;
}

const cache = new Map<string, Entry>();
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) listener();
}

function getEntry<T>(key: string): Entry<T> {
  const existing = cache.get(key) as Entry<T> | undefined;
  if (existing) return existing;
  const fresh: Entry<T> = { data: undefined, error: null, isLoading: false, version: 0, loadedAt: 0 };
  cache.set(key, fresh as Entry);
  return fresh;
}

function setEntry<T>(key: string, patch: Partial<Entry<T>>) {
  const current = getEntry<T>(key);
  const next = { ...current, ...patch } as Entry<T>;
  cache.set(key, next);
  if (patch.data !== undefined) persistEntrySoon(key, next);
  emit();
}

/**
 * True while records are being read back out of IndexedDB.
 *
 * Hydration must not turn around and write what it just read: on a large cache
 * that is a pointless write storm, and on a cached-but-stale payload it would
 * keep refreshing the `savedAt` that expiry is measured against.
 */
let hydrating = false;

/**
 * Whether the persisted reads have been read back out of IndexedDB.
 *
 * This is the gate a screen needs before it starts its own reads. A read that
 * starts before the pass finishes cannot paint from disk — the records are not
 * applied yet — so it waits on the network, and a screen that gates one read on
 * another ends up serialising round trips on the one launch where every one of
 * them is slow. Nothing is corrupted either way (`shouldApplyHydrated` refuses to
 * apply an older record over data this session already fetched); what is lost is
 * time.
 *
 * It stays true for the rest of the page's life once the first pass is done. The
 * flag answers "is there more disk to read?", not "is there data?": an empty
 * cache has been read just as thoroughly as a full one, and a screen must not sit
 * waiting for a pass that will never happen.
 */
let cacheHydrated = false;

/** Marks the disk pass finished, and wakes anything gated on it. */
function markHydrated(): void {
  if (cacheHydrated) return;
  cacheHydrated = true;
  emit();
}

function persistEntrySoon(key: string, entry: Entry) {
  if (hydrating || typeof window === 'undefined' || entry.data === undefined) return;
  const record = encodeEntry({
    key,
    scope: scopeForWrites(),
    data: entry.data,
    loadedAt: entry.loadedAt,
  });
  // `null` means the payload is not storable (oversized, or not serialisable);
  // that key is simply not available offline.
  if (record) void persistRecord(record);
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function serializeKey(key: string, query?: Record<string, unknown>): string {
  if (!query) return key;
  const parts = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : String(v)}`);
  return parts.length ? `${key}?${parts.join('&')}` : key;
}

/* -------------------------------------------------------------------------- */
/* reads                                                                      */
/* -------------------------------------------------------------------------- */

export interface UseResourceOptions {
  /** Skip fetching entirely (e.g. a sheet that is closed). */
  enabled?: boolean;
  /** Treat data as stale after this many ms. */
  staleAfterMs?: number;
  /** Revalidate when the tab regains focus. Default true. */
  revalidateOnFocus?: boolean;
  /** Revalidate when the browser comes back online. Default true. */
  revalidateOnReconnect?: boolean;
}

export interface Resource<T> {
  data: T | undefined;
  error: string | null;
  isLoading: boolean;
  /** True only on the very first load, so views can show a skeleton. */
  isInitialLoading: boolean;
  refresh: () => Promise<void>;
  /** Applies a local update without a round trip (used for optimistic writes). */
  mutate: (updater: T | ((current: T | undefined) => T | undefined)) => void;
}

export function useResource<T>(
  key: string | null,
  query?: Record<string, unknown>,
  options: UseResourceOptions = {},
): Resource<T> {
  const { enabled = true, staleAfterMs = 15_000, revalidateOnFocus = true, revalidateOnReconnect = true } = options;
  const cacheKey = key ? serializeKey(key, query) : null;
  const queryRef = useRef(query);
  queryRef.current = query;

  const entry = useSyncExternalStore(
    subscribe,
    () => (cacheKey ? getEntry<T>(cacheKey) : undefined),
    () => undefined,
  );

  const load = useCallback(
    async (force = false) => {
      if (!cacheKey || !enabled) return;
      const current = getEntry<T>(cacheKey);

      if (!force && current.data !== undefined && Date.now() - current.loadedAt < staleAfterMs) return;
      if (current.promise && !force) return current.promise;

      const version = current.version + 1;
      setEntry<T>(cacheKey, { isLoading: true, version, error: null });

      /*
       * `run` is referenced from inside its own finally, which only executes
       * after the assignment below has completed.
       */
      let run!: Promise<void>;
      run = (async () => {
        try {
          const data = await api.get<T>(key!, queryRef.current as never, { fresh: force });
          // Ignore a response that a newer request has already superseded.
          if (getEntry<T>(cacheKey).version === version) {
            if (pendingAffects(cacheKey)) {
              /*
               * A queued write owns the local copy of this resource.
               *
               * The response was fetched before that write reached the server
               * (or could not reach it at all), so it does not contain the
               * change the user has already seen. Applying it would undo the
               * optimistic update. `invalidate()` marks the entry stale, so the
               * moment the queue drains the next load replaces this with the
               * server's answer.
               */
              setEntry<T>(cacheKey, { isLoading: false, error: null });
            } else {
              setEntry<T>(cacheKey, { data, isLoading: false, error: null, loadedAt: Date.now() });
            }
          }
        } catch (error) {
          if (getEntry<T>(cacheKey).version === version) {
            setEntry<T>(cacheKey, { isLoading: false, error: errorMessage(error) });
          }
        } finally {
          /*
           * Clear the in-flight marker once the request settles.
           *
           * This marker is what dedupes concurrent callers, but it was left set
           * forever after the request resolved. The next `load()` then saw a
           * truthy `promise`, returned the OLD settled one, and never fetched —
           * so `invalidate()` marked an entry stale and nothing ever came of it.
           *
           * The symptom was a screen that only refreshed after a full reload:
           * which is every case of "I added it and it did not appear until I
           * restarted the app". A reload throws the module cache away, which is
           * why restarting 'fixed' it.
           *
           * Only clear it if it is still ours, so a request that a newer load
           * has already replaced cannot delete that newer request's marker.
           */
          if (getEntry<T>(cacheKey).promise === run) {
            setEntry<T>(cacheKey, { promise: undefined });
          }
        }
      })();

      setEntry<T>(cacheKey, { promise: run });
      return run;
    },
    [cacheKey, enabled, key, staleAfterMs],
  );

  useEffect(() => {
    void load();
  }, [load]);

  /*
   * Every mounted resource publishes its loader so a write that lands later can
   * refresh it. The component that made the write may be long gone by then (or
   * the page may have been reloaded), so the refetch cannot be the caller's job.
   */
  useEffect(() => {
    if (!cacheKey || !enabled) return;
    return registerLoader(cacheKey, (force) => load(force));
  }, [cacheKey, enabled, load]);

  /*
   * A screen that comes back to the foreground revalidates *forcibly*.
   *
   * This used to be an ordinary `load()`, which the `staleAfterMs` gate answered
   * from memory whenever the data was under fifteen seconds old, and which the
   * service worker answered from its own copy beyond that. Both are the same
   * story from the user's seat: leave the app, add something (or let the server
   * pull something in), come back, and the screen shows what it showed before.
   * `load(true)` asks the origin and only falls back to the cached copy if the
   * origin does not answer, so "the events eventually show up" becomes "the
   * events are there".
   *
   * The other half of the same resume is `pageshow`: iOS restores a backgrounded
   * web app from the back/forward cache, which fires `pageshow` with `persisted`
   * set and need not fire `visibilitychange` at all. They are separate listeners
   * because the events are unrelated — a bfcache restore arrives while the
   * document is already visible.
   */
  useEffect(() => {
    if (!revalidateOnFocus) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load(true);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void load(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [load, revalidateOnFocus]);

  useEffect(() => {
    if (!revalidateOnReconnect) return;
    const onOnline = () => void load(true);
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [load, revalidateOnReconnect]);

  const mutate = useCallback(
    (updater: T | ((current: T | undefined) => T | undefined)) => {
      if (!cacheKey) return;
      const current = getEntry<T>(cacheKey);
      const next = typeof updater === 'function' ? (updater as (c: T | undefined) => T | undefined)(current.data) : updater;
      setEntry<T>(cacheKey, { data: next, loadedAt: Date.now() });
    },
    [cacheKey],
  );

  return useMemo(
    () => ({
      data: entry?.data,
      error: entry?.error ?? null,
      isLoading: entry?.isLoading ?? false,
      isInitialLoading: Boolean(entry?.isLoading && entry.data === undefined),
      /*
       * A caller's `refresh()` is a write's echo, so it has to drop the copy this
       * read was answered from before asking for another.
       *
       * `load(true)` on its own still reads through the worker, which serves
       * `/api/**` cache-first (`sessionRead` in public/sw.js) and ignores the
       * client's `cache: 'no-store'` — the header governs the browser's HTTP
       * cache, not the worker's Cache Storage. So a dialog that refreshed after
       * its own write was handed the body from before it and looked like it had
       * done nothing, which is the same race `invalidate()` fixes for writes.
       *
       * `invalidate()` therefore does the whole job: drop the worker's copy, mark
       * the entries stale, then wake this resource's own loader (registered
       * below) with `force`.
       */
      refresh: () => (key ? invalidate(key) : Promise.resolve()),
      mutate,
    }),
    [entry, load, mutate],
  );
}

/** A mounted loader; its result is irrelevant to the caller. */
type Loader = (force: boolean) => unknown;

/** Mounted loaders, so a key can be refreshed without a component asking. */
const loaders = new Map<string, Set<Loader>>();

/**
 * Registers a mounted resource's loader so a write can refresh it.
 *
 * Exported because this is the seam the store's own tests drive: "a write
 * freshens every screen showing that data" is the entire point of
 * `invalidate()`, and the only other way to observe it is to render a component.
 */
export function registerLoader(key: string, loader: Loader): () => void {
  const set = loaders.get(key) ?? new Set<Loader>();
  set.add(loader);
  loaders.set(key, set);
  return () => {
    set.delete(loader);
    if (set.size === 0) loaders.delete(key);
  };
}

/**
 * Makes every read under `prefix` show what the write just changed.
 *
 * Three steps, in this order — and the order is the whole point:
 *
 *   1. Mark the cached entries stale and bump their version. The bump discards a
 *      GET that was already in flight when the write landed; otherwise that
 *      response, fetched before the write, would settle afterwards and put the
 *      old body back on the screen.
 *   2. Drop the service worker's cached copy of the same reads. The worker
 *      cannot see a write — non-GET requests are never intercepted — so a
 *      cache-first read would otherwise answer with the pre-write body.
 *   3. Refetch every mounted resource under the prefix.
 *
 * Step 3 is what makes a write visible without the caller doing anything, and it
 * deliberately runs *after* step 2. A refetch issued alongside the drop races it
 * and usually wins, handing the screen exactly the pre-write body the drop was
 * about to remove — which is why a habit check-in and a calendar's eye toggle
 * each appeared to need a second tap.
 *
 * Resolves once the worker has acknowledged the drop and the refetches are under
 * way, so a caller may `await` it. It never rejects and never blocks for long:
 * an unresponsive worker settles on a timeout, and with no worker at all it goes
 * straight to the refetch.
 *
 * Accepts a list as well as a single prefix. A writer should not hand-write
 * that list: `affectsFor(method, path)` in `offline-rules.ts` is the single
 * source of truth for what a write reaches, and the same table answers for a
 * replayed write with no component left to invalidate anything.
 */
export function invalidate(prefix: string | readonly string[]): Promise<void> {
  const prefixes = typeof prefix === 'string' ? [prefix] : prefix;
  for (const key of cache.keys()) {
    if (!prefixes.some((candidate) => matchesPrefix(key, candidate))) continue;
    const entry = getEntry(key);
    setEntry(key, { loadedAt: 0, version: entry.version + 1 });
  }
  return invalidateServiceWorker(prefixes).then(() => refreshMounted(prefixes));
}

/**
 * Refetches every mounted resource whose key falls under `prefix`.
 *
 * The cached entries are not read here; each mounted `useResource` owns its own
 * loader and this only wakes them. A key with no mounted loader stays stale and
 * is fetched by whoever mounts it next.
 */
function refreshMounted(prefix: string | readonly string[]): void {
  const prefixes = typeof prefix === 'string' ? [prefix] : prefix;
  for (const [key, callbacks] of loaders) {
    if (!prefixes.some((candidate) => matchesPrefix(key, candidate))) continue;
    for (const callback of [...callbacks]) void callback(true);
  }
}

/**
 * Applies a mutation result to cached reads without waiting for a refetch.
 *
 * `invalidate()` is deliberately asynchronous: it waits for the service worker's
 * acknowledgement before refetching, and in development there is no worker at
 * all. A write that only becomes visible after that round trip leaves two
 * mounted views of the same task disagreeing for a second or more. This lets a
 * mutation merge its returned body into matching cached entries synchronously,
 * bumping `version` so an older in-flight read cannot overwrite the fresh value.
 *
 * Only entries that already exist and hold data are touched; `undefined` or the
 * same reference from the updater means "leave this entry alone".
 */
export function writeCached(
  prefix: string | readonly string[],
  updater: (current: unknown, key: string) => unknown,
): void {
  const prefixes = typeof prefix === 'string' ? [prefix] : prefix;
  for (const key of [...cache.keys()]) {
    if (!prefixes.some((candidate) => matchesPrefix(key, candidate))) continue;
    const entry = getEntry(key);
    if (entry.data === undefined) continue;
    const next = updater(entry.data, key);
    if (next === undefined || next === entry.data) continue;
    setEntry(key, {
      data: next,
      error: null,
      isLoading: false,
      loadedAt: Date.now(),
      version: entry.version + 1,
    });
  }
}

/** Drops a cached entry entirely (e.g. after a delete). */
export function forget(key: string): void {
  cache.delete(key);
  if (typeof window !== 'undefined') void forgetPersistedEntry(key);
  emit();
}

export function clearCache(): void {
  cache.clear();
  if (typeof window !== 'undefined') void clearPersistedEntries();
  emit();
}

/* -------------------------------------------------------------------------- */
/* offline persistence                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Restores persisted reads for `scope` into the live cache.
 *
 * Hydrated entries are marked stale (`loadedAt: 0`), so online the very next
 * `load()` revalidates them: disk is a fallback for a dead connection, never a
 * reason to show something older than the network would have given us. Nothing
 * is applied over data this session already fetched.
 */
async function hydrateCache(): Promise<void> {
  const scope = scopeForWrites();
  const records = await loadPersistedEntries({ scope });
  if (records.length === 0) {
    // Nothing on disk for this session is still an answer, and it is the answer
    // that matters on a first launch: every read may start now.
    markHydrated();
    return;
  }

  hydrating = true;
  try {
    for (const record of records) {
      if (!shouldApplyHydrated(cache.get(record.key), record)) continue;
      const current = cache.get(record.key);
      cache.set(record.key, {
        data: record.data,
        error: null,
        isLoading: false,
        version: current?.version ?? 0,
        loadedAt: 0,
      });
    }
  } finally {
    hydrating = false;
  }
  markHydrated();
  emit();
}

/**
 * Shows a queued create immediately, in the reads it belongs to.
 *
 * A queued *update* needs nothing here: the component that made it already
 * changed the screen, and `load()` refuses to overwrite a resource with a
 * pending write. A queued *create* would otherwise be invisible until it reached
 * the server — "Task added" toast, unchanged list.
 */
function applyQueuedProjection(entry: { path: string; body?: unknown; tempId?: string; createdAt: number }): void {
  const projection = projectQueuedCreate(entry.path, entry.body, entry.tempId, entry.createdAt);
  if (!projection) return;

  for (const key of [...cache.keys()]) {
    if (pathnameOf(key) !== projection.resource) continue;
    const current = cache.get(key);
    if (!current || current.data === undefined) continue;

    const next = insertProjectedEntity(current.data, projection.entity);
    if (next === current.data) continue;
    setEntry(key, { data: next, loadedAt: current.loadedAt });
  }
}

/**
 * Wires the store to the offline layer. Runs once, in the browser only.
 *
 * `useResource` and `mutate` keep working exactly as before for every existing
 * caller; what is added here is persistence and the queue's signals.
 */
function startOfflineBridge(): void {
  onScopeEvent((event) => {
    if (event.type === 'purged' || event.type === 'changed') {
      // A different session: nothing in memory belongs to it.
      clearCache();
      return;
    }
    void hydrateCache();
  });

  subscribeQueue((event) => {
    if (event.type === 'queued') applyQueuedProjection(event.entry);
    if (event.type === 'flushed') {
      // One call, not one per prefix: the queue replays writes in batches, and a
      // batch should drop and refetch once rather than once per affected read.
      if (event.affects.length > 0) void invalidate(event.affects);
    }
  });

  void ensureOfflineSupport();
  // Follows the browser's own connectivity events, which is what clears a stale
  // "unreachable" after a handover without waiting for the next request to fail.
  startNetworkHealth();

  /*
   * A change this page did not make: an automation calling the API, another
   * browser, a CalDAV push landing on the server. Nothing above can see those —
   * every mechanism here is a reaction to a write *we* performed — so the poll in
   * `live-sync.ts` asks the server whether anything moved, and a moved token
   * drops every read and refetches what is mounted. `/api` is the prefix because
   * the question is not "which records changed" but "anything at all did": the
   * token cannot say which, so the safe answer is a full wave.
   */
  startLiveSync({ onChange: () => invalidate(ALL_READ_PREFIXES) });
}

/** Every read this app makes. Dropped whole when the server reports a change. */
const ALL_READ_PREFIXES = ['/api'];

if (typeof window !== 'undefined') startOfflineBridge();

/* -------------------------------------------------------------------------- */
/* mutations                                                                  */
/* -------------------------------------------------------------------------- */

export interface MutationState {
  isPending: boolean;
}

/**
 * Wraps a write. On success it drops what the write changed and wakes every view
 * showing it, which is what keeps the calendar and the task list consistent
 * without any manual plumbing.
 *
 * The drop is `await`ed before `onSuccess` runs. That order matters: an
 * `onSuccess` that refetches (a dialog reloading its own row, say) would
 * otherwise read back through the service worker's still-warm copy and render
 * the pre-write body. The list is passed as one call because `invalidate()`
 * accepts it and one drop/refetch wave is both cheaper and ordered.
 */
export function useMutation<TArgs extends unknown[], TResult = unknown>(
  fn: (...args: TArgs) => Promise<TResult>,
  options: {
    invalidates?: string[];
    /**
     * Drop and refetch even when the write failed.
     *
     * Off by default, because a rejected write changed nothing: refetching every
     * read it would have touched is a burst of requests to be told what the
     * screen already shows.
     *
     * It is right for a write whose failure does not mean nothing happened. A
     * calendar sync is the case in point: the sweep is deliberately unbounded (a
     * provider can legitimately take a minute), so a phone suspending the app
     * mid-sweep aborts it and the caller sees a failure — while the server may
     * have pulled, pushed and stored everything before the response was lost.
     * The user's own "refresh calendars" button then reported a failure and left
     * the stale month on screen, which is exactly the wrong pair of outcomes.
     */
    invalidateOnError?: boolean;
    onSuccess?: (result: TResult, args: TArgs) => void;
    onError?: (message: string) => void;
  } = {},
) {
  const [isPending, setPending] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (...args: TArgs): Promise<TResult | undefined> => {
      setPending(true);
      try {
        const result = await fn(...args);
        const prefixes = options.invalidates ?? [];
        if (prefixes.length > 0) await invalidate(prefixes);
        options.onSuccess?.(result, args);
        return result;
      } catch (error) {
        const prefixes = options.invalidates ?? [];
        if (options.invalidateOnError && prefixes.length > 0) await invalidate(prefixes);
        options.onError?.(errorMessage(error));
        return undefined;
      } finally {
        if (mounted.current) setPending(false);
      }
    },
    [fn, options],
  );

  return { run, isPending } satisfies MutationState & { run: typeof run };
}

/* -------------------------------------------------------------------------- */
/* environment hooks                                                          */
/* -------------------------------------------------------------------------- */

function subscribeNetwork(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

/**
 * Whether the origin can be reached right now.
 *
 * Not `navigator.onLine` alone. That flag says the device has *an* interface,
 * not that the server answers — and the difference is exactly the case that
 * looks broken: handing a phone from Wi-Fi to cellular leaves the flag `true`
 * while the socket on the old interface is dead, so a request hangs until the
 * browser's own timeout decides and the app appears frozen with nothing to say
 * about why. `isReachable()` in `network-health.ts` is the correction: it is set
 * by what requests actually did, so a hang counts as being offline.
 *
 * The two are ANDed rather than one replacing the other. The browser's flag is
 * still the only thing that knows there is no interface at all — a page that is
 * genuinely offline and has made no requests yet must not claim to be online
 * just because nothing has failed — and reachability is the only thing that
 * knows a present interface can be useless.
 */
export function useNetworkOnline(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const unsubscribeBrowser = subscribeNetwork(listener);
      const unsubscribeReachability = subscribeReachability(listener);
      return () => {
        unsubscribeBrowser();
        unsubscribeReachability();
      };
    },
    () => navigator.onLine && isReachable(),
    () => true,
  );
}

/**
 * Whether a write is accepted right now — online, or offline with a durable
 * queue to hold it.
 *
 * This is deliberately NOT `navigator.onLine`. The one caller is
 * `useTaskActions`'s guard ("the app has no queue to put it in"), and that
 * premise is exactly what the offline queue removed: with IndexedDB available, an
 * offline write is accepted, held, replayed, and the failure the guard used to
 * prevent is now the normal path. When IndexedDB is unavailable — private
 * browsing, storage denied — the queue cannot promise to keep anything, so this
 * falls back to the honest answer and the write is refused as it used to be.
 *
 * `useNetworkOnline` above is the truthful connectivity signal for anything that
 * is *about* the connection rather than about accepting a write.
 */
export function useOnline(): boolean {
  return useSyncExternalStore(
    (listener) => {
      let cancelled = false;
      const unsubscribeNetwork = subscribeNetwork(listener);
      const unsubscribeQueue = subscribeQueue(listener);
      // The queue's durability resolves asynchronously (the database opens once
      // per page), and that changes this snapshot.
      void ensureOfflineSupport().then(() => {
        if (!cancelled) listener();
      });
      return () => {
        cancelled = true;
        unsubscribeNetwork();
        unsubscribeQueue();
      };
    },
    () => navigator.onLine || isQueueUsable(),
    () => true,
  );
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const mql = window.matchMedia(query);
      mql.addEventListener('change', listener);
      return () => mql.removeEventListener('change', listener);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** True on a viewport wide enough for the persistent sidebar. */
/**
 * True once the persisted reads for this session have been applied.
 *
 * A screen uses it to decide whether it may start reading yet: before the pass,
 * starting a read means one round trip before the next one can begin, which is
 * how a cold launch ended up serialising `/api/bootstrap`, then `/api/tasks`,
 * then the calendar — every one of them slow, on the launch that is already
 * waiting for the document itself. After the pass the first paint is a
 * synchronous store hit and the network answer arrives as a silent update, so
 * there is nothing left to wait for.
 */
export function useCacheHydrated(): boolean {
  return useSyncExternalStore(subscribe, () => cacheHydrated, () => false);
}

export function useIsDesktop(): boolean {
  return useMediaQuery('(min-width: 1024px)');
}

export function useIsStandalone(): boolean {
  return useSyncExternalStore(
    () => () => undefined,
    () =>
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as { standalone?: boolean }).standalone === true,
    () => false,
  );
}
