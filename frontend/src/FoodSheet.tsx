import { flushSync } from 'react-dom';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import type { AddQueue, QueuedFood } from './addQueue';
import { addDays, describeDate, pickFor, quickDate, type QuickPick } from './expiryDates';
import { categoryNames, localDate, locationNames, units } from './food';
import type { FoodItem, Location } from './inventoryApi';
import { suggestFor } from './shelfLifeRules';
import { lockProps, useSheetLock } from './offline';
import type { Lists } from './Shell';
import { useFallbackEscape, useKeyboardInset } from './sheetDialog';
import { icons, SheetBackdrop } from './ui';

export type SheetRequest =
  | { mode: 'add'; name?: string; location: Location; trigger: HTMLElement | null }
  | { mode: 'edit'; item: FoodItem; trigger: HTMLElement | null };

/** Where a field's value came from; only values the family did not choose follow the name. */
type Source = 'default' | 'suggested' | 'user';
type Suggestible = 'location' | 'category' | 'expiresAt';
type Form = {
  name: string; quantity: string; unit: string; location: Location; category: string; expiresAt: string; pick: QuickPick;
  sources: Record<Suggestible, Source>;
  /** The location a food without a rule gets: the last added food's location while the panel stays open. */
  home: Location;
};

const untouched: Form['sources'] = { location: 'default', category: 'default', expiresAt: 'default' };
const chosen: Form['sources'] = { location: 'user', category: 'user', expiresAt: 'user' };
const knownCategory = (category: string) => Object.hasOwn(categoryNames, category) ? category : 'other';

const blank = (home: Location): Form => ({
  name: '', quantity: '1', unit: '份', location: home, category: 'other', expiresAt: '', pick: 'none', sources: untouched, home,
});

/** A new name brings in its rule's suggestions, or the defaults, for every field the family has not chosen. */
function rename(form: Form, name: string, today: string): Form {
  const suggestion = suggestFor(name);
  const next = { ...form, name, sources: { ...form.sources } };
  const source = suggestion ? 'suggested' : 'default';
  if (form.sources.location !== 'user') {
    next.location = suggestion?.location ?? form.home;
    next.sources.location = source;
  }
  if (form.sources.category !== 'user') {
    next.category = suggestion?.category ?? 'other';
    next.sources.category = source;
  }
  if (form.sources.expiresAt !== 'user') {
    next.expiresAt = suggestion ? addDays(today, suggestion.days) : '';
    next.pick = pickFor(next.expiresAt || null, today);
    next.sources.expiresAt = source;
  }
  return next;
}

const fromItem = (item: Pick<FoodItem, 'name' | 'quantity' | 'unit' | 'location' | 'category' | 'expiresAt'>, home: Location, today: string): Form => ({
  name: item.name, quantity: String(item.quantity), unit: item.unit, location: item.location, category: knownCategory(item.category),
  expiresAt: item.expiresAt ?? '', pick: pickFor(item.expiresAt, today), sources: chosen, home,
});

const amountOf = (quantity: string) => quantity.trim() === '' ? NaN : Number(quantity);
const describeFood = ({ name, quantity, unit, location }: FoodItem) => `${name} ${quantity} ${unit} · ${locationNames[location]}`;
const quickPicks: [QuickPick, string][] = [['3d', '3 天'], ['1w', '1 週'], ['1m', '1 個月'], ['custom', '自訂'], ['none', '不設定']];
const shownPills = 6;

const Tag = () => <span className="tag">建議</span>;
const Spinner = () => <span className="spinner" aria-hidden="true" />;

/** The bottom (phone) or side (desktop) panel: a modal `<dialog>` closed by ✕, Esc and the backdrop. */
function Sheet({ title, className, onClose, children }: { title: string; className: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [modal, setModal] = useState(true);
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (typeof element.showModal === 'function') element.showModal();
    else { element.setAttribute('open', ''); setModal(false); }
    return () => {
      if (typeof element.close === 'function' && element.open) element.close();
      document.body.style.overflow = previousOverflow;
    };
  }, []);
  useFallbackEscape(!modal, onClose);
  useKeyboardInset(dialog);
  return <>{!modal && <SheetBackdrop onClose={onClose} />}<dialog ref={dialog} className={`sheet ${className}`} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="sheet-frame">
      <div className="sheet-head">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-btn" aria-label="關閉" onClick={onClose}>{icons.x}</button>
      </div>
      {children}
    </div>
  </dialog></>;
}

