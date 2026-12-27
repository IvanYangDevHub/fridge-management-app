/// <reference types="vite-plugin-pwa/vanillajs" />
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { useAnnouncer, useHeightVariable } from './offline';

type ServiceWorkerUpdate = {
  /** A new version is installed and waiting, and the family has not put it off. */
  available: boolean;
  /** "稍後": not again while the app stays open; the next launch uses the new version anyway. */
  dismiss: () => void;
  /** Lets the waiting version take over; the page reloads once it does. */
  apply: () => Promise<void>;
};

/** Asked before the new version reloads the page: unsaved household edits are kept unless the family discards them. */
export const LeaveContext = createContext<() => boolean>(() => true);

export const UpdateContext = createContext<ServiceWorkerUpdate>({ available: false, dismiss: () => {}, apply: () => Promise.resolve() });

/** Registers the service worker once for the whole app (registerType 'prompt': nothing reloads by itself). */
export function useServiceWorkerUpdate(): ServiceWorkerUpdate {
  const [waiting, setWaiting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const update = useRef<(reloadPage?: boolean) => Promise<void>>(null);
  useEffect(() => {
    update.current = registerSW({ onNeedRefresh: () => setWaiting(true) });
  }, []);
  return { available: waiting && !dismissed, dismiss: () => setDismissed(true), apply: () => update.current!(true) };
}

/** How long "更新中…" waits for the new version to take over before saying it could not. */
const takeOverTimeout = 10_000;

/** §4: the light "有新版本可用" prompt above the tab bar, never moving focus or reloading on its own. */
export function UpdatePrompt() {
  const sw = useContext(UpdateContext);
  const leave = useContext(LeaveContext);
  const [updating, setUpdating] = useState(false);
  const [failed, setFailed] = useState(false);
  const [silent, announce] = useAnnouncer();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const height = useHeightVariable('--update-h');
  useEffect(() => () => clearTimeout(timer.current), []);

  async function update() {
    if (updating || !leave()) return;
    setUpdating(true);
    try {
      if (!navigator.onLine) throw new Error('offline');
      await sw.apply();
      // Taking over reloads the page; still being here afterwards means it did not happen.
      await new Promise((resolve) => { timer.current = setTimeout(resolve, takeOverTimeout); });
    } catch {
      // Reported below, like a take-over that never came.
    }
    setUpdating(false);
    setFailed(true);
    announce();
  }

  if (!sw.available) return null;
  return <div ref={height} className="update-prompt" role="region" aria-label="版本更新">
    <p role="status">有新版本可用</p>
    <div className="update-actions">
      <button type="button" className="btn ghost" onClick={sw.dismiss}>稍後</button>
      <button type="button" className="btn primary" aria-disabled={updating || undefined} onClick={() => void update()}>
        {updating ? '更新中…' : '更新'}
      </button>
    </div>
    {failed && <p className="update-error" role="status">{silent ? '' : '目前沒有網路，連線後再更新。'}</p>}
  </div>;
}
