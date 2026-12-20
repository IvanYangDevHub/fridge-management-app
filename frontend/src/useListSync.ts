import { useEffect, useRef, useState } from 'react';
import { ListConflict, ListRequestError, type ListScope } from './listRequest';
import { isNetworkError } from './network';
import { readCachedList, writeCachedList, type CacheOwner, type ListName } from './offlineData';

type ListRead<T> = (scope: ListScope, signal: AbortSignal) => Promise<T[]>;
type ListSave<T> = (scope: ListScope, previous: T[], next: T[], signal: AbortSignal) => Promise<T[]>;
export type ListFeedback = { message: string; conflict?: boolean; saved?: boolean };
/**
 * How a save ended. `skipped`: another save was running (without `wait`) or the household closed.
 * `unreachable`: the request never got an answer, so whether the server applied it is unknown (§2.4).
 */
export type SaveOutcome = 'saved' | 'conflict' | 'failed' | 'unreachable' | 'skipped';
export type SaveOptions = {
  /** Wait for a running save to finish instead of skipping this one. */
  wait?: boolean;
  /** Leave the saved toast and non-conflict errors to the caller. Conflicts are reported unless `ownConflict` is set. */
  silent?: boolean;
  /**
   * The caller tells the user about a conflict itself (for example the food the family changed or deleted, §5.7),
   * so the general conflict notice is left out. The list is still reloaded, and a failed reload is still reported.
   */
  ownConflict?: boolean;
};

/** Where this list is cached for opening offline, and who hears about every successful read. */
export type ListOffline = { list: ListName; owner?: CacheOwner; onFetched?: () => void };

type Requests = {
  controller: AbortController;
  revision: number;
  /** The read in flight, resolving to whether it brought the list up to date. */
  reading: Promise<boolean> | null;
  refreshDue: boolean;
  refresh: () => Promise<void>;
  sync: () => Promise<boolean>;
  saving: boolean;
  idle: Promise<void>;
};

const readDenied = (error: unknown) =>
  error instanceof ListRequestError && (error.status === 401 || error.status === 403);

/**
 * One family list, read Network-First: every read goes to the server and, when it succeeds, refreshes the cached copy
 * and its time. A read that cannot reach the server before anything is shown falls back to the cached copy, or
 * marks the list `unreachable` when there is none (§3.1).
 */
