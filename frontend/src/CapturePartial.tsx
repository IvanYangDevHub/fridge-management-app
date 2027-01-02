import { useLayoutEffect, useRef } from 'react';
import type { RecognitionQuota } from './recognitionApi';
import { limit } from './captureDraft';
import type { WriteLock } from './offline';
import { icons } from './ui';

export type PartialInfo = { recorded: number; total: number; excluded: number; noSuggest?: boolean };
/** `same` sends the original photo again; `photo` sends a newly picked one (a receipt with the item names). */
export type SupplementKind = 'same' | 'photo';
/** The result of the latest supplement. `retry` is the kind a failed one can be sent again as. */
export type Outcome = {
  tone: 'ok' | 'info' | 'error'; icon: 'check' | 'alert' | 'wifiOff' | 'clock'; main: string; more?: string; retry?: SupplementKind;
};

/** The scrolling ancestors of `element`, innermost first. */
function scrollParents(element: HTMLElement) {
  const scrollers: HTMLElement[] = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if ((overflowY === 'auto' || overflowY === 'scroll') && parent.scrollHeight > parent.clientHeight + 1) scrollers.push(parent);
  }
  return scrollers;
}

function revealIn(scroller: HTMLElement, first: HTMLElement, last: HTMLElement) {
  const margin = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--s3')) || 12;
  const top = scroller.getBoundingClientRect().top + scroller.clientTop + margin;
  const bottom = top - margin + scroller.clientHeight - margin;
  const rangeTop = first.getBoundingClientRect().top;
  const rangeBottom = last.getBoundingClientRect().bottom;
  if (rangeTop >= top && rangeBottom <= bottom) return;
  scroller.scrollTop += rangeTop < top || rangeBottom - rangeTop > bottom - top ? rangeTop - top : rangeBottom - bottom;
}

/**
 * Scrolls the range from the top of `first` to the bottom of `last` into the nearest scrolling ancestor, inset by
 * `--s3` (#99 §8). A range already in view stays put; a range that fits is brought just into view; a taller one is
 * aligned to the top so its first line shows. Focus alone only promises the focused element itself.
 * With `every`, each scrolling ancestor does the same, innermost first, so a range inside nested scrollers (a compact
 * panel's `.sheet-frame` around its `.sheet-body`) ends up on screen (#100).
 */
export function revealRange(first: HTMLElement, last = first, every = false) {
  const scrollers = scrollParents(first);
  for (const scroller of every ? scrollers : scrollers.slice(0, 1)) revealIn(scroller, first, last);
}

type Props = {
  info: PartialInfo; addedTotal: number; outcome?: Outcome; working?: SupplementKind; showSame: boolean;
  block: string; quota?: RecognitionQuota; lock: WriteLock;
  retry: () => void; same: () => void; manual: () => void; cancel: () => void; picked: (file?: File) => void;
};

/** The "only some items were recorded" panel above a partial QR list, with its supplement actions (#99). */
export function CapturePartial({ info, addedTotal, outcome, working, showSame, block, quota, lock,
  retry, same, manual, cancel, picked }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef(picked);
  latest.current = picked;
  // iOS Safari 16.4+ tells a closed picker by `cancel`; older ones send nothing, and nothing here waits for it.
  useLayoutEffect(() => {
    const picker = input.current!;
    const dismissed = () => latest.current();
    picker.addEventListener('cancel', dismissed);
    return () => picker.removeEventListener('cancel', dismissed);
  }, []);
  const missing = info.total - info.recorded;
  const locked = lock.readOnly || !!block;
  const act = (press: () => void) => () => { if (!lock.block() && !block) press(); };
  const action = (id: string, icon: keyof typeof icons, label: string, press: () => void) =>
    <button type="button" className="btn" id={id} aria-disabled={locked || undefined} aria-describedby="cap-partial-quota"
      onClick={act(press)}>{icons[icon]}<span>{label} <small>（計 1 次）</small></span></button>;
  const note = lock.readOnly ? <p className="capture-note is-offline" id="cap-partial-quota">{icons.wifiOff}<span>需要網路</span></p>
    : block ? <p className="capture-note is-limit" id="cap-partial-quota">{block === limit ? icons.clock : icons.alert}<span>{block}</span></p>
    : <p className="capture-note" id="cap-partial-quota">{icons.clock}<span>{quota
      ? <>補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 <strong>{quota.remaining}</strong> 次。</>
      : '補拍和用 AI 補充都會用 AI 辨識，每次計 1 次。'}</span></p>;
  return <section className={addedTotal ? 'cap-partial is-done' : 'cap-partial'} aria-labelledby="cap-partial-title">
    <input ref={input} id="cap-partial-file" type="file" accept="image/*" hidden onChange={event => {
      const file = event.target.files![0];
      event.target.value = '';
      picked(file);
    }} />
    {addedTotal ? <>
      <div className="cap-partial-head">{icons.check}<h3 id="cap-partial-title">已補上 {addedTotal} 項</h3></div>
      <p>請再核對一次清單，還有缺的可以繼續補。</p>
    </> : <>
      <div className="cap-partial-head">{icons.alert}<h3 id="cap-partial-title">QR 碼只記錄了部分品項</h3></div>
      <p>這張發票共 {info.total} 項，QR 碼只記錄了 {info.recorded} 項。下面是讀到的品項，可以直接入庫，也可以先補上沒讀到的 {missing} 項。</p>
      {info.excluded > 0 && <p className="cap-partial-aside">QR 碼裡有 {info.excluded} 行數量是 0 或是折扣，不列入清單。</p>}
      {info.noSuggest && <p className="cap-partial-aside">這些品項沒有取得放的位置和保存期限建議，先填了「冷藏」「不設效期」，請逐項確認。</p>}
    </>}
    {outcome && <div id="cap-partial-msg" tabIndex={-1} role={outcome.tone === 'error' ? 'alert' : 'status'}
      className={outcome.tone === 'info' ? 'cap-partial-msg' : `cap-partial-msg is-${outcome.tone}`}>{icons[outcome.icon]}<div>
        <p className="cap-partial-msg-main">{outcome.main}</p>{outcome.more && <p className="cap-partial-msg-more">{outcome.more}</p>}</div></div>}
    {working ? <div className="cap-partial-work"><span className="spinner" aria-hidden="true" />
      <div>{working === 'same' ? 'AI 正在看剛才的照片…' : 'AI 正在讀交易明細…'}</div>
      <button type="button" className="btn ghost" id="cap-partial-cancel" onClick={cancel}>取消補充</button>
      <small>照片會傳給 Google Gemini，辨識完不保存。通常 10 到 20 秒。</small></div>
      : <><div className="cap-partial-actions">
        {outcome?.retry && action('cap-partial-retry', 'refresh', '再試一次', retry)}
        {action('cap-partial-photo', 'camera', '補拍交易明細', () => { input.current!.value = ''; input.current!.click(); })}
        {showSame && action('cap-partial-ai', 'receipt', '用 AI 看這張照片補充', same)}
        <button type="button" className="btn" id="cap-partial-manual" onClick={manual}>{icons.plus}<span>手動加一項</span></button>
      </div>{note}</>}
  </section>;
}
