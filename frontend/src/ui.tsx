import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLocation } from 'react-router';
import { PAIRING_CODE_REJECTED } from './listRequest';
import { lockProps, OfflineRetry, useWriteLock } from './offline';
import { useFallbackEscape, useKeyboardInset } from './sheetDialog';
import type { ShellApp } from './Shell';

const svg = (strokeWidth: number, children: ReactNode) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
  strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;

export const icons = {
  camera: svg(1.75, <><path d="M3.5 8.5A1.5 1.5 0 0 1 5 7h2.2l1.6-2.5h6.4L16.8 7H19a1.5 1.5 0 0 1 1.5 1.5v9.5A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18z"/><circle cx="12" cy="13" r="3.5"/></>),
  mic: svg(1.75, <><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/></>),
  micOff: svg(1.75, <><path d="M15 9.5V6a3 3 0 0 0-5.6-1.5M9 9v2a3 3 0 0 0 4.9 2.3"/><path d="M18.5 11a6.5 6.5 0 0 1-.9 3.3M5.5 11a6.5 6.5 0 0 0 10.2 5.4M12 17.5V21M8.5 21h7M3 3l18 18"/></>),
  receipt: svg(1.75, <><path d="M6 2.5h12v19l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5-2 1.5z"/><path d="M9 7.5h6M9 11.5h6M9 15.5h3.5"/></>),
  qr: svg(1.75, <><rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1"/><path d="M14 14h2.5v2.5H14zM18 18h2.5v2.5H18zM14 20.5h2M20.5 14v2"/></>),
  stop: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/></svg>,
  chevron: svg(1.75, <><path d="m9 6 6 6-6 6"/></>),
  back: svg(1.75, <><path d="m15 6-6 6 6 6"/></>),
  lock: svg(1.75, <><rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/></>),
  ban: svg(1.75, <><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></>),
  clock: svg(1.75, <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>),
  people: svg(1.75, <><circle cx="9" cy="8.5" r="3"/><path d="M3.5 19.5a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9.5" r="2.5"/><path d="M15.5 14.6a4.5 4.5 0 0 1 5 4.9"/></>),
  today: svg(1.75, <><rect x="3.5" y="5" width="17" height="15.5" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4M9 15l2 2 4-4" /></>),
  inventory: svg(1.75, <><rect x="5.5" y="2.5" width="13" height="19" rx="2.5" /><path d="M5.5 10h13M9 5.5v2M9 13v3" /></>),
  shopping: svg(1.75, <><path d="M3.5 9.5h17l-1.7 9a2 2 0 0 1-2 1.6H7.2a2 2 0 0 1-2-1.6l-1.7-9z" /><path d="M8.5 9.5 12 4l3.5 5.5M9.5 13.5v3M14.5 13.5v3" /></>),
  household: svg(1.75, <><path d="M3.5 11 12 3.5l8.5 7.5" /><path d="M5.5 9.5V20h13V9.5" /><path d="M10 20v-5.5h4V20" /></>),
  plus: svg(2, <path d="M12 5v14M5 12h14" />),
  x: svg(1.75, <path d="M6 6l12 12M18 6 6 18" />),
  alert: svg(1.75, <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5M12 16.5v.01" /></>),
  down: svg(1.75, <path d="m6 9 6 6 6-6" />),
  check: svg(2, <path d="m5 12.5 4.5 4.5L19 7.5" />),
  minus: svg(2, <path d="M5 12h14" />),
  search: svg(2, <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></>),
  more: svg(2.5, <><circle cx="5" cy="12" r=".7" /><circle cx="12" cy="12" r=".7" /><circle cx="19" cy="12" r=".7" /></>),
  edit: svg(1.75, <><path d="m14 5 5 5M4 20l4.2-.9L19 8.3a2.1 2.1 0 0 0-3-3L5.2 16.1 4 20Z" /></>),
  trash: svg(1.75, <><path d="M4 7h16M10 11v6M14 11v6M6 7l1 14h10l1-14M9 7V4h6v3" /></>),
  partial: svg(1.75, <><circle cx="12" cy="12" r="9" /><path d="M12 3v9h9" /></>),
  wifiOff: svg(1.75, <><path d="M2 8.8a15 15 0 0 1 20 0" /><path d="M5 12.4a10.5 10.5 0 0 1 14 0" /><path d="M8.5 16a5.5 5.5 0 0 1 7 0" /><path d="M12 19.5v.01" /><path d="m3 3 18 18" /></>),
  bulb: svg(1.75, <><path d="M9 18h6M10 21h4M8 14a6 6 0 1 1 8 0c-.8.7-1 1.5-1 2H9c0-.5-.2-1.3-1-2Z" /></>),
  history: svg(1.75, <><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" /><path d="M3.5 4.5V9H8" /><path d="M12 7.5V12l3 2" /></>),
  preset: svg(1.75, <><path d="M3.5 12.6V4.5a1 1 0 0 1 1-1h8.1l8 8-9.1 9.1-8-8Z" /><circle cx="8.5" cy="8.5" r="1.3" /></>),
  refresh: svg(1.75, <><path d="M19.5 10A8 8 0 0 0 5 6.5M4.5 3.5v3.5H8" /><path d="M4.5 14A8 8 0 0 0 19 17.5M19.5 20.5V17H16" /></>),
  undo: svg(1.75, <><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></>),
  moveIn: svg(1.75, <><rect x="5.5" y="2.5" width="13" height="19" rx="2.5" /><path d="M5.5 10h13" /><path d="M12 13v5M9.5 15.5 12 18l2.5-2.5" /></>),
};

/**
 * Stands in for ::backdrop where <dialog> has no showModal and the panel opens with the open attribute:
 * it dims and blocks the page, and a click on it closes the panel as a click on the native backdrop would.
 */
export const SheetBackdrop = ({ onClose }: { onClose: () => void }) => <div className="sheet-backdrop" aria-hidden="true" onClick={onClose} />;

/**
 * The bottom (phone) or side (desktop) panel: a modal `<dialog>` closed by ✕, Esc and the backdrop.
 * A dialog the browser closes by itself (Chrome's CloseWatcher on a quick second Esc) is opened again and asked to
 * close the usual way, so a panel that holds unsaved work can still ask first.
 */
export function Sheet({ title, subtitle, className, onClose, children, titleRef, onBack, closeDisabled = false }: {
  title: string; subtitle?: string; className: string; onClose: () => void; children: ReactNode;
  /** The heading takes focus when the panel opens (it gets `tabIndex=-1`). */
  titleRef?: RefObject<HTMLHeadingElement | null>;
  onBack?: () => void;
  closeDisabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [modal, setModal] = useState(true);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previousOverflow = document.body.style.overflow;
    // `close` is queued as a task, so it can arrive after the dialog is open again: StrictMode's remount runs this
    // cleanup's close() and then showModal() before the event lands. Only a dialog still closed was closed by the browser.
    const reopen = () => { if (element.open) return; element.showModal(); latestClose.current(); };
    document.body.style.overflow = 'hidden';
    if (typeof element.showModal === 'function') {
      element.showModal();
      element.addEventListener('close', reopen);
    } else { element.setAttribute('open', ''); setModal(false); }
    titleRef?.current!.focus();
    return () => {
      // The panel closing itself is not the browser closing it.
      element.removeEventListener('close', reopen);
      if (typeof element.close === 'function' && element.open) element.close();
      document.body.style.overflow = previousOverflow;
    };
  }, []);
  useFallbackEscape(!modal, onClose);
  useKeyboardInset(dialog);
  return <>{!modal && <SheetBackdrop onClose={onClose} />}<dialog ref={dialog} className={`sheet ${className}`} aria-labelledby={titleId}
    aria-describedby={subtitle ? `${titleId}-sub` : undefined}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="sheet-frame">
      <div className="sheet-head">
        {onBack && <button type="button" className="icon-btn back" aria-label="回到選擇方式" onClick={onBack}>{icons.back}</button>}
        {subtitle === undefined ? <h2 id={titleId} ref={titleRef} tabIndex={titleRef && -1}>{title}</h2>
          : <div><h2 id={titleId} ref={titleRef} tabIndex={-1}>{title}</h2><p id={`${titleId}-sub`}>{subtitle}</p></div>}
        <button type="button" className="icon-btn" aria-label="關閉" disabled={closeDisabled} onClick={onClose}>{icons.x}</button>
      </div>
      {children}
    </div>
  </dialog></>;
}

export function Banner({ className, title, text, detail, children }: {
  className: string; title: string; text: string; detail?: string; children: ReactNode;
}) {
  return <div className={className} role="alert">
    {icons.alert}
    <div className="banner-text"><strong>{title}</strong><p>{text}</p>{detail && <small>{detail}</small>}</div>
    {children}
  </div>;
}

export function Empty({ icon, title, text, children }: { icon: ReactNode; title: string; text: string; children?: ReactNode }) {
  return <div className="card empty">
    <div className="empty-icon">{icon}</div>
    <h2>{title}</h2>
    <p>{text}</p>
    {children}
  </div>;
}

/** `id`: the progress can take focus (a load the family asked for, whose control went with the content). */
export function Skeleton({ rows, label, id }: { rows: number; label: string; id?: string }) {
  return <>
    <div className="card" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => <div className="row" key={index}>
        <div className="body"><div className="sk sk-title" /><div className="sk sk-meta" /></div><div className="sk sk-button" />
      </div>)}
    </div>
    <p className="sr-only" role="status" id={id} tabIndex={id ? -1 : undefined}>{label}</p>
  </>;
}

export function Section({ title, className, children, headingId }: {
  title: string; className: string; children: ReactNode;
  /** The heading can take focus (for example after a row it followed is removed). */
  headingId?: string;
}) {
  return <section className="section">
    <h2 className="section-title" id={headingId} tabIndex={headingId ? -1 : undefined}>{title}</h2>
    <div className={className}>{children}</div>
  </section>;
}

/** Page title block. After the first page, arriving on a page moves focus to its h1. */
export function PageHeader({ app, title, sub, children }: { app: ShellApp; title: string; sub?: string; children?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    document.title = `${title} · 鮮日子`;
    if (app.lastPage.current && app.lastPage.current !== pathname) heading.current!.focus({ preventScroll: true });
    app.lastPage.current = pathname;
  }, []);
  return <div className="page-head">
    <div><h1 ref={heading} tabIndex={-1}>{title}</h1><p className="sub">{sub}</p></div>
    {children}
  </div>;
}

