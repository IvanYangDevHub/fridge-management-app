import { useState, useEffect, useRef, type CSSProperties } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { activeFood, FoodRow, locationNames } from './food';
import type { FoodItem, Location } from './inventoryApi';
import { lockProps, useWriteLock } from './offline';
import { horizontalSafeArea } from './safeArea';
import type { ShellApp } from './Shell';
import { AddFoodButton, Empty, Gate, icons, PageHeader } from './ui';

type Filter = 'all' | Location;
const filterNames: Record<Filter, string> = { all: '全部', ...locationNames };
const matches = (filter: Filter) => (item: FoodItem) => filter === 'all' || item.location === filter;

export default function InventoryPage({ app }: { app: ShellApp }) {
  const active = activeFood(app.lists.inventory.entries).filter((item) => !app.hiddenDeleteIds.includes(item.id));
  return <>
    <PageHeader app={app} title="庫存" sub={app.lists.inventory.unreachable ? undefined : `${active.length} 項`}><AddFoodButton app={app} /></PageHeader>
    <Gate app={app} rows={5} list="inventory"><Inventory app={app} active={active} /></Gate>
  </>;
}

function Inventory({ app, active }: { app: ShellApp; active: FoodItem[] }) {
  const { lists } = app;
  const lock = useWriteLock();
  const { search, pathname, hash, state } = useLocation();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState(() => new URLSearchParams(search).get('q') ?? '');
  const searchRef = useRef<HTMLInputElement>(null);
  const [countReady, setCountReady] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState<CSSProperties>({});
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const menuElement = useRef<HTMLDivElement>(null);
  const menuItem = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu || !menuTrigger.current || !menuElement.current) return;
    const rect = menuTrigger.current.getBoundingClientRect();
    const menuWidth = menuElement.current.getBoundingClientRect().width || 180;
    // 8px from either edge, plus the safe area on that side (landscape in an installed iOS app).
    const safe = horizontalSafeArea();
    const minRight = 8 + safe.right;
    const maxRight = Math.max(minRight, window.innerWidth - menuWidth - 8 - safe.left);
    const right = Math.min(maxRight, Math.max(minRight, window.innerWidth - rect.right));
    setMenuPosition(window.innerHeight - rect.bottom < 120
      ? { right, bottom: window.innerHeight - rect.top + 4 }
      : { right, top: rect.bottom + 4 });
    // The menu is fixed in place, so focusing it never needs a scroll (which would close it again).
    menuItem.current?.focus({ preventScroll: true });
  }, [menu]);
  // A press outside the menu, or any scroll, closes it. The press still acts on what it lands on (another row's "⋯"
  // opens its own menu in the same press); only a focus left stranded on the body goes back to the menu's "⋯".
  useEffect(() => {
    if (!menu) return;
    const trigger = menuTrigger.current;
    // Focusing a "⋯" that has left the page does nothing, so no check is needed for that.
    const returnFocus = () => trigger?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuElement.current?.contains(target) || trigger?.contains(target)) return;
      setMenu(null);
      // Runs after the press has moved focus (or not); it outlives this effect, which ends as the menu closes.
      setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) returnFocus(); });
    };
    const closeOnViewportChange = () => {
      const focusInMenu = menuElement.current?.contains(document.activeElement);
      setMenu(null);
      if (focusInMenu) returnFocus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', closeOnViewportChange, true);
    window.addEventListener('resize', closeOnViewportChange);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', closeOnViewportChange, true);
      window.removeEventListener('resize', closeOnViewportChange);
    };
  }, [menu]);
  useEffect(() => {
    app.setFoodMenuOpen(menu !== null);
    return () => app.setFoodMenuOpen(false);
  }, [menu]);
  useEffect(() => { setQuery(new URLSearchParams(search).get('q') ?? ''); }, [search]);
  useEffect(() => {
    const timer = setTimeout(() => setCountReady(true), 500);
    return () => clearTimeout(timer);
  }, [query]);
  function changeQuery(value: string) {
    setQuery(value); setCountReady(false);
    const params = new URLSearchParams(search);
    if (value) params.set('q', value); else params.delete('q');
    navigate({ pathname, search: params.toString() ? `?${params}` : '', hash }, { replace: true, state });
  }
  app.inventoryFilter.current = filter;
  /** Offline, "編輯" and "刪除" stay in the menu but only close it and say why (§2.2). */
  function blockMenuItem() {
    if (!lock.block()) return false;
    setMenu(null);
    menuTrigger.current?.focus();
    return true;
  }
  const needle = query.trim().toLocaleLowerCase();
  const searched = active.filter((item) => !needle || item.name.toLocaleLowerCase().includes(needle));
  const visible = searched.filter(matches(filter));

  // Every batch still waiting in this household counts (§3.10 point 6).
  const syncingCount = app.transferSyncing.filter((entry) => entry.householdId === lists.scope.householdId).reduce((sum, entry) => sum + entry.count, 0);

  return <>
    {syncingCount > 0 && <div className="narrow"><div className="transfer-notice is-done" role="status" id="inv-syncing">
      <strong>{icons.refresh}剛轉入的 {syncingCount} 件還在同步</strong>
      <p>已成功加入庫存，稍後會自動出現在這裡，不需要再送一次。</p>
    </div></div>}
    {active.length === 0 && !query
      ? <Empty icon={icons.inventory} title="冰箱還是空的" text="按右下角的「＋」加入第一項食材。">
        <button type="button" className="btn primary" {...lockProps(lock)} onClick={(event) => {
          if (!lock.block(event)) app.openAdd(event.currentTarget);
        }}>{icons.plus}加入食材</button>
      </Empty>
      : <div className="narrow">
        <div className="inventory-tools">
          <div className="inventory-search" role="search">{icons.search}<label className="sr-only" htmlFor="inventory-search">搜尋食材</label>
            <input id="inventory-search" ref={searchRef} type="search" enterKeyHint="search" placeholder="搜尋食材名稱" value={query}
              onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.preventDefault(); changeQuery(''); event.currentTarget.focus(); } }}
              onChange={(event) => changeQuery(event.target.value)} />
            {query && <button type="button" className="icon-btn" aria-label="清除搜尋" onClick={() => { changeQuery(''); searchRef.current?.focus(); }}>{icons.x}</button>}
          </div>
        <div className="filters" role="group" aria-label="依保存位置篩選">
          {(Object.keys(filterNames) as Filter[]).map((value) => <button type="button" key={value} className="filter" aria-pressed={filter === value} onClick={() => setFilter(value)}>
            {filterNames[value]}<span className="count" aria-hidden="true">{searched.filter(matches(value)).length}</span>
          </button>)}
        </div>
        {needle && <p className="search-count" role="status">{countReady ? `找到 ${visible.length} 項` : ''}</p>}
        </div>
        {visible.length ? <div className="card"><ul className="list">{visible.map((item) => <FoodRow className={`row stack${app.conflictFoodId === item.id ? ' food-conflict' : ''}`} item={item} key={item.id}
          unconfirmed={app.unconfirmedDeleteIds.includes(item.id)}>
          {app.conflictFoodId === item.id && <p className="food-conflict-message" role="alert">家人剛更新了這筆，請重新確認
            <button type="button" className="btn ghost" onClick={app.clearFoodConflict}>知道了</button></p>}
          <div className="actions">
            <button className="btn secondary" {...lockProps(lock, lists.inventory.pending)} aria-haspopup="dialog" aria-label={`用掉 ${item.name}`} onClick={(event) => {
              if (lock.block(event)) return;
              app.clearFoodConflict(); app.openUse(item, event.currentTarget);
            }}>用掉</button>
            <button ref={menu === item.id ? menuTrigger : undefined} className={`icon-btn more-button${menu === item.id ? ' open' : ''}`} type="button" aria-label={`更多操作：${item.name}`}
              aria-haspopup="menu" aria-expanded={menu === item.id} onClick={(event) => { menuTrigger.current = event.currentTarget; setMenu(menu === item.id ? null : item.id); }}
              onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); setMenu(item.id); } }}>
              {icons.more}
            </button>
            {menu === item.id && <div ref={menuElement} className="more-menu" role="menu" style={menuPosition} onKeyDown={(event) => {
              const controls = [...(event.currentTarget.querySelectorAll('[role=menuitem]') as NodeListOf<HTMLButtonElement>)];
              const index = controls.indexOf(document.activeElement as HTMLButtonElement);
              if (event.key === 'Escape') { event.preventDefault(); setMenu(null); menuTrigger.current?.focus(); }
              else if (event.key === 'ArrowDown') { event.preventDefault(); controls[(index + 1) % controls.length]?.focus(); }
              else if (event.key === 'ArrowUp') { event.preventDefault(); controls[(index - 1 + controls.length) % controls.length]?.focus(); }
              else if (event.key === 'Home') { event.preventDefault(); controls[0]?.focus(); }
              else if (event.key === 'End') { event.preventDefault(); controls.at(-1)?.focus(); }
              else if (event.key === 'Tab') setMenu(null);
            }}>
              <button ref={menuItem} type="button" role="menuitem" aria-label={`編輯 ${item.name}`} {...lockProps(lock)} onClick={() => {
                if (blockMenuItem()) return;
                setMenu(null); app.clearFoodConflict(); app.openEdit(item, menuTrigger.current);
              }}>{icons.edit}編輯</button>
              <button type="button" role="menuitem" aria-label={`刪除 ${item.name}`} {...lockProps(lock)} onClick={(event) => {
                if (blockMenuItem()) return;
                setMenu(null); app.clearFoodConflict(); app.deleteFood(item, event.detail === 0);
              }}>{icons.trash}刪除</button>
            </div>}
          </div>
        </FoodRow>)}</ul></div>
          : needle && !searched.length ? <div className="card empty"><h2>找不到「{query.trim()}」</h2><p>換個關鍵字試試，或直接把它加進庫存。</p><div className="empty-actions"><button type="button" className="btn ghost" onClick={() => changeQuery('')}>清除搜尋</button><button type="button" className="btn primary" {...lockProps(lock)} onClick={(event) => { if (!lock.block(event)) app.openAdd(event.currentTarget, query.trim()); }}>加入「{query.trim()}」</button></div></div>
            : needle && filter !== 'all' ? <div className="card filter-empty"><div><p>{filterNames[filter]}裡找不到「{query.trim()}」</p><small>其他位置有 {searched.length} 項。</small></div><button type="button" className="btn ghost" onClick={() => setFilter('all')}>看全部位置</button></div>
            : <div className="card filter-empty"><p>{filterNames[filter]}裡沒有食材。</p><button type="button" className="btn ghost" onClick={() => setFilter('all')}>看全部</button></div>}
      </div>}
  </>;
}
