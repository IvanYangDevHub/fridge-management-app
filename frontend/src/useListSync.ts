import { useEffect, useRef, useState } from 'react';
import { ListConflict, ListRequestError, type ListScope } from './listRequest';
import { isNetworkError } from './network';
import { clearCachedRecipes, readCachedList, writeCachedList, type CacheOwner, type ListName } from './offlineData';

/** `current()` turns false once the reconnect that asked is superseded: the read then tells the app nothing. */
type ListRead<T> = (scope: ListScope, signal: AbortSignal, current?: () => boolean) => Promise<T[]>;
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
  /** Hears why a save failed (the server's error message), for a caller that reports it itself. */
  onError?: (message: string) => void;
};

/**
 * Where this list is cached for opening offline, who hears about every successful read, and who hears, right as the
 * cached recommendations go, that the household refused this list (403).
 */
export type ListOffline = { list: ListName; owner?: CacheOwner; onFetched?: () => void; onRefused?: () => void };

/**
 * How one read ended. `applied`: it is what the list shows now. `superseded`: a read sent later was shown first, so
 * this older answer was dropped. `stale`: a save or an applied change came in meanwhile, so the answer was dropped.
 * `closed`: the household (or the account owning the cache) changed.
 */
export type ReadResult = 'applied' | 'superseded' | 'stale' | 'failed' | 'closed';
/** How a local change went: shown now, dropped (`false`: another household), or waiting for a stuck save to end. */
export type Applied = 'applied' | false | { settled: Promise<'applied' | false> };
type Deferred<T> = { change: (current: T[]) => T[]; settle: (result: 'applied' | false) => void };

/**
 * One household's requests, from the moment its list is opened until another household (or cache owner) replaces it.
 * Outside this hook it is an opaque token: work started for one household compares tokens, never household IDs, so it
 * can never touch the list of the household open now.
 */
