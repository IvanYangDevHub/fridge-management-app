import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { NETWORK_ERROR_EVENT } from './network';
import { icons } from './ui';

/**
 * The app's single connection state (§1.4).
 * - `offline`: no network (an `offline` event, `navigator.onLine === false` at start, or a request that never reached the server).
 * - `syncing`: the connection came back and both lists are being read again.
 * - `failed`: connected, but the lists could not be brought up to date.
 * - `done` / `leaving`: up to date; the bar says so for 2 s, then fades out.
 */
export type ConnectionStatus = 'online' | 'offline' | 'syncing' | 'failed' | 'done' | 'leaving';
export type Connection = {
  status: ConnectionStatus;
  /** Writes are locked while offline, syncing or failed to sync (§2). */
  readOnly: boolean;
  /** Reads everything again; one run at a time, shared by every trigger. Resolves to whether it succeeded. */
  reconnect: () => Promise<boolean>;
};

const settleDelay = 2000;
const fadeDuration = 180;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/**
 * `sync` reads everything again; `live()` stays true only while the network has not dropped since this run began, so a
 * read inside it (the household list) can tell its answer belongs to a connection that is gone (§其他掛載邊界).
 */
export function useConnection(sync: (live: () => boolean) => Promise<boolean>, startOffline = false): Connection {
  const [status, setStatus] = useState<ConnectionStatus>(() => startOffline || !navigator.onLine ? 'offline' : 'online');
  const current = useRef(status);
  /** The run in flight, shared by every trigger; let go once the network drops, so it only ever belongs to the connection now. */
  const running = useRef<{ promise: Promise<boolean>; abandon: () => void } | null>(null);
  // Bumped when the network drops, so a sync that started before cannot report the connection as back.
  const generation = useRef(0);
  /**
   * A request outside the sync (a household section, a background read) could not reach the server while it ran: the
   * sync cannot tell it from its own failures, so it is held until the sync ends, and a sync that succeeds still ends
   * offline (§1.4), leaving a retry that reads everything again.
   */
  const missed = useRef(false);
  const syncNow = useRef(sync);
  syncNow.current = sync;

  const change = useCallback((next: ConnectionStatus) => {
    current.current = next;
    setStatus(next);
  }, []);

  const reconnect = useCallback(() => {
    // A run begun before the network dropped again belongs to a connection that is gone: lost() let it go, so it never
    // stands in for a new one.
    if (running.current) return running.current.promise;
    if (current.current !== 'offline' && current.current !== 'failed') return Promise.resolve(true);
    const run = generation.current;
    const live = () => generation.current === run;
    missed.current = false;
    change('syncing');
    // Once the network drops again the run is over for whoever waits on it, even with its requests still unanswered: a
    // retry button pressed for it is free again for the next connection's run.
    let abandon = () => {};
    const superseded = new Promise<boolean>((resolve) => { abandon = () => resolve(false); });
    // A sync that throws or rejects counts as failed, so the bar leaves "syncing" and retrying starts a new run.
    const synced = new Promise<boolean>((resolve) => resolve(syncNow.current(live))).catch(() => false);
    const promise = Promise.race([synced, superseded]).then((ok) => {
      // A run the network dropped during was already let go by lost(); otherwise it is still the one running.
      if (!live()) return false;
      running.current = null;
      // Every failed request of the sync itself makes it fail; one that succeeds missed another request's failure.
      const reached = ok && !missed.current;
      change(reached ? 'done' : ok || !navigator.onLine ? 'offline' : 'failed');
      return reached;
    });
    running.current = { promise, abandon };
    return promise;
  }, [change]);

  useEffect(() => {
    function lost() {
      generation.current++;
      running.current?.abandon();
      running.current = null;
      change('offline');
    }
    // A sync reads through the same requests; its own failures are reported by its result instead.
    const failedRequest = () => {
      if (current.current === 'syncing') missed.current = true;
      else change('offline');
    };
    const back = () => void reconnect();
    const visible = () => { if (document.visibilityState === 'visible') void reconnect(); };
    window.addEventListener('offline', lost);
    window.addEventListener('online', back);
    window.addEventListener(NETWORK_ERROR_EVENT, failedRequest);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('offline', lost);
      window.removeEventListener('online', back);
      window.removeEventListener(NETWORK_ERROR_EVENT, failedRequest);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [change, reconnect]);

  useEffect(() => {
    if (status !== 'done' && status !== 'leaving') return;
    const delay = status === 'done' ? settleDelay : fadeDuration;
    const next = status === 'done' && !reducedMotion() ? 'leaving' : 'online';
    const timer = setTimeout(() => change(next), delay);
    return () => clearTimeout(timer);
  }, [status, change]);

  return { status, readOnly: status === 'offline' || status === 'syncing' || status === 'failed', reconnect };
}

/** Empties a live region, then writes it again 50 ms later, so a repeated message is still announced. */
export function useAnnouncer() {
  const [silent, setSilent] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const announce = useCallback(() => {
    clearTimeout(timer.current);
    setSilent(true);
    timer.current = setTimeout(() => setSilent(false), 50);
  }, []);
  return [silent, announce] as const;
}

export type WriteLock = {
  readOnly: boolean;
  /** Call first in every write handler: while read-only it cancels the event, says why and returns true. */
  block: (event?: SyntheticEvent) => boolean;
  /** The id of the live region that explains the lock. */
  describedBy: string;
};

export const OfflineContext = createContext<WriteLock>({ readOnly: false, block: () => false, describedBy: 'offline-status' });
export const useWriteLock = () => useContext(OfflineContext);

/** Inside a panel the page behind is hidden from assistive technology, so the panel explains the lock itself. */
export function useSheetLock(): WriteLock & { silent: boolean } {
  const { readOnly } = useWriteLock();
  const [silent, announce] = useAnnouncer();
  const block = (event?: SyntheticEvent) => {
    if (!readOnly) return false;
    event?.preventDefault();
    announce();
    return true;
  };
  return { readOnly, block, describedBy: 'sheet-offline-note', silent };
}

/**
 * Attributes for a write control (§2.1). A request in flight keeps the native `disabled` (and its spinner);
 * otherwise read-only means `aria-disabled` with the reason, so the control keeps its focus and explains itself.
 * Online, the control's own `disabled` conditions apply unchanged.
 */
export function lockProps(lock: WriteLock, inFlight = false, disabled = false, describedBy?: string) {
  const locked = lock.readOnly && !inFlight;
  return {
    disabled: inFlight || (!lock.readOnly && disabled),
    'aria-disabled': locked || undefined,
    'aria-describedby': locked ? [describedBy, lock.describedBy].filter(Boolean).join(' ') : describedBy,
  };
}

/** Keeps a CSS variable on the shell equal to an element's height while the element is shown. */
export function useHeightVariable(name: string) {
  const observer = useRef<ResizeObserver | null>(null);
  const shell = useRef<HTMLElement | null>(null);
  return useCallback((element: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) {
      shell.current?.style.removeProperty(name);
      return;
    }
    shell.current = element.closest<HTMLElement>('.shell');
    if (typeof ResizeObserver === 'undefined') return;
    observer.current = new ResizeObserver(() => shell.current?.style.setProperty(name, `${element.offsetHeight}px`));
    observer.current.observe(element);
  }, [name]);
}

