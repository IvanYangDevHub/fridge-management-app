import { useState } from 'react';
import { activeFood, ConsumeButton, FoodRow, locationNames } from './food';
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
  const { entries: items, pending } = lists.inventory;
  const [filter, setFilter] = useState<Filter>('all');
  app.inventoryFilter.current = filter;
  const visible = active.filter(matches(filter));

  return <>
    {active.length === 0
      ? <Empty icon={icons.inventory} title="冰箱還是空的" text="按右下角的「＋」加入第一項食材。">
        <button type="button" className="btn primary" onClick={(event) => app.openAdd(event.currentTarget)}>{icons.plus}加入食材</button>
      </Empty>
      : <div className="narrow">
        <div className="filters" role="group" aria-label="依保存位置篩選">
          {(Object.keys(filterNames) as Filter[]).map((value) => <button type="button" key={value} className="filter" aria-pressed={filter === value} onClick={() => setFilter(value)}>
            {filterNames[value]}<span className="count" aria-hidden="true">{active.filter(matches(value)).length}</span>
          </button>)}
        </div>
        {visible.length ? <div className="card"><ul className="list">{visible.map((item) => <FoodRow className="row stack" item={item} key={item.id}>
          <div className="actions">
            {lists.scope.householdId && <button className="btn secondary" disabled={pending} aria-label={`編輯 ${item.name}`} onClick={(event) => app.openEdit(item, event.currentTarget)}>編輯</button>}
            <ConsumeButton lists={lists} item={item} />
            <button className="btn ghost" disabled={pending} aria-label={`刪除 ${item.name}`} onClick={() => void lists.inventory.update(items.filter((entry) => entry.id !== item.id))}>刪除</button>
          </div>
        </FoodRow>)}</ul></div>
          : <div className="card filter-empty"><p>{filterNames[filter]}裡沒有食材。</p><button type="button" className="btn ghost" onClick={() => setFilter('all')}>看全部</button></div>}
      </div>}
  </>;
}
