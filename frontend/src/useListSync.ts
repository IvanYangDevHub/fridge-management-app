import { useEffect, useRef, useState } from 'react';
import { ListConflict, ListRequestError, type ListScope } from './listRequest';

type ListRead<T> = (scope: ListScope, signal: AbortSignal) => Promise<T[]>;
type ListSave<T> = (scope: ListScope, previous: T[], next: T[], signal: AbortSignal) => Promise<T[]>;
export type ListFeedback = { message: string; conflict?: boolean; saved?: boolean };
/** How a save ended. `skipped`: another save was running (without `wait`) or the household closed. */
export type SaveOutcome = 'saved' | 'conflict' | 'failed' | 'skipped';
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

type Requests = {
  controller: AbortController;
  revision: number;
  reading: boolean;
  refreshDue: boolean;
  refresh: () => Promise<void>;
  saving: boolean;
  idle: Promise<void>;
};

const readDenied = (error: unknown) =>
  error instanceof ListRequestError && (error.status === 401 || error.status === 403);

export function useListSync<T>({ householdId, code }: ListScope, read: ListRead<T>, save: ListSave<T>,
  savedMessage: string, report: (feedback: ListFeedback) => void) {
  const [entries, setEntries] = useState<T[]>([]);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState(false);
  const requests = useRef<Requests>(null);
  const latest = useRef(entries);
  latest.current = entries;
  function show(next: T[]) {
    latest.current = next;
    setEntries(next);
  }

  useEffect(() => {
    if (!householdId && !code) return;

    const controller = new AbortController();
    const state: Requests = { controller, revision: 0, reading: false, saving: false, refreshDue: true, refresh, idle: Promise.resolve() };
    requests.current = state;
    let loaded = false;
    setReady(false);
    setLoadError('');
    setPending(false);

    async function refresh() {
      if (!state.refreshDue || controller.signal.aborted || state.reading || state.saving) return;
      state.refreshDue = false;
      state.reading = true;
      const revision = state.revision;
      try {
        const result = await read({ householdId, code }, controller.signal);
        if (controller.signal.aborted || revision !== state.revision) return;
        show(result);
        setReady(true);
        setLoadError('');
        loaded = true;
      } catch (error) {
        if (controller.signal.aborted || revision !== state.revision) return;
        if (!loaded || readDenied(error)) {
          loaded = false;
          setReady(false);
          setLoadError((error as Error).message);
        }
      } finally {
        state.reading = false;
        void refresh();
      }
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
  }, [householdId, code, read]);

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

  /** The newest entries, including a save that finished after the last render. */
  const current = () => latest.current;

  return { entries, loadError, pending, ready, update, reload, current };
}