const pad = (value: number) => String(value).padStart(2, '0');

/** §1.3: the time in the device's own time zone, as 今天 / 昨天 HH:mm, M/D HH:mm this year, or Y/M/D HH:mm. */
export function formatUpdated(timestamp: number, now = new Date()) {
  const date = new Date(timestamp);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day(date) === day(now)) return `今天 ${time}`;
  if (day(date) === day(yesterday)) return `昨天 ${time}`;
  const monthDay = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? `${monthDay} ${time}` : `${date.getFullYear()}/${monthDay} ${time}`;
}

/** §1.3: ISO 8601 with the device's offset, from the same timestamp as the shown text. */
export function isoWithOffset(timestamp: number) {
  const date = new Date(timestamp);
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${zone}`;
}

const Updated = ({ at }: { at: number }) => <time dateTime={isoWithOffset(at)}>{formatUpdated(at)}</time>;

/** Moves focus from a control about to disappear to the page's heading, so it does not fall to the body. */
export function focusPageHeading(control: HTMLElement | null) {
  if (!control || document.activeElement !== control) return;
  document.querySelector<HTMLElement>('main h1')?.focus();
}

/** §1: the bar at the top of the lists while offline, syncing, failed to sync, or just updated. */
export function OfflineBar({ connection, updatedAt, silent }: { connection: Connection; updatedAt: number | null; silent: boolean }) {
  const { status } = connection;
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, announceFailure] = useAnnouncer();
  const button = useRef<HTMLButtonElement>(null);
  const height = useHeightVariable('--offline-h');

  async function retry() {
    if (retrying || status === 'syncing') return;
    setRetrying(true);
    const ok = await connection.reconnect();
    if (ok) focusPageHeading(button.current);
    else announceFailure();
    setRetrying(false);
  }

  if (status === 'online') return null;
  const syncing = status === 'syncing';
  const done = status === 'done' || status === 'leaving';
  const failed = status === 'failed';
  const text = silent || (failed && retryFailed) ? null : syncing ? <>
    <strong>已恢復連線，正在更新資料…</strong>
    {updatedAt !== null && <span className="offline-note">畫面仍是 <Updated at={updatedAt} /> 的資料</span>}
  </> : done ? <strong>已更新至最新資料</strong> : failed ? <>
    <strong>已恢復連線，但無法更新資料</strong>
    <span className="offline-note">目前仍顯示上次的清單，暫時只能瀏覽</span>
  </> : <>
    <strong>離線模式</strong>
    {updatedAt !== null && <><span className="offline-sep">・</span><span>最後更新 <Updated at={updatedAt} /></span></>}
    <span className="offline-note">目前僅供瀏覽，連線後可編輯</span>
  </>;
  const state = syncing ? ' is-syncing' : done ? ` is-done${status === 'leaving' ? ' is-leaving' : ''}` : '';
  return <div ref={height} className={`offline-bar${state}`} id="offline-status" role="status">
    {syncing ? <i className="spinner" aria-hidden="true" /> : done ? icons.check : icons.wifiOff}
    <div className="offline-text">{text}</div>
    {(failed || retrying) && <button ref={button} type="button" className="btn secondary" aria-disabled={retrying || undefined}
      onClick={() => void retry()}>{retrying ? '重試中…' : '重試'}</button>}
  </div>;
}

const minimumBusy = 600;

/** §3.1 / §3.2: an offline notice with a retry button whose result is announced right below it. */
export function OfflineRetry({ icon, title, text, retry, hint, takeFocus = false }: {
  icon: ReactNode; title: string; text: string; retry: () => Promise<boolean>; hint?: string; takeFocus?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const running = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const card = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    // Replacing content that held focus leaves it on the body; it goes to this notice instead (§3.2).
    if (takeFocus && document.activeElement === document.body) heading.current!.focus();
    // Once the connection is back this notice gives way to the content: focus that goes with it (on its heading or its
    // button) moves to the page heading; focus the family put elsewhere stays there.
    const notice = card.current!;
    return () => {
      if (notice.contains(document.activeElement)) document.querySelector<HTMLElement>('main h1')?.focus();
    };
  }, []);

  async function press() {
    if (running.current) return;
    running.current = true;
    clearTimeout(timer.current);
    setFeedback('');
    setBusy(true);
    const started = Date.now();
    const ok = await retry();
    const wait = minimumBusy - (Date.now() - started);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    running.current = false;
    setBusy(false);
    if (ok) return;
    timer.current = setTimeout(() => setFeedback('仍然沒有網路，請連線後再試。'), 50);
  }

  return <div ref={card} className="card empty offline-empty">
    <div className="empty-icon">{icon}</div>
    <h2 ref={heading} tabIndex={-1}>{title}</h2>
    <p>{text}</p>
    <button ref={button} type="button" className={`btn primary${busy ? ' is-busy' : ''}`} aria-disabled={busy || undefined}
      onClick={() => void press()}>{busy ? <><i className="spinner" aria-hidden="true" />重試中…</> : '重試'}</button>
    <p className="empty-feedback" role="status">{feedback}</p>
    {hint && <p className="offline-hint">{hint}</p>}
  </div>;
}