export function useListSync<T>({ householdId, code }: ListScope, read: ListRead<T>, save: ListSave<T>,
  savedMessage: string, report: (feedback: ListFeedback) => void, offline: ListOffline = { list: 'inventory' }) {
  const [entries, setEntries] = useState<T[]>([]);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  /** When the shown entries were last read from the server (ms), cached or not. */
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const requests = useRef<Requests>(null);
  const latest = useRef(entries);
  latest.current = entries;
  const offlineNow = useRef(offline);
  offlineNow.current = offline;
  const owner = offline.owner && `${offline.owner.userId}:${offline.owner.householdId}`;
  function show(next: T[]) {
    latest.current = next;
    setEntries(next);
  }

  useEffect(() => {
    if (!householdId && !code) return;

    const controller = new AbortController();
    const state: Requests = { controller, revision: 0, reading: null, saving: false, refreshDue: true, refresh, sync, idle: Promise.resolve() };
    requests.current = state;
    const { list, owner: cacheOwner } = offlineNow.current;
    let loaded = false;
    setReady(false);
    setLoadError('');
    setPending(false);
    setUnreachable(false);
    setFetchedAt(null);

    /** One read from the server. Resolves to whether the list is now up to date; a closed household counts as done. */
    async function fetchList() {
      const revision = state.revision;
      try {
        const result = await read({ householdId, code }, controller.signal);
        if (controller.signal.aborted) return true;
        // A save changed the list meanwhile; the read after that save brings it up to date.
        if (revision !== state.revision) return true;
        const now = Date.now();
        show(result);
        setReady(true);
        setLoadError('');
        setUnreachable(false);
        setFetchedAt(now);
        loaded = true;
        if (cacheOwner) writeCachedList(cacheOwner, list, result, now);
        offlineNow.current.onFetched?.();
        return true;
      } catch (error) {
        if (controller.signal.aborted) return true;
        if (revision !== state.revision) return false;
        if (!loaded && isNetworkError(error)) {
          const cached = cacheOwner && readCachedList<T>(cacheOwner, list);
          if (cached) {
            show(cached.entries);
            setFetchedAt(cached.fetchedAt);
            setReady(true);
            loaded = true;
          } else setUnreachable(true);
        } else if (!loaded || readDenied(error)) {
          loaded = false;
          setReady(false);
          setUnreachable(false);
          setLoadError((error as Error).message);
        }
        return false;
      }
    }

    async function refresh() {
      if (!state.refreshDue || controller.signal.aborted || state.reading || state.saving) return;
      state.refreshDue = false;
      state.reading = fetchList();
      await state.reading;
      state.reading = null;
      void refresh();
    }

    /** Reads now, after any read already in flight, and tells whether the list is up to date (§1.4). */
    async function sync() {
      await state.reading;
      return fetchList();
    }

    void refresh();
    const timer = householdId ? setInterval(() => {
      state.refreshDue = true;
      void refresh();
    }, 15_000) : undefined;
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [householdId, code, read, owner]);

  /** Saves one change. `next` may be computed from the newest entries, which is what queued saves need. */
  async function update(next: T[] | ((current: T[]) => T[]), options: SaveOptions = {}): Promise<SaveOutcome> {
    const state = requests.current!;
    if (state.saving && !options.wait) return 'skipped';
    while (state.saving) await state.idle;
    const { signal } = state.controller;
    if (signal.aborted || state !== requests.current) return 'skipped';
    const scope = { householdId, code };
    let finish!: () => void;
    state.idle = new Promise((resolve) => { finish = resolve; });
    state.saving = true;
    state.revision += 1;
    setPending(true);
    const previous = latest.current;
    const wanted = typeof next === 'function' ? next(previous) : next;

    try {
      const result = await save(scope, previous, wanted, signal);
      if (signal.aborted) return 'skipped';
      show(result);
      if (!options.silent) report({ message: savedMessage, saved: true });
      return 'saved';
    } catch (error) {
      if (signal.aborted) return 'skipped';
      const conflict = error instanceof ListConflict;
      if (conflict ? !options.ownConflict : !options.silent) {
        report({ message: conflict ? '清單已被其他成員更新，正在重新載入…' : (error as Error).message, conflict });
      }
      // Without a network there is nothing to reload, and the server may or may not have applied the change.
      if (isNetworkError(error)) return 'unreachable';
      if (!householdId) return conflict ? 'conflict' : 'failed';

      try {
        const reloaded = await read(scope, signal);
        if (signal.aborted) return 'skipped';
        show(reloaded);
        if (conflict && !options.ownConflict) report({ message: '清單已被其他成員更新，已重新載入。請確認後再操作。', conflict });
      } catch (reloadError) {
        if (signal.aborted) return 'skipped';
        if (readDenied(reloadError)) {
          setReady(false);
          setLoadError((reloadError as Error).message);
        }
        if (conflict) report({ message: '清單已被其他成員更新。暫時無法載入，請稍後再試。', conflict });
      }
      return conflict ? 'conflict' : 'failed';
    } finally {
      state.saving = false;
      finish();
      if (!signal.aborted) setPending(false);
      void state.refresh();
    }
  }

  async function reload() {
    const state = requests.current!;
    state.refreshDue = true;
    await state.refresh();
  }

  /** Brings the list up to date after the connection returns; true when there is no list to read. */
  function sync() {
    return requests.current?.sync() ?? Promise.resolve(true);
  }

  /** The newest entries, including a save that finished after the last render. */
  const current = () => latest.current;

  return { entries, loadError, pending, ready, unreachable, fetchedAt, update, reload, sync, current };
}
