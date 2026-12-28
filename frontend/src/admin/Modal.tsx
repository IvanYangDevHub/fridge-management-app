import { createPortal } from 'react-dom';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

type Props = {id: 'drawer'|'confirm'|'navsheet'; close: () => void; children: ReactNode; restore: string};
const focusable = 'a[href],button:not(:disabled),input:not(:disabled)';
const defaults = '#confirm-status:not([hidden])[data-pending=true],button[data-cancel]:enabled,#drawer-title,[aria-current=page]';

export function Modal({id, close, children, restore}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const latest = useRef(close);
  latest.current = close;
  const probe = document.createElement('dialog');
  const native = typeof probe.showModal === 'function' && typeof probe.close === 'function';
  const confirm = id === 'confirm';
  const nav = id === 'navsheet';

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const root = dialog.parentElement!;
    const stack = () => [...root.querySelectorAll<HTMLDialogElement>('dialog')];
    const top = () => stack().at(-1)!;
    const focus = () => top().querySelector<HTMLElement>(defaults)!.focus();
    const requestClose = () => { if (dialog === top()) latest.current(); };
    const {body} = document;
    const overflow = body.style.overflow;
    body.style.overflow = 'hidden';
    const background = [...root.children].filter(el => el !== dialog && el.matches('dialog,.admin-shell,.admin-skip'));
    const isolation = 'inert' in HTMLElement.prototype ? 'inert' : 'aria-hidden';
    const hidden = background.filter(el => !el.hasAttribute(isolation));
    function keyboard(e: KeyboardEvent) {
      if (top() !== dialog) return;
      if (e.key === 'Escape') { e.preventDefault(); requestClose(); }
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const nodes = [...dialog.querySelectorAll<HTMLElement>(focusable)];
      const i = nodes.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? Math.max(0,i)-1 : (i+1)%nodes.length;
      nodes.at(next)?.focus();
    }
    function guard(e: FocusEvent) {
      if (top() === dialog && !dialog.contains(e.target as Node)) focus();
    }
    // CloseWatcher can close a native dialog despite a cancelled Escape.
    function reopen() {
      if (dialog.hasAttribute('open')) return;
      const layers = stack();
      for (const layer of layers.slice(layers.indexOf(dialog))) {
        if (layer.hasAttribute('open')) layer.close();
        layer.showModal();
      }
      focus();
      requestClose();
    }
    const observer = new MutationObserver(reopen);
    if (native) {
      dialog.showModal();
      dialog.addEventListener('close',reopen);
      observer.observe(dialog,{attributes:true,attributeFilter:['open']});
    } else {
      dialog.setAttribute('open','');
      hidden.forEach(el => el.setAttribute(isolation,'true'));
      document.addEventListener('keydown',keyboard);
      document.addEventListener('focusin',guard);
    }
    focus();
    return () => {
      observer.disconnect();
      dialog.removeEventListener('close',reopen);
      document.removeEventListener('keydown',keyboard);
      document.removeEventListener('focusin',guard);
      hidden.forEach(el => el.removeAttribute(isolation));
      if (native) dialog.close();
      else dialog.removeAttribute('open');
      if (!confirm) body.style.overflow = overflow;
      for (const node of root.querySelectorAll<HTMLElement>(restore)) {
        node.focus();
        if (document.activeElement === node) return;
      }
      root.querySelector<HTMLElement>(confirm ? '#drawer-title' : '#page-title')?.focus();
    };
  }, []);
  return createPortal(<>
    {!native && <div aria-hidden="true" className={'admin-fallback-backdrop'+(confirm ? ' is-confirm' : '')} onClick={close}/>}
    <dialog ref={ref} id={id} className={'admin-'+id+(native ? '' : ' is-fallback')}
      aria-modal="true" role={confirm ? 'alertdialog' : 'dialog'}
      aria-label={nav ? '系統管理選單' : undefined} aria-labelledby={nav ? undefined : id+'-title'}
      aria-describedby={confirm ? 'confirm-desc confirm-target' : undefined}
      onCancel={e => { e.preventDefault(); close(); }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      {children}
    </dialog>
  </>,document.querySelector('.admin-root')!);
}
