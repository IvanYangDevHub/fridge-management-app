import { useRef, useState, type FormEvent } from 'react';
import { lockProps, useWriteLock } from './offline';
import type { ShellApp } from './Shell';
import type { ShoppingItem } from './shoppingApi';
import { MAX_TRANSFER } from './transferDraft';
import { Empty, Gate, icons, PageHeader } from './ui';

export default function ShoppingPage({ app }: { app: ShellApp }) {
  const todo = app.lists.shopping.entries.filter((item) => !item.completed);
  return <>
    <PageHeader app={app} title="採買清單"
      sub={app.lists.ready && app.lists.shopping.ready ? (todo.length ? `${todo.length} 項待買` : '沒有待買項目') : undefined} />
    <Gate app={app} rows={4} list="shopping"><Shopping app={app} todo={todo} /></Gate>
  </>;
}

function Shopping({ app, todo }: { app: ShellApp; todo: ShoppingItem[] }) {
  const { entries, pending, update } = app.lists.shopping;
  const lock = useWriteLock();
  const [text, setText] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const name = text.trim();
  const duplicate = todo.some((item) => item.name === name);
  // Items already moved into the inventory leave "已買到" at once, even while the list catches up (§3.10).
  const hidden = new Set(app.transferHiddenIds);
  const done = entries.filter((item) => item.completed && !hidden.has(item.id));

  async function add(event: FormEvent) {
    event.preventDefault();
    // Before the field is emptied, so what was typed stays there offline.
    if (lock.block(event)) return;
    setText('');
    field.current!.focus();
    if (await update([{ id: crypto.randomUUID(), name, completed: false }, ...entries]) !== 'saved') setText(name);
  }

  const locked = lock.readOnly && !pending;
  const rows = (items: ShoppingItem[]) => <div className="card"><ul className="list">{items.map((item) => <li className="row" key={item.id}>
    <label className={`check${locked ? ' is-locked' : ''}`}>
      {/* A press on the box or its label, or Space, is a click: cancelling it keeps the box as it was. */}
      <input type="checkbox" {...lockProps(lock, pending)} checked={item.completed} onClick={(event) => lock.block(event)}
        onChange={() => {
          if (lock.block()) return;
          void update(entries.map((entry) => entry.id === item.id ? { ...entry, completed: !entry.completed } : entry));
        }} />
      <span>{item.name}</span>
    </label>
    <button type="button" className="icon-btn" {...lockProps(lock, pending)} aria-label={`移除 ${item.name}`}
      onClick={(event) => {
        if (lock.block(event)) return;
        void update(entries.filter((entry) => entry.id !== item.id));
      }}>{icons.x}</button>
  </li>)}</ul></div>;

  return <div className="narrow">
    <form className="add-row" onSubmit={(event) => void add(event)}>
      <label className="add-field"><span className="sr-only">新增採買項目</span>
        <input ref={field} className="field" value={text} onChange={(event) => setText(event.target.value)} placeholder="要買什麼？"
          maxLength={100} enterKeyHint="done" aria-invalid={duplicate} aria-describedby={duplicate ? 'shopping-duplicate' : undefined} />
      </label>
      <button className="btn primary" {...lockProps(lock, pending, !name || duplicate)}>加入</button>
    </form>
    {duplicate && <p className="field-error" id="shopping-duplicate">清單裡已經有「{name}」</p>}
    {todo.length === 0 && done.length === 0 && <Empty icon={icons.shopping} title="採買清單是空的" text="在上方輸入想買的東西，或從「今天」的料理建議加入缺少的材料。" />}
    {todo.length > 0 && rows(todo)}
    {app.lists.scope.householdId && done.length > 0 && <TransferDock app={app} done={done} />}
    {done.length > 0 && <><p className="group-label">已買到 {done.length}</p>{rows(done)}</>}
  </div>;
}

/** §2: the way from "已買到" into the inventory; checking an item off never opens anything by itself. */
function TransferDock({ app, done }: { app: ShellApp; done: ShoppingItem[] }) {
  const lock = useWriteLock();
  const ids = new Set(done.map((item) => item.id));
  const unsure = app.unresolvedTransferIds.filter((id) => ids.has(id)).length;
  const over = done.length > MAX_TRANSFER;
  const [kind, icon, note] = lock.readOnly ? [' is-offline', icons.wifiOff, '目前離線，連線後才能轉入庫存。勾選的已買項目都會留著。']
    : unsure ? [' is-limit', icons.alert, `有 ${unsure} 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。`]
    : over ? [' is-limit', icons.alert, `已買 ${done.length} 件，一次最多轉 ${MAX_TRANSFER} 件。先轉前 ${MAX_TRANSFER} 件，剩下 ${done.length - MAX_TRANSFER} 件下一批再轉。`]
    : ['', icons.check, '會先帶入放哪裡、何時到期，確認後才入庫。'];
  return <div className="transfer-dock" id="transfer-dock">
    <button type="button" className="btn primary transfer-go" id="transfer-open" {...lockProps(lock, app.lists.shopping.pending, false, 'transfer-note')}
      onClick={(event) => {
        if (lock.block(event)) return;
        app.openTransfer(done.slice(0, MAX_TRANSFER), event.currentTarget);
      }}>{icons.moveIn}<span>{over ? `轉入前 ${MAX_TRANSFER} 件已買項目` : `將已買項目轉入庫存（${done.length} 件）`}</span></button>
    <p className={`transfer-dock-note${kind}`} id="transfer-note">{icon}<span>{note}</span></p>
  </div>;
}