type Requests<T> = {
  controller: AbortController;
  revision: number;
  /** The read in flight. */
  reading: Promise<ReadResult> | null;
  refreshDue: boolean;
  refresh: () => Promise<void>;
  sync: (live?: () => boolean) => Promise<boolean>;
  saving: boolean;
  idle: Promise<void>;
  /** Every read gets the next number when it is sent; `appliedSeq` is the newest one shown (or denied, see `denied`). */
  readSeq: number;
  appliedSeq: number;
  /** The newest answer recorded was a 401/403: older answers, even successful ones, must not undo it. */
  denied: boolean;
  /**
   * When this household's list shown now was read from the server (from its cache or not); null until a read or the
   * cached copy has shown it. Without that snapshot there is nothing of this household's to merge a change into.
   */
  fetchedAt: number | null;
  list: ListName;
  cacheOwner?: CacheOwner;
  fetchList: () => Promise<ReadResult>;
  /** Changes waiting for the running save to end (see `apply`). */
  deferred: Deferred<T>[];
};
export type ListToken = { readonly readSeq: number; readonly appliedSeq: number };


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
  const requests = useRef<Requests<T>>(null);
  const latest = useRef(entries);
  latest.current = entries;
  const offlineNow = useRef(offline);
  offlineNow.current = offline;
  const owner = offline.owner && `${offline.owner.userId}:${offline.owner.householdId}`;
  function show(next: T[]) {
    latest.current = next;
    setEntries(next);
  }
  /** Refused (403): the household's recommendations go, cached and shown alike (§3.2), whichever page is open. */
  function refused(error: unknown, cacheOwner?: CacheOwner) {
    if (!(error instanceof ListRequestError && error.status === 403)) return;
    if (cacheOwner) clearCachedRecipes(cacheOwner);
    offlineNow.current.onRefused?.();
  }

  useEffect(() => {
    if (!householdId && !code) return;

    const controller = new AbortController();
    const { list, owner: cacheOwner } = offlineNow.current;
    const state: Requests<T> = { controller, revision: 0, reading: null, saving: false, refreshDue: true, refresh, sync, idle: Promise.resolve(),
      readSeq: 0, appliedSeq: 0, denied: false, fetchedAt: null, list, cacheOwner, fetchList, deferred: [] };
    requests.current = state;
    let loaded = false;
    // Nothing of the household (or cache owner) open before stays: its list is not this one's (§3.3).
    show([]);
    setReady(false);
    setLoadError('');
    setPending(false);
    setUnreachable(false);
    setFetchedAt(null);

    /**
     * One read from the server: every GET of this list goes through here. `live` is the reconnect that sent it: once
     * superseded, neither its answer nor its failure changes anything (the newer reconnect reads for itself).
     */
    async function fetchList(live?: () => boolean): Promise<ReadResult> {
      const seq = ++state.readSeq;
      const revision = state.revision;
      try {
        const result = await read({ householdId, code }, controller.signal, live);
        if (controller.signal.aborted) return 'closed';
        // The reconnect that sent it was superseded (or the connection dropped again) meanwhile: its answer, however
        // late, neither shows, caches nor timestamps anything, nor tells the app the server is reachable.
        if (live && !live()) return 'failed';
        // A save changed the list meanwhile; the read after that save brings it up to date.
        if (revision !== state.revision) return 'stale';
        // A read sent later has already been shown (or denied); this older answer must not replace it.
        if (seq < state.appliedSeq) return superseded();
        state.appliedSeq = seq;
        state.denied = false;
        const now = Date.now();
        state.fetchedAt = now;
        show(result);
        setReady(true);
        setLoadError('');
        setUnreachable(false);
        setFetchedAt(now);
        loaded = true;
        if (cacheOwner) writeCachedList(cacheOwner, list, result, now);
        offlineNow.current.onFetched?.();
        return 'applied';
      } catch (error) {
        if (controller.signal.aborted) return 'closed';
        if (live && !live()) return 'failed';
        if (revision !== state.revision) return 'failed';
        // A read sent later has already been shown (or denied); this older failure must not replace it.
        if (seq < state.appliedSeq) return superseded();
        if (!loaded && isNetworkError(error)) {
          const cached = cacheOwner && readCachedList<T>(cacheOwner, list);
          if (cached) {
            show(cached.entries);
            state.fetchedAt = cached.fetchedAt;
            setFetchedAt(cached.fetchedAt);
            setReady(true);
            loaded = true;
          } else setUnreachable(true);
        } else if (!loaded || readDenied(error)) {
          // Access was taken away: an older read answering later must not show the list again.
          if (readDenied(error)) {
            state.appliedSeq = seq;
            state.denied = true;
          }
          loaded = false;
          setReady(false);
          setUnreachable(false);
          setLoadError((error as Error).message);
          // Refused, the household's recommendations go too; a list that merely failed to load keeps them.
          refused(error, cacheOwner);
        }
        return 'failed';
      }
    }

    /** An older answer dropped: the list shown is the newest one, unless the newest answer was a denial. */
    function superseded(): ReadResult {
      return state.denied ? 'failed' : 'superseded';
    }

    async function refresh() {
      if (!state.refreshDue || controller.signal.aborted || state.reading || state.saving) return;
      state.refreshDue = false;
      state.reading = fetchList();
      await state.reading;
      state.reading = null;
      void refresh();
    }

    /**
     * Reads now, after any read already in flight, and tells whether the list is up to date (§1.4). A read dropped
     * because of a save is read again (a few times), so a reconnect never ends without fresh data. `live` is that
     * reconnect's lifetime, carried by every read it sends.
     */
    async function sync(live?: () => boolean) {
      await state.reading;
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await fetchList(live);
        if (result !== 'stale') return result !== 'failed';
      }
      return false;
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
      // A read sent while saving holds the list from before this save.
      state.revision += 1;
      show(result);
      if (!options.silent) report({ message: savedMessage, saved: true });
      return 'saved';
    } catch (error) {
      if (signal.aborted) return 'skipped';
      const conflict = error instanceof ListConflict;
      options.onError?.((error as Error).message);
      if (conflict ? !options.ownConflict : !options.silent) {
        report({ message: conflict ? '清單已被其他成員更新，正在重新載入…' : (error as Error).message, conflict });
      }
      // Without a network there is nothing to reload, and the server may or may not have applied the change.
      if (isNetworkError(error)) return 'unreachable';
      if (!householdId) return conflict ? 'conflict' : 'failed';
      // A refused write already says this household's recommendations are no longer ours, even if the reload fails.
      refused(error, state.cacheOwner);

      const reloaded = await state.fetchList();
      if (reloaded === 'closed') return 'skipped';
      if (reloaded !== 'failed') {
        if (conflict && !options.ownConflict) report({ message: '清單已被其他成員更新，已重新載入。請確認後再操作。', conflict });
      } else if (conflict) report({ message: '清單已被其他成員更新。暫時無法載入，請稍後再試。', conflict });
      return conflict ? 'conflict' : 'failed';
    } finally {
      // Changes that gave up waiting for this save go on top of whatever the list holds now.
      for (const { change, settle } of state.deferred.splice(0)) {
        if (state !== requests.current || signal.aborted) settle(false);
        else {
          applyNow(state, change);
          // Like an immediate apply, read the server's list again so the merged list and its cache are reconciled.
          state.refreshDue = true;
          settle('applied');
        }
      }
      state.saving = false;
      finish();
      if (!signal.aborted) setPending(false);
      void state.refresh();
    }
  }

  /**
   * Shows a change that the server has already made (no request), cached for the same owner as the list. Before this
   * household's list was shown at all (from the server or its cache) there is nothing to merge into: the change is
   * neither shown nor cached, and the next read brings it.
   */
  function applyNow(state: Requests<T>, change: (current: T[]) => T[]) {
    // A read sent before this change does not have it.
    state.revision += 1;
    if (state.fetchedAt === null) return;
    const next = change(latest.current);
    show(next);
    if (state.cacheOwner) writeCachedList(state.cacheOwner, state.list, next, state.fetchedAt);
  }

  /** Resolves to true once the running save ends, or to false when `deadline` comes first. */
  function idleBefore(state: Requests<T>, deadline: number) {
    if (deadline === Infinity) return state.idle.then(() => true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
      void state.idle.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  /**
   * Shows a change the server already made elsewhere (a whole batch moved by #58) without sending anything, then reads
   * the list again in the background. A save in flight answers with the list from before, so the change waits for it;
   * past `deadline` the change is queued instead and `settled` tells when the save's end showed it.
   * `token` is the household the change belongs to: once another one is open, nothing is shown and it returns false.
   */
  async function apply(change: (current: T[]) => T[], token: ListToken, deadline = Infinity): Promise<Applied> {
    const state = token as Requests<T>;
    const live = () => requests.current === state && !state.controller.signal.aborted;
    if (!live()) return false;
    while (state.saving) {
      const idle = await idleBefore(state, deadline);
      if (!live()) return false;
      if (!idle && state.saving) {
        let settle!: (result: 'applied' | false) => void;
        const settled = new Promise<'applied' | false>((resolve) => { settle = resolve; });
        state.deferred.push({ change, settle });
        return { settled };
      }
    }
    applyNow(state, change);
    state.refreshDue = true;
    void state.refresh();
    return 'applied';
  }

  /** The household open now, for `apply` and `syncLatest`. */
  const token = (): ListToken => requests.current!;

  /**
   * Reads the list after any running save and tells whether the list shown now is the server's newest. A read dropped
   * by a save is read again, up to three times. `closed` once another household is open.
   */
  async function syncLatest(token: ListToken): Promise<ReadResult> {
    const state = token as Requests<T>;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (requests.current !== state || state.controller.signal.aborted) return 'closed';
      while (state.saving) await state.idle;
      const result = await state.fetchList();
      // Shown (or newer shown) and not aborted: this household is still the open one.
      if (result === 'applied' || result === 'superseded') return 'applied';
      if (result !== 'stale') return result;
    }
    return 'stale';
  }

  async function reload() {
    const state = requests.current!;
    state.refreshDue = true;
    await state.refresh();
  }

  /**
   * Brings the list up to date after the connection returns; true when there is no list to read. `live()` is false once
   * that reconnect is superseded, so its reads no longer tell the app the network is gone.
   */
  function sync(live?: () => boolean) {
    return requests.current?.sync(live) ?? Promise.resolve(true);
  }

  /** The newest entries, including a save that finished after the last render. */
  const current = () => latest.current;

  return { entries, loadError, pending, ready, unreachable, fetchedAt, update, reload, sync, current, token, apply, syncLatest };
}
