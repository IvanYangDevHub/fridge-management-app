import { useEffect, useRef } from 'react';

/**
 * Without showModal a `<dialog open>` gets no native `cancel` event, so Escape is handled here instead:
 * it runs the same close a native cancel would (the panel may still ask first).
 */
export function useFallbackEscape(fallback: boolean, onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (!fallback) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [fallback]);
}
