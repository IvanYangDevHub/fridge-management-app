import { useId, useLayoutEffect, useRef, useState } from 'react';
import { captureErrors, type CaptureRow } from './captureDraft';
import { addDays, daysBetween } from './expiryDates';
import { locationNames, units } from './food';
import { suggestInventory, type Location } from './inventoryApi';
import { lockProps, useSheetLock } from './offline';
import { amountOf, chipLabels, expiryPickFor, moveRow, prefill, type RowErrors } from './transferDraft';
import { icons } from './ui';

type Props = {
  row: CaptureRow; householdId: string; date: string; locked: boolean; validate: boolean; rejected: boolean;
  change: (transform: (row: CaptureRow) => CaptureRow) => void;
  denied: (error: unknown) => boolean;
};

export function CaptureItem({ row, householdId, date, locked, validate, rejected, change, denied }: Props) {
  const id = useId();
  const name = row.name.trim();
  const label = name || '沒有品名的項目';
  const long = name.length > 100;
  const lock = useSheetLock();
  // What the next commit focuses: the name field (or the button standing for it), or the heading (#100).
  const focus = useRef<'main' | 'heading' | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const main = useRef<HTMLInputElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const dateField = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const sequence = useRef(0);
  const stale = !!name && name !== row.suggestedName;
  const categoryOnly = row.touched.location && row.touched.expiresAt;
  const edit = (patch: Partial<CaptureRow>) => change(current => ({ ...current, ...patch }));
  const focusMain = () => (main.current ?? action.current)!.focus();
  useLayoutEffect(() => {
    const target = focus.current;
    focus.current = null;
    if (target === 'heading') heading.current!.focus();
    else if (target) focusMain();
  });

  // Only typing or an explicit retry starts work. Reconnection and unlocking can only cancel it.
  const pending = useRef<AbortController | null>(null);
  const blocked = lock.readOnly || locked || !row.checked || !stale || long;
  useLayoutEffect(() => {
    if (blocked) {
      pending.current?.abort();
      setLoading(false);
    }
  }, [blocked]);
  useLayoutEffect(() => {
    if (blocked) return;
    const controller = new AbortController();
    pending.current = controller;
    const request = ++sequence.current;
    setLoading(true);
    const timeout = setTimeout(() => { controller.abort(); setLoading(false); }, 8000);
    const current = () => request === sequence.current && !controller.signal.aborted;
    void suggestInventory(householdId, [name], date, controller.signal).then(([suggestion]) => {
      if (!current()) return;
      change(latest => ({ ...prefill(latest, suggestion, date), suggestedName: name, updated: true, spoken: false }));
      setLoading(false);
    }, error => {
      if (current()) { setLoading(false); denied(error); }
    }).finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [name, retry]);

  // A locked list (saving, or a 409 request_conflict) cannot be changed: restoring would also focus a field that is not there.
  if (!row.checked) return <li className="cap-removed" role="status"><span>已刪除「{label}」</span>
    {!locked && <button type="button" ref={action} className="btn ghost" aria-label={`復原 ${label}`}
      onClick={() => { focus.current = 'main'; edit({ checked: true, editing: false }); }}>{icons.undo}復原</button>}</li>;

  const suggestion = categoryOnly ? null : loading ? <p className="cap-suggest" role="status"><span className="spinner" aria-hidden="true" />正在依新品名更新建議…</p>
    : stale ? <div className="cap-suggest-stale">
      <p className="cap-suggest is-failed" id={id+'-sg'} role="status">{icons.alert}
        <span key={String(lock.silent)}>{`${lock.readOnly ? '目前離線，' : ''}建議沒有更新，請自己確認放在哪裡和到期日。`}</span></p>
      {!locked && !long && <button type="button" className="btn secondary cap-suggest-retry" aria-label={`重新取得 ${name} 的建議`}
        {...lockProps({ ...lock, describedBy: id+'-sg' })} onClick={() => {
          // Editing, the button hides and the keyboard would cover the new suggestion: focus goes to the heading (#100).
          if (!lock.block()) { (main.current ? heading.current! : action.current!).focus(); setRetry(retry + 1); }
        }}>{icons.refresh}重新取得建議</button>}</div>
    : row.updated && name === row.suggestedName && <p className="cap-suggest" role="status">{icons.preset}已依新品名更新建議；你改過的欄位不會變。</p>;

  // A name over the limit can only come from recognition or an AI supplement; say so as soon as the editor opens.
  const errors: RowErrors = validate ? captureErrors(row) : long ? { name: captureErrors(row).name } : {};
  const bad = Object.keys(errors).length > 0;
  const error = (field: keyof RowErrors) => errors[field] && <p className="field-error" id={id+field}>{icons.alert}<span>{errors[field]}</span></p>;
  const aria = (field: keyof RowErrors, description = '') => ({
    'aria-invalid': Boolean(errors[field]) || undefined,
    'aria-describedby': [errors[field] && id+field, description].filter(Boolean).join(' ') || undefined,
  });
  const amount = amountOf(row.quantity);
  const expiry = row.expiresAt;
  const monthDay = `${Number(expiry.slice(5,7))}月${Number(expiry.slice(8))}日`;
  const relative = `（${daysBetween(date, expiry)} 天後）`;
  const setDate = (expiresAt: string, badDate: boolean) => edit({ expiresAt, badDate,
    pick: expiryPickFor(expiresAt, date), touched: { ...row.touched, expiresAt: true } });
  const editing = row.editing && !locked;
  const added = row.origin === 'ai' || row.origin === 'manual';
  const classes = ['cap-item', editing && 'is-editing', (bad || rejected) ? 'is-invalid' : row.defaulted && 'is-warn', added && 'is-new'];
  return <li className={classes.filter(Boolean).join(' ')}>
    <div className="cap-item-head">
      <h3 ref={heading} tabIndex={-1} className={name ? 'cap-name' : 'cap-name is-empty'} id={id+'-n'}>{long ? [...name].slice(0,40).join('')+'…' : name || '（沒有品名）'}</h3>
      {!locked && <button type="button" className="btn cap-del" aria-label={`刪除 ${label}`}
        onClick={() => { focus.current = 'main'; edit({ checked: false }); }}>{icons.trash}刪除</button>}
    </div>
    {(row.spoken || added) && <div className="cap-tags">
      {row.spoken && <span className="source-tag is-spoken">{icons.mic}依你說的位置</span>}
      {row.origin === 'ai' ? <span className="source-tag is-ai">{icons.receipt}AI 補充</span>
        : added && <span className="source-tag is-manual">{icons.edit}手動加入</span>}</div>}
    {row.defaulted && <p id={id+'-w'} className="cap-warn">{icons.alert}沒辨識到數量，先填 1，請確認</p>}
    {rejected && <p className="field-error">{icons.alert}這一項沒有被接受，請檢查品名、數量與日期。</p>}
    {!editing ? <>
      <dl className="cap-facts">
        <div><dt>數量</dt><dd>{row.quantity} {row.unit}</dd></div>
        <div><dt>放在</dt><dd>{locationNames[row.location]}</dd></div>
        <div><dt>到期</dt><dd>{expiry ? <>{monthDay}<small>{relative}</small></> : '不設效期'}</dd></div>
      </dl>
      {suggestion}
      {!locked && <button type="button" ref={action} className="btn secondary cap-edit" aria-expanded="false" aria-describedby={id+'-n'}
        onClick={() => { focus.current = 'heading'; edit({ editing: true }); }}>{icons.edit}修改</button>}
    </> : <div className="cap-editor" id={id+'-ed'}>
      <div className="field-block">
        <div className="field-head"><label htmlFor={id}>品名</label>
          <span id={id+'-cnt'} className={long ? 'cap-count is-over' : 'cap-count'}>{name.length}／100 字</span></div>
        <input id={id} className="field" ref={main} autoComplete="off" enterKeyHint="done" value={row.name}
          {...aria('name', id+'-cnt')} onChange={e => edit({ name: e.target.value })} />
        {error('name')}{suggestion}
      </div>
      <div className="field-block"><label className="cap-label" htmlFor={id+'-q'}>數量</label>
        <div className="transfer-qty"><div className={`mini-quantity${errors.quantity ? ' is-invalid' : row.defaulted ? ' changed' : ''}`}>
          <button type="button" className="step" aria-label={`減少 ${label} 的數量`} disabled={!(amount - 1 > 0)}
            onClick={() => edit({ quantity: String(amount - 1) })}>{icons.minus}</button>
          <input className="quantity" id={id+'-q'} type="number" min="0" step="any" inputMode="decimal" value={row.quantity}
            style={{ width: `${Math.max(2, row.quantity.length)+1}ch` }} {...aria('quantity', row.defaulted ? id+'-w' : '')}
            onChange={e => edit({ quantity: e.target.value })} />
          <button type="button" className="step" aria-label={`增加 ${label} 的數量`}
            onClick={() => edit({ quantity: String((amount > 0 ? amount : 0) + 1) })}>{icons.plus}</button>
        </div>
        <select className="field" aria-label="單位" value={row.unit} onChange={e => edit({ unit: e.target.value })}>
          {[...new Set([...units, row.unit])].map(unit => <option key={unit}>{unit}</option>)}
        </select></div>
        {error('quantity')}
      </div>
      <fieldset className="segmented"><legend>放在哪裡</legend>
        {(Object.keys(locationNames) as Location[]).map(location => <label key={location} className={location === row.location ? 'selected' : ''}>
          <input type="radio" name={id+'-location'} checked={location === row.location} value={location}
            onChange={() => change(current => ({ ...moveRow(current, location, date), spoken: false }))} />
          <span>{locationNames[location]}</span></label>)}
      </fieldset>
      <div className="field-block"><span className="cap-label" id={id+'-xl'}>到期日</span>
        <div className="cap-chips" role="group" aria-labelledby={id+'-xl'}>
          {chipLabels.map(([pick, text]) => <button key={pick} type="button" className="quick" aria-label={`${text}（${label}）`}
            aria-pressed={pick === (row.pick ?? 'none')} onClick={() => {
              dateField.current!.value = '';
              setDate(pick === 'none' ? '' : addDays(date, Number(pick)), false);
            }}>{text}</button>)}
        </div>
        <div className="transfer-date"><input ref={dateField} className="field" type="date" min="2000-01-01" max="2099-12-31"
          value={expiry} aria-label="到期日期" {...aria('expiresAt', id+'-dt')}
          onInput={e => setDate(e.currentTarget.value, e.currentTarget.validity.badInput)}
          onChange={e => setDate(e.target.value, e.target.validity.badInput)} />
          <p className="date-text" id={id+'-dt'}>{expiry ? monthDay+'到期'+relative : '不設到期日'}</p>
        </div>{error('expiresAt')}
      </div>
      <button type="button" className="btn secondary block cap-edit" aria-expanded="true" aria-controls={id+'-ed'} aria-label={`改好了 ${label}`}
        onClick={() => { focus.current = 'main'; edit({ editing: false, defaulted: false }); }}>{icons.check}改好了</button>
    </div>}
  </li>;
}
