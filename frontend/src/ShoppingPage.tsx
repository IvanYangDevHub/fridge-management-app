import { useRef, useState, type FormEvent } from 'react';
import type { ShellApp } from './Shell';
import type { ShoppingItem } from './shoppingApi';
import { Empty, Gate, icons, PageHeader } from './ui';

export default function ShoppingPage({ app }: { app: ShellApp }) {
  const todo = app.lists.shopping.entries.filter((item) => !item.completed);
  return <>
    <PageHeader app={app} title="採買清單"
      sub={app.lists.ready ? (todo.length ? `${todo.length} 項待買` : '沒有待買項目') : undefined} />
    <Gate app={app} rows={4}><Shopping app={app} todo={todo} /></Gate>
  </>;
}

function Shopping({ app, todo }: { app: ShellApp; todo: ShoppingItem[] }) {
  const { entries, pending, update } = app.lists.shopping;
  const [text, setText] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const name = text.trim();
  const duplicate = todo.some((item) => item.name === name);
  const done = entries.filter((item) => item.completed);

  async function add(event: FormEvent) {
    event.preventDefault();
    setText('');
    field.current!.focus();
    if (await update([{ id: crypto.randomUUID(), name, completed: false }, ...entries]) !== 'saved') setText(name);
  }

  const rows = (items: ShoppingItem[]) => <div className="card"><ul className="list">{items.map((item) => <li className="row" key={item.id}>
    <label className="check">
      <input type="checkbox" disabled={pending} checked={item.completed}
        onChange={() => void update(entries.map((entry) => entry.id === item.id ? { ...entry, completed: !entry.completed } : entry))} />
      <span>{item.name}</span>
    </label>
    <button type="button" className="icon-btn" disabled={pending} aria-label={`移除 ${item.name}`}
      onClick={() => void update(entries.filter((entry) => entry.id !== item.id))}>{icons.x}</button>
  </li>)}</ul></div>;

  return <div className="narrow">
    <form className="add-row" onSubmit={(event) => void add(event)}>
      <label className="add-field"><span className="sr-only">新增採買項目</span>
        <input ref={field} className="field" value={text} onChange={(event) => setText(event.target.value)} placeholder="要買什麼？"
          maxLength={100} enterKeyHint="done" aria-invalid={duplicate} aria-describedby={duplicate ? 'shopping-duplicate' : undefined} />
      </label>
      <button className="btn primary" disabled={!name || duplicate || pending}>加入</button>
    </form>
    {duplicate && <p className="field-error" id="shopping-duplicate">清單裡已經有「{name}」</p>}
    {entries.length === 0 && <Empty icon={icons.shopping} title="採買清單是空的" text="在上方輸入想買的東西，或從「今天」的料理建議加入缺少的材料。" />}
    {todo.length > 0 && rows(todo)}
    {done.length > 0 && <><p className="group-label">已買到 {done.length}</p>{rows(done)}</>}
  </div>;
}
