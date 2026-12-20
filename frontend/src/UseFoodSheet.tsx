import { useEffect, useRef, useState } from 'react';
import type { FoodItem } from './inventoryApi';
import { locationNames } from './food';
import { lockProps, useSheetLock } from './offline';
import { useFallbackEscape, useKeyboardInset } from './sheetDialog';
import { icons, SheetBackdrop } from './ui';
import type { SaveOutcome } from './useListSync';

export function UseFoodSheet({ item, close, submit }: { item: FoodItem; close: () => void; submit: (quantity?: number) => Promise<SaveOutcome> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const useAll = useRef<HTMLButtonElement>(null);
  const usePartial = useRef<HTMLButtonElement>(null);
  const quantityField = useRef<HTMLInputElement>(null);
  const [partial, setPartial] = useState(false);
  const [quantity, setQuantity] = useState(String(item.quantity > 1 ? item.quantity - 1 : Math.round(item.quantity / 2 * 100) / 100));
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [modal, setModal] = useState(true);
  const remaining = quantity.trim() === '' ? NaN : Number(quantity);
  const valid = Number.isFinite(remaining) && remaining >= 0 && remaining < item.quantity;
  // Offline the panel stays open and can still be filled in; only saving is locked (§2.3).
  const lock = useSheetLock();
  useEffect(() => {
    const element = dialog.current!;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (element.showModal) element.showModal(); else { element.setAttribute('open', ''); setModal(false); }
    useAll.current!.focus();
    return () => { if (element.open) element.close?.(); document.body.style.overflow = previousOverflow; };
  }, []);
  useFallbackEscape(!modal, close);
  useKeyboardInset(dialog);
  async function save(next?: number) {
    setSaving(true);
    setSaveFailed(false);
    const outcome = await submit(next);
    if (outcome === 'saved' || outcome === 'conflict') close();
    else { setSaving(false); setSaveFailed(true); }
  }
  return <>{!modal && <SheetBackdrop onClose={close} />}<dialog ref={dialog} className="sheet use-sheet" aria-labelledby="use-title"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="sheet-frame">
      <div className="sheet-head"><h2 id="use-title">用掉 {item.name}</h2><button className="icon-btn" aria-label="關閉" onClick={close}>{icons.x}</button></div>
      <div className="sheet-body">
        {lock.readOnly && <p className="sheet-offline-note" id="sheet-offline-note" role="status">{!lock.silent && '目前離線，可以先填寫，連線後可儲存'}</p>}
        {saveFailed && <div className="sheet-error" role="alert">沒有儲存成功，請再試一次。</div>}
        <p>目前 {item.quantity} {item.unit} · {locationNames[item.location]}</p>
        {!partial ? <div className="use-options">
          <button ref={useAll} aria-label="全部用完" type="button" className="use-option" {...lockProps(lock, saving)} onClick={() => { if (!lock.block()) void save(); }}><span>{saving && <i className="spinner" aria-hidden="true" />}{icons.check}<strong>全部用完</strong></span><small>從庫存移到已用完，可以復原</small></button>
          <button ref={usePartial} aria-label="用掉一部分" type="button" className="use-option" onClick={() => { setPartial(true); requestAnimationFrame(() => quantityField.current?.focus()); }}><span>{icons.partial}<strong>用掉一部分</strong></span><small>更新剩下的數量</small></button>
        </div> : <>
          <div className="field-block"><label htmlFor="remaining-quantity">剩下多少？</label><div className="stepper-row">
            <button type="button" className="step" aria-label="減少剩餘數量" disabled={!Number.isFinite(remaining) || remaining <= 0} onClick={() => setQuantity(String(Math.max(0, remaining - 1)))}>{icons.minus}</button>
            <input ref={quantityField} id="remaining-quantity" className="field quantity" type="number" inputMode="decimal" min="0" step="any" value={quantity} onChange={(event) => setQuantity(event.target.value)} />
            <button type="button" className="step" aria-label="增加剩餘數量" onClick={() => setQuantity(String((Number.isFinite(remaining) ? remaining : 0) + 1))}>{icons.plus}</button><span>{item.unit}</span>
          </div>
          <p>原本 {item.quantity} {item.unit}，用掉 {Number.isFinite(remaining) ? Math.max(0, item.quantity - remaining) : 0} {item.unit}。剩 0 等於全部用完。</p>
          {!valid && <p role="alert">要比目前的 {item.quantity} {item.unit} 少</p>}</div>
        </>}
      </div>
      <div className="sheet-foot">{!partial ? <button type="button" className="btn secondary block" onClick={close}>取消</button> : <div className="sheet-foot-actions">
        <button type="button" className="btn secondary" onClick={() => { setPartial(false); requestAnimationFrame(() => usePartial.current?.focus()); }}>返回</button>
        <button type="button" className="btn primary" {...lockProps(lock, saving, !valid)} onClick={() => { if (!lock.block()) void save(remaining === 0 ? undefined : remaining); }}>{saving && <i className="spinner" aria-hidden="true" />}{remaining === 0 ? '全部用完' : `更新為 ${Number.isFinite(remaining) ? remaining : ''} ${item.unit}`}</button>
      </div>}</div>
    </div>
  </dialog></>;
}
