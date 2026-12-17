import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation } from 'react-router';
import { activeFood, categoryNames, ConsumeButton, FoodRow, localDate, locationNames, shelfLife, units } from './food';
import type { FoodItem, Location } from './inventoryApi';
import type { ShellApp } from './Shell';
import { AddFoodButton, Empty, Gate, icons, PageHeader } from './ui';

type Filter = 'all' | Location;
const filterNames: Record<Filter, string> = { all: '全部', ...locationNames };
const matches = (filter: Filter) => (item: FoodItem) => filter === 'all' || item.location === filter;

export default function InventoryPage({ app }: { app: ShellApp }) {
  const active = activeFood(app.lists.inventory.entries);
  return <>
    <PageHeader app={app} title="庫存" sub={`${active.length} 項`}><AddFoodButton app={app} /></PageHeader>
    <Gate app={app} rows={5}><Inventory app={app} active={active} /></Gate>
  </>;
}

function Inventory({ app, active }: { app: ShellApp; active: FoodItem[] }) {
  const { lists } = app;
  const { entries: items, pending, update } = lists.inventory;
  const { state, key } = useLocation();
  const [open, setOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const nameField = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [name, setName] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [unit, setUnit] = useState('份');
  const [location, setLocation] = useState<Location>('fridge');
  const [category, setCategory] = useState('other');
  const [expiresAt, setExpiresAt] = useState('');
  const [editing, setEditing] = useState<FoodItem | null>(null);
  const visible = active.filter(matches(filter));

  function openForm() {
    setOpen(true);
    setFocusRequest((count) => count + 1);
  }
  useEffect(() => {
    if (focusRequest) nameField.current!.focus();
  }, [focusRequest]);
  useEffect(() => {
    if (state?.openAdd) openForm();
  }, [key]);

  function resetFood() {
    setEditing(null);
    setName('');
    setQuantity(1);
    setExpiresAt('');
    setCategory('other');
  }
  function editFood(item: FoodItem) {
    setEditing(item);
    setName(item.name);
    setQuantity(item.quantity);
    setUnit(item.unit);
    setLocation(item.location);
    setCategory(Object.hasOwn(categoryNames, item.category) ? item.category : 'other');
    setExpiresAt(item.expiresAt ?? '');
    openForm();
  }
  function submitFood(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !Number.isFinite(quantity) || quantity <= 0) return;
    const base = editing ?? { id: crypto.randomUUID(), createdAt: new Date().toISOString(), status: 'active' as const };
    const next = { ...base, name: name.trim(), quantity, unit, location, category, expiresAt: expiresAt || null };
    void update([next, ...items.filter((item) => item.id !== next.id)]);
    resetFood();
    nameField.current!.focus();
  }
  function changeName(value: string) {
    setName(value);
    if (editing) return;
    const rule = shelfLife.find((entry) => entry.words.some((word) => value.includes(word)));
    if (rule) {
      setCategory(rule.category);
      if (!expiresAt) { const date = new Date(); date.setDate(date.getDate() + rule.days); setExpiresAt(localDate(date)); }
    }
  }

  const title = editing ? '編輯食材' : '加入食材';
  return <>
    <section className="card section">
      <h2><button type="button" className="disclosure" aria-expanded={open} aria-controls="food-form" onClick={() => setOpen(!open)}>
        {title}{icons.down}
      </button></h2>
      <form id="food-form" hidden={!open} onSubmit={submitFood} className="form-grid">
        <label className="full">食材名稱<input ref={nameField} className="field" value={name} onChange={(event) => changeName(event.target.value)} maxLength={60} placeholder="例如：鮮奶" required /></label>
        <label>數量<input className="field" type="number" min="0" step="any" value={quantity} onChange={(event) => setQuantity(Number(event.target.value))} required /></label>
        <label>單位<select className="field" value={unit} onChange={(event) => setUnit(event.target.value)}>{[...new Set([...units, unit])].map((value) => <option key={value}>{value}</option>)}</select></label>
        <label>保存位置<select className="field" value={location} onChange={(event) => setLocation(event.target.value as Location)}>{Object.entries(locationNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>分類<select className="field" value={category} onChange={(event) => setCategory(event.target.value)}>{Object.entries(categoryNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label className="full">到期日<input className="field" type="date" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></label>
        <small className="full">保存期限僅供建議，請依包裝與實際狀態確認。</small>
        <button className="btn primary" type="submit" disabled={pending}>{editing ? '儲存變更' : '加入清單'}</button>
        {editing && <button className="btn secondary" type="button" onClick={resetFood}>取消編輯</button>}
      </form>
    </section>
    {active.length === 0
      ? <Empty icon={icons.inventory} title="冰箱還是空的" text="按右下角的「＋」加入第一項食材。">
        <button type="button" className="btn primary" onClick={openForm}>{icons.plus}加入食材</button>
      </Empty>
      : <div className="narrow">
        <div className="filters" role="group" aria-label="依保存位置篩選">
          {(Object.keys(filterNames) as Filter[]).map((value) => <button type="button" key={value} className="filter" aria-pressed={filter === value} onClick={() => setFilter(value)}>
            {filterNames[value]}<span className="count" aria-hidden="true">{active.filter(matches(value)).length}</span>
          </button>)}
        </div>
        {visible.length ? <div className="card"><ul className="list">{visible.map((item) => <FoodRow className="row stack" item={item} key={item.id}>
          <div className="actions">
            {lists.scope.householdId && <button className="btn secondary" disabled={pending} aria-label={`編輯 ${item.name}`} onClick={() => editFood(item)}>編輯</button>}
            <ConsumeButton lists={lists} item={item} />
            <button className="btn ghost" disabled={pending} aria-label={`刪除 ${item.name}`} onClick={() => void update(items.filter((entry) => entry.id !== item.id))}>刪除</button>
          </div>
        </FoodRow>)}</ul></div>
          : <div className="card filter-empty"><p>{filterNames[filter]}裡沒有食材。</p><button type="button" className="btn ghost" onClick={() => setFilter('all')}>看全部</button></div>}
      </div>}
  </>;
}
