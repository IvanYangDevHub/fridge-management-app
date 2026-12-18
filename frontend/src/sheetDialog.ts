import { useEffect, useRef, type RefObject } from 'react';

/**
 * Without showModal a `<dialog open>` gets no native `cancel` event, so Escape is handled here instead:
 * it runs the same close a native cancel would (the panel may still ask first).
 */
export function useFallbackEscape(enabled: boolean, onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}

/** Narrower than this the panel is a bottom sheet; wider it is the desktop side panel, which the keyboard never covers. */
const desktopWidth = 960;
/** A visible area shorter than the window by more than this is the keyboard, not Safari's toolbars. */
const keyboardThreshold = 120;

/**
 * iOS Safari does not shrink the page for the on-screen keyboard (it ignores `interactive-widget`): the keyboard
 * covers the bottom of the page and Safari pans the visible area instead. While the keyboard is open the bottom sheet
 * is moved onto the visible area: its bottom on the keyboard's top edge and no taller than what is visible, and the
 * focused field is scrolled into the panel's view. Browsers that do shrink the page (Android Chrome) leave no gap, so
 * nothing changes there. Content that appears or grows while the keyboard is open (the "added" row after each add) can
 * push the focused field under the footer without focus moving, so the focused field is revealed again after it.
 */
export function useKeyboardInset(dialog: RefObject<HTMLDialogElement | null>) {
  useEffect(() => {
    const element = dialog.current;
    const viewport = window.visualViewport;
    if (!element || !viewport) return;
    let frame = 0;
    let open = false;
    const reveal = (target: EventTarget | null) => {
      if (!(target instanceof Element) || !element.contains(target)) return;
      // A field's block also holds its hint or error, which should be seen with it.
      (target.closest('.field-block') ?? target).scrollIntoView?.({ block: 'nearest' });
    };
    const clear = () => {
      element.classList.remove('keyboard-open');
      for (const property of ['top', 'bottom', 'max-height', '--keyboard-max-height']) element.style.removeProperty(property);
    };
    const measure = () => {
      frame = 0;
      const keyboard = window.innerWidth < desktopWidth && window.innerHeight - viewport.height > keyboardThreshold;
      if (!keyboard) {
        if (open) clear();
        open = false;
        return;
      }
      // Only the height decides whether the keyboard is open; offsetTop (which iOS 26 can leave behind) only places the panel.
      const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      element.style.top = 'auto';
      element.style.bottom = `${inset}px`;
      element.style.maxHeight = `${viewport.height}px`;
      element.style.setProperty('--keyboard-max-height', `${viewport.height}px`);
      element.classList.add('keyboard-open');
      if (!open) reveal(document.activeElement);
      open = true;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const onFocusIn = (event: FocusEvent) => { if (open) reveal(event.target); };
    // Runs after React has committed the change, so scrolling measures the new layout.
    const content = new MutationObserver(() => { if (open) reveal(document.activeElement); });
    content.observe(element, { childList: true, subtree: true, characterData: true });
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    element.addEventListener('focusin', onFocusIn);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      element.removeEventListener('focusin', onFocusIn);
      content.disconnect();
      clear();
    };
  }, []);
}