/**
 * Adds food (one queued POST per item, the panel stays open) or edits one item.
 * `close` leaves the panel's history entry; `guard` lets the Shell ask before the back button closes it.
 */
export function FoodSheet({ request, lists, queue, moreOpen, guard, close }: {
  request: SheetRequest; lists: Lists; queue: AddQueue; moreOpen: RefObject<boolean>;
  guard: RefObject<() => boolean>; close: () => void;
}) {
  const editing = request.mode === 'edit' ? request.item : null;
  const [baseItem, setBaseItem] = useState(editing);
  const today = localDate();
  const [form, setForm] = useState<Form>(() => request.mode === 'edit' ? fromItem(request.item, request.item.location, today)
    : rename(blank(request.location), request.name ?? '', today));
  const [more, setMore] = useState(editing ? true : moreOpen.current);
  const [nameError, setNameError] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<QueuedFood | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [editConflict, setEditConflict] = useState<FoodItem | null>(null);
  const [editDeleted, setEditDeleted] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  const quantityField = useRef<HTMLInputElement>(null);
  const dateField = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const ids = useId();
  // Offline the panel stays open with everything typed; only sending is locked (§2.3).
  const lock = useSheetLock();

  useEffect(() => {
    // StrictMode mounts, cleans up and mounts again, so a remount must undo the cleanup.
    mounted.current = true;
    nameField.current!.focus();
    return () => { mounted.current = false; };
  }, []);

  const failed = editing ? [] : queue.entries.filter((entry) => entry.status === 'failed');
  const amount = amountOf(form.quantity);
  const amountValid = Number.isFinite(amount) && amount > 0;
  const suggestion = editing ? null : suggestFor(form.name);

  function leaving() {
    if (failed.length) return `還有 ${failed.length} 筆沒有加入，關閉就會放棄。`;
    if (!editing && form.name.trim()) return `剛剛輸入的「${form.name.trim()}」還沒加入，要放棄嗎？`;
    return null;
  }
  /** Asks first when closing would throw away food that was not added. */
  function holdOpen() {
    const question = leaving();
    setConfirming(question);
    return question !== null;
  }
  // Hand the back-button guard to the Shell only while this panel is mounted; a closed panel must not hold the next one open.
  useLayoutEffect(() => {
    guard.current = holdOpen;
    return () => { guard.current = () => false; };
  });
  function requestClose() {
    if (!holdOpen()) close();
  }

  const edit = (patch: Partial<Form>, field?: Suggestible) =>
    setForm((current) => ({ ...current, ...patch, sources: field ? { ...current.sources, [field]: 'user' } : current.sources }));
  function changeName(name: string) {
    setNameError(false);
    setForm((current) => editing ? { ...current, name } : rename(current, name, today));
  }
  function choosePick(pick: QuickPick) {
    if (pick === 'custom') {
      // Show the date field before focusing it, still inside the press, so the browser lets it open the picker.
      flushSync(() => edit({ pick }, 'expiresAt'));
      const field = dateField.current!;
      field.focus();
      try { field.showPicker?.(); } catch { /* Not every browser lets a script open the date picker. */ }
    } else edit({ pick, expiresAt: pick === 'none' ? '' : quickDate(pick, today) }, 'expiresAt');
  }
  function selectedExpiry() {
    // The date input stays in the page (hidden unless "custom"). Read its displayed value at submit time so a cleared
    // native date field can never fall back to an older suggestion held in React state.
    return dateField.current?.value || null;
  }
  function toggleMore() {
    setMore(!more);
    if (!editing) moreOpen.current = !more;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Before the name check: offline, the only thing to hear is why nothing was sent.
    if (lock.block()) return;
    const name = form.name.trim();
    if (!name) {
      setNameError(true);
      nameField.current!.focus();
      return;
    }
    if (!amountValid) {
      quantityField.current!.focus();
      return;
    }
    const fields = { name, quantity: amount, unit: form.unit, location: form.location, category: form.category, expiresAt: selectedExpiry() };
    if (!editing) {
      queue.add({ id: crypto.randomUUID(), createdAt: new Date().toISOString(), status: 'active', ...fields });
      setForm(blank(form.location));
      setConfirming(null);
      nameField.current!.focus();
      return;
    }
    // An edit panel starts from its item and only ever replaces it with the family's newer version.
    await persistEdit(baseItem!, fields);
  }

  async function persistEdit(base: FoodItem, fields: Pick<FoodItem, 'name' | 'quantity' | 'unit' | 'location' | 'category' | 'expiresAt'>) {
    const next = { ...base, ...fields };
    setSaving(true); setSaveFailed(false);
    const outcome = await lists.inventory.update((current) => [next, ...current.filter((item) => item.id !== next.id)], { wait: true, silent: true, ownConflict: true });
    if (!mounted.current) return;
    setSaving(false);
    if (outcome === 'saved') { lists.setToast({ message: '庫存已儲存' }); close(); }
    else if (outcome === 'failed' || outcome === 'unreachable') setSaveFailed(true);
    else if (outcome === 'conflict') {
      const latest = lists.inventory.current().find((item) => item.id === base.id);
      if (latest) setEditConflict(latest); else setEditDeleted(true);
    }
  }
  function currentFields(): Pick<FoodItem, 'name' | 'quantity' | 'unit' | 'location' | 'category' | 'expiresAt'> {
    return { name: form.name.trim(), quantity: amount, unit: form.unit, location: form.location, category: form.category, expiresAt: selectedExpiry() };
  }
  function acceptFamilyVersion(latest: FoodItem) {
    setBaseItem(latest); setForm(fromItem(latest, form.home, today)); setEditConflict(null);
  }
  function resaveMyVersion(latest: FoodItem) {
    if (lock.block()) return;
    setBaseItem(latest); setEditConflict(null);
    void persistEdit(latest, currentFields());
  }
  async function readdMyVersion() {
    if (lock.block()) return;
    const item: FoodItem = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), status: 'active', ...currentFields() };
    setSaving(true);
    const outcome = await lists.inventory.update((current) => [item, ...current], { wait: true, silent: true });
    if (outcome === 'saved') { lists.setToast({ message: '庫存已儲存' }); close(); }
    else { setSaving(false); setSaveFailed(true); }
  }
  function comparisonRows(latest: FoodItem) {
    const values: [string, keyof FoodItem, unknown][] = [['名稱', 'name', latest.name], ['數量', 'quantity', latest.quantity], ['單位', 'unit', latest.unit],
      ['保存位置', 'location', latest.location], ['分類', 'category', latest.category], ['到期日', 'expiresAt', latest.expiresAt]];
    const mine = currentFields();
    const display = (key: keyof FoodItem, value: unknown) => {
      if (value == null || value === '') return '未設定';
      if (key === 'location' && typeof value === 'string') return locationNames[value as keyof typeof locationNames] ?? value;
      if (key === 'category' && typeof value === 'string') return categoryNames[value] ?? value;
      return String(value);
    };
    return values.filter(([, key]) => baseItem?.[key] !== latest[key])
      .map(([label, key, family]) => [label, display(key, family), display(key, mine[key as keyof typeof mine])] as const);
  }

  /** Puts a failed item back in the form, asking first when that would replace what is typed there. */
  function putBack(entry: QueuedFood, confirmed = false) {
    const hasFormContent = form.name.trim() || form.quantity !== '1' || form.unit !== '份' || form.location !== form.home || form.category !== 'other' || form.expiresAt || Object.values(form.sources).some((source) => source === 'user');
    if (hasFormContent && !confirmed) {
      setReplacing(entry);
      return;
    }
    setReplacing(null);
    queue.remove(entry.key);
    setForm(fromItem(entry.item, form.home, today));
    nameField.current!.focus();
  }

  const latest = [...queue.entries].reverse().find((entry) => entry.status === 'added');
  const pills = queue.entries.slice(-shownPills);
  const hidden = queue.entries.length - pills.length;
  const amountChanged = form.quantity !== '1' || form.unit !== '份';
  const summary = [(editing || amountChanged) && amountValid && `${amount} ${form.unit}`, locationNames[form.location], categoryNames[form.category]]
    .filter(Boolean).join(' · ');
  const hint = suggestion && [
    form.sources.location === 'suggested' && locationNames[form.location],
    form.sources.category === 'suggested' && categoryNames[form.category],
    form.sources.expiresAt === 'suggested' && `${suggestion.days} 天後到期`,
  ].filter(Boolean);

  return <Sheet title={editing ? '編輯食材' : '加入食材'} className={editing ? 'edit' : 'add'} onClose={requestClose}>
    <form className="sheet-form" onSubmit={(event) => void submit(event)} noValidate>
      <div className="sheet-body">
        {editConflict && <div className="edit-conflict" role="alert"><strong>家人剛更新了這筆，請重新確認</strong><p>你的修改還沒有存。家人改過的地方：</p>
          <table><thead><tr><th>欄位</th><th>家人的版本</th><th>你的修改</th></tr></thead><tbody>{comparisonRows(editConflict).map(([label, family, mine]) => <tr key={label}><th>{label}</th><td>{family}</td><td>{mine}</td></tr>)}</tbody></table>
          <div className="sheet-error-actions"><button type="button" className="btn secondary" onClick={() => acceptFamilyVersion(editConflict)}>改用家人的版本</button><button type="button" className="btn primary" {...lockProps(lock)} onClick={() => resaveMyVersion(editConflict)}>用我的修改再存一次</button></div>
        </div>}
        {editDeleted && <div className="edit-conflict" role="alert"><strong>這筆已經被家人刪除</strong><div className="sheet-error-actions"><button type="button" className="btn secondary" onClick={close}>關閉</button><button type="button" className="btn primary" {...lockProps(lock)} onClick={() => void readdMyVersion()}>用我的內容重新加入</button></div></div>}
        {saveFailed && <div className="sheet-error" role="alert"><strong>沒有儲存成功，請再試一次。</strong></div>}
        {failed.length > 0 && <div className="sheet-error" role="alert">
          <strong>{failed.length === 1 ? `「${failed[0].item.name}」沒有加入` : `有 ${failed.length} 筆沒有加入`}</strong>
          <p>網路好像斷了。你輸入的內容還在，可以再試一次。</p>
          {replacing ? <div className="sheet-error-actions">
            <p>目前輸入的內容會被取代</p>
            <button type="button" className="btn danger" onClick={() => putBack(replacing, true)}>取代</button>
            <button type="button" className="btn ghost" onClick={() => setReplacing(null)}>取消</button>
          </div> : <div className="sheet-error-actions">
            <button type="button" className="btn danger" {...lockProps(lock)} onClick={() => { if (!lock.block()) queue.retry(); }}>{failed.length === 1 ? '再試一次' : '全部再試一次'}</button>
            {failed.length === 1 && <button type="button" className="btn ghost" onClick={() => putBack(failed[0])}>放回表單修改</button>}
          </div>}
        </div>}
        {!editing && queue.entries.length > 0 && <div className="recent">
          <p className="recent-latest" role="status">{latest && `已加入 ${describeFood(latest.item)}`}</p>
          <ul className="pills" aria-label="剛加入的食材">
            {hidden > 0 && <li className="pill more">…還有 {hidden} 項</li>}
            {pills.map((entry) => <li key={entry.key}>
              {entry.status === 'failed'
                ? <button type="button" className="pill failed" onClick={() => putBack(entry)}>{icons.alert}{entry.item.name} 沒加入</button>
                : <span className={`pill ${entry.status}`}>
                  {entry.status === 'added' ? icons.check : <Spinner />}{entry.item.name}{entry.status === 'sending' && ' 送出中'}
                </span>}
            </li>)}
          </ul>
        </div>}

        <div className="field-block">
          <div className="field-head"><label htmlFor={`${ids}-name`}>食材名稱</label><span className="muted">必填</span></div>
          <div className="name-row">
            <input id={`${ids}-name`} ref={nameField} className="field" value={form.name} maxLength={60} placeholder="例如：鮮奶"
              enterKeyHint="done" autoComplete="off" required aria-invalid={nameError || undefined}
              aria-describedby={nameError ? `${ids}-name-error` : hint?.length ? `${ids}-hint` : undefined}
              onChange={(event) => changeName(event.target.value)} />
            {/* The amount sits beside the name; its unit is only shown here and is chosen under "more fields". */}
            <div className={`mini-quantity${amountChanged ? ' changed' : ''}`}>
              <button type="button" className="step" aria-label="減少數量" disabled={!amountValid || amount - 1 <= 0}
                onClick={() => edit({ quantity: String(amount - 1) })}>{icons.minus}</button>
              <label className="sr-only" htmlFor={`${ids}-quantity`}>數量</label>
              <input id={`${ids}-quantity`} ref={quantityField} className="quantity" type="number" inputMode="decimal" min="0" step="any"
                value={form.quantity} style={{ width: `${Math.max(2, form.quantity.length) + 1}ch` }} aria-invalid={!amountValid || undefined}
                aria-describedby={amountValid ? `${ids}-unit-text` : `${ids}-unit-text ${ids}-quantity-error`}
                onChange={(event) => edit({ quantity: event.target.value })} />
              <button type="button" className="step" aria-label="增加數量"
                onClick={() => edit({ quantity: String((amountValid ? amount : 0) + 1) })}>{icons.plus}</button>
              <span className="mini-unit" aria-hidden="true">{form.unit}</span>
              <span className="sr-only" id={`${ids}-unit-text`}>單位：{form.unit}</span>
            </div>
          </div>
          {nameError && <p className="field-error" id={`${ids}-name-error`}>請輸入食材名稱</p>}
          {!amountValid && <p className="field-error" id={`${ids}-quantity-error`}>數量要大於 0</p>}
          {hint && hint.length > 0 && <p className="suggest-hint" id={`${ids}-hint`}>{icons.bulb}
            <span>已依「{suggestion!.word}」帶入建議：{hint.join(' · ')}。可以直接改。</span></p>}
        </div>

        <div className="field-block">
          <div className="field-head"><label id={`${ids}-expiry`} htmlFor={`${ids}-date`}>到期日</label>{form.sources.expiresAt === 'suggested' && <Tag />}</div>
          <div className="quick-picks" role="group" aria-labelledby={`${ids}-expiry`}>
            {quickPicks.map(([pick, label]) => <button type="button" key={pick} className="quick" aria-pressed={form.pick === pick}
              onClick={() => choosePick(pick)}>{label}</button>)}
          </div>
          {/* Typing a date keeps "custom" chosen, so the field does not vanish while it is being filled in. */}
          <input id={`${ids}-date`} ref={dateField} className="field" type="date" value={form.expiresAt} hidden={form.pick !== 'custom'}
            aria-describedby={`${ids}-date-text`}
            onChange={(event) => edit({ expiresAt: event.target.value, pick: 'custom' }, 'expiresAt')} />
          <p className="date-text" id={`${ids}-date-text`}>{form.expiresAt ? describeDate(form.expiresAt, today) : '未設定到期日'}</p>
        </div>

        <button type="button" className="more-toggle" aria-expanded={more} aria-controls={`${ids}-more`} onClick={toggleMore}>
          <strong>更多欄位</strong><span className="muted">{summary}</span>{icons.down}
        </button>
        <div id={`${ids}-more`} className="more-fields" hidden={!more}>
          {/* Unit and category sit side by side; the storage location goes on the row below. */}
          <div className="more-pair">
            <div className="field-block">
              <div className="field-head"><label htmlFor={`${ids}-unit`}>單位</label></div>
              <select id={`${ids}-unit`} className="field" value={form.unit} onChange={(event) => edit({ unit: event.target.value })}>
                {[...new Set([...units, form.unit])].map((value) => <option key={value}>{value}</option>)}
              </select>
            </div>
            <div className="field-block">
              <div className="field-head"><label htmlFor={`${ids}-category`}>分類</label>{!editing && form.sources.category === 'suggested' && <Tag />}</div>
              <select id={`${ids}-category`} className="field" value={form.category} onChange={(event) => edit({ category: event.target.value }, 'category')}>
                {Object.entries(categoryNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
          </div>
          <fieldset className="segmented">
            <legend>保存位置{!editing && form.sources.location === 'suggested' && <Tag />}</legend>
            {(Object.keys(locationNames) as Location[]).map((value) => <label key={value} className={form.location === value ? 'selected' : undefined}>
              <input type="radio" name={`${ids}-location`} value={value} checked={form.location === value}
                onChange={() => edit({ location: value }, 'location')} />
              <span>{locationNames[value]}</span>
            </label>)}
          </fieldset>
          <small>保存期限僅供建議，請依包裝與實際狀態確認。</small>
        </div>
      </div>

      <div className="sheet-foot">
        {lock.readOnly && <p className="sheet-offline-note" id="sheet-offline-note" role="status">
          {!lock.silent && (editing ? '目前離線，內容已保留，連線後可儲存' : '目前離線，內容已保留，連線後可加入')}</p>}
        {confirming ? <div className="sheet-confirm" role="alert">
          <p>{confirming}</p>
          <div className="sheet-foot-actions">
            <button type="button" className="btn danger" onClick={() => { queue.discardFailed(); close(); }}>放棄並關閉</button>
            <button type="button" className="btn primary" onClick={() => { setConfirming(null); nameField.current!.focus(); }}>留下</button>
          </div>
        </div> : editing ? <div className="sheet-foot-actions">
          <button type="button" className="btn secondary" onClick={close}>取消編輯</button>
          <button type="submit" className="btn primary" {...lockProps(lock, saving)}>{saving && <Spinner />}儲存變更</button>
        </div> : <button type="submit" className="btn primary block" {...lockProps(lock, false, !form.name.trim())}>{icons.plus}加入清單</button>}
      </div>
    </form>
  </Sheet>;
}