export function AddFoodButton({ app }: { app: ShellApp }) {
  const lock = useWriteLock();
  return app.lists.ready && app.lists.inventory.ready && <button type="button" className="btn primary desktop-only" {...lockProps(lock)} onClick={(event) => {
    if (!lock.block(event)) app.openAdd(event.currentTarget);
  }}>{icons.plus}加入食材</button>;
}

/**
 * Shows list content once both family lists are available. Offline, a page shows its own list from the cache even
 * when the other list has none, and a page whose list has no copy at all explains that instead (§3.1).
 */
export function Gate({ app, rows, list, children }: { app: ShellApp; rows: number; list: 'inventory' | 'shopping'; children: ReactNode }) {
  const { lists } = app;
  if (!lists.configured) return app.unset;
  if (lists[list].unreachable) return <OfflineRetry icon={icons.wifiOff} title="目前沒有網路"
    text="本機還沒有可以瀏覽的清單資料。連線後會自動載入。" retry={lists.connection.reconnect} />;
  if (lists.loadError) return <Banner className="banner" title="無法載入清單" text="請確認網路連線後再試一次。"
    detail={lists.loadError === PAIRING_CODE_REJECTED ? lists.loadError : undefined}>
    <button type="button" className="btn danger" onClick={lists.reload}>重試</button>
  </Banner>;
  if (!lists.ready) return <Skeleton rows={rows} label="正在載入清單…" />;
  return <>
    {lists.error !== null && <Banner className="banner" title="沒有儲存成功" text={lists.error || '請再試一次。'}>
      <button type="button" className="btn danger" onClick={() => lists.setError(null)}>關閉</button>
    </Banner>}
    {children}
  </>;
}
