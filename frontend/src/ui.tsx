import { useEffect, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { PAIRING_CODE_REJECTED } from './listRequest';
import type { ShellApp } from './Shell';

const svg = (strokeWidth: number, children: ReactNode) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
  strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;

export const icons = {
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
  bulb: svg(1.75, <><path d="M9 18h6M10 21h4M8 14a6 6 0 1 1 8 0c-.8.7-1 1.5-1 2H9c0-.5-.2-1.3-1-2Z" /></>),
};

/**
 * Stands in for ::backdrop where <dialog> has no showModal and the panel opens with the open attribute:
 * it dims and blocks the page, and a click on it closes the panel as a click on the native backdrop would.
 */
export const SheetBackdrop = ({ onClose }: { onClose: () => void }) => <div className="sheet-backdrop" aria-hidden="true" onClick={onClose} />;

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

export function Skeleton({ rows, label }: { rows: number; label: string }) {
  return <>
    <div className="card" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => <div className="row" key={index}>
        <div className="body"><div className="sk sk-title" /><div className="sk sk-meta" /></div><div className="sk sk-button" />
      </div>)}
    </div>
    <p className="sr-only" role="status">{label}</p>
  </>;
}

export function Section({ title, className, children }: { title: string; className: string; children: ReactNode }) {
  return <section className="section">
    <h2 className="section-title">{title}</h2>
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
  return app.lists.ready && <button type="button" className="btn primary desktop-only" onClick={(event) => app.openAdd(event.currentTarget)}>{icons.plus}加入食材</button>;
}

/** Shows list content only once both family lists are available. */
export function Gate({ app, rows, children }: { app: ShellApp; rows: number; children: ReactNode }) {
  const { lists } = app;
  if (!lists.configured) return app.unset;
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
