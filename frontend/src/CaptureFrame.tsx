import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Sheet } from './ui';

export function CaptureFrame({ title, subtitle, close, back, saving, children, foot, phase }: {
  title: string; subtitle?: string; close: () => void; back?: () => void; saving?: boolean;
  children: ReactNode; foot: ReactNode; phase?: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const dialog = heading.current!.closest('dialog')!;
    const head = dialog.querySelector<HTMLElement>('.sheet-head')!;
    const footer = dialog.querySelector<HTMLElement>('.sheet-foot')!;
    const fit = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      dialog.classList.toggle('is-compact', dialog.clientHeight - head.offsetHeight - footer.offsetHeight < 10 * rem);
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    for (const part of [dialog, head, footer]) observer.observe(part);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const dialog = heading.current!.closest('dialog')!;
    (dialog.querySelector<HTMLElement>('.cap-state, .cap-round') ?? heading.current!).focus();
  }, [phase]);
  return <Sheet title={title} subtitle={subtitle} titleRef={heading} onBack={back} onClose={close}
    className="capture-sheet" closeDisabled={saving}>
    <form className="sheet-form" noValidate onSubmit={event => event.preventDefault()}><div className="sheet-body">{children}</div><div className="sheet-foot">{foot}</div></form>
  </Sheet>;
}
