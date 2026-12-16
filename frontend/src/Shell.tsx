import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, Navigate, NavLink, Route, Routes, ScrollRestoration, useLocation, useNavigate } from 'react-router';
import { useAddQueue, type QueuedFood } from './addQueue';
import { FoodSheet, type SheetRequest } from './FoodSheet';
import { readInventory, saveInventory, type FoodItem, type Location } from './inventoryApi';
import InventoryPage from './InventoryPage';
import type { ListScope } from './listRequest';
import { readShopping, saveShopping } from './shoppingApi';
import ShoppingPage from './ShoppingPage';
import TodayPage from './TodayPage';
import { Banner, icons, PageHeader } from './ui';
import { useListSync, type ListFeedback } from './useListSync';

type Toast = { message: string; link?: ReactNode };

/** Both family lists, read once for the whole app so every page shares them. */
export function useLists(scope: ListScope) {
  const [toast, setToast] = useState<Toast | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  function report(feedback: ListFeedback) {
    if (feedback.saved) {
      setToast({ message: feedback.message });
      setError(null);
    } else if (feedback.conflict) setConflict(feedback.message);
    else setError(feedback.message);
  }
  const inventory = useListSync(scope, readInventory, saveInventory, '庫存已儲存', report);
  const shopping = useListSync(scope, readShopping, saveShopping, '採買清單已儲存', report);

  useEffect(() => {
    setConflict(null);
    setError(null);
  }, [scope.householdId, scope.code]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(timer);
  }, [toast]);

  return {
    scope, inventory, shopping, toast, setToast, conflict, setConflict, error, setError,
    configured: Boolean(scope.householdId || scope.code),
    ready: inventory.ready && shopping.ready,
    loadError: inventory.loadError || shopping.loadError,
    reload() {
      inventory.reload();
      shopping.reload();
    },
  };
}

export type Lists = ReturnType<typeof useLists>;
export type ShellApp = {
  lists: Lists; unset: ReactNode; lastPage: RefObject<string | null>;
  /** Opens the add panel on the current page; `trigger` gets focus back when it closes. */
  openAdd: (trigger?: HTMLElement | null, name?: string) => void;
  openEdit: (item: FoodItem, trigger: HTMLElement | null) => void;
  /** The inventory page's location filter, which new food starts in. */
  inventoryFilter: RefObject<'all' | Location>;
};

const tabs = [
  { to: '/today', label: '今天', icon: icons.today },
  { to: '/inventory', label: '庫存', icon: icons.inventory },
  { to: '/shopping', label: '採買', icon: icons.shopping },
  { to: '/household', label: '家庭', icon: icons.household },
];

function Redirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: '/today', search, hash }} replace />;
}

export function Shell({ lists, householdName, email, unset, notice, household }: {
  lists: Lists; householdName: string; email?: string; unset: ReactNode; notice?: ReactNode; household: ReactNode;
}) {
  const here = useLocation();
  const { pathname } = here;
  const navigate = useNavigate();
  const lastPage = useRef<string>(null);
  const inventoryFilter = useRef<'all' | Location>('all');
  const [sheet, setSheet] = useState<SheetRequest | null>(null);
  const sheetOpen = useRef(false);
  sheetOpen.current = sheet !== null;
  const sheetEntry = useRef<string | null>(null);
  const closing = useRef(false);
  const guard = useRef(() => false);
  const moreOpen = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const listsNow = useRef(lists);
  listsNow.current = lists;
  const queue = useAddQueue(() => listsNow.current.inventory, announce);

  /** Added food reports into the open panel; once the panel is closed it reports in a toast. */
  function announce({ item, status }: QueuedFood) {
    if (sheetOpen.current) return;
    lists.setToast(status === 'added' ? { message: `已加入 ${item.name}` } : {
      message: `「${item.name}」沒有加入`,
      link: <button type="button" className="toast-action" onClick={() => openAdd(null)}>開啟</button>,
    });
  }

  const sameAddress = { pathname, search: here.search, hash: here.hash };
  function openSheet(request: SheetRequest) {
    returnFocus.current = request.trigger;
    if (request.mode === 'add') queue.forgetAdded();
    setSheet(request);
    navigate(sameAddress, { state: { sheet: request.mode } });
  }
  function openAdd(trigger: HTMLElement | null = null, name?: string) {
    const filter = inventoryFilter.current;
    openSheet({ mode: 'add', name, trigger, location: pathname === '/inventory' && filter !== 'all' ? filter : 'fridge' });
  }
  const openEdit = (item: FoodItem, trigger: HTMLElement | null) => openSheet({ mode: 'edit', item, trigger });
  function closeSheet() {
    if (!sheetEntry.current) return setSheet(null);
    closing.current = true;
    navigate(-1);
  }

  // The open panel owns one history entry, so the phone's back button closes the panel before leaving the page.
  useEffect(() => {
    const marked = Boolean((here.state as { sheet?: string } | null)?.sheet);
    if (sheet && marked) sheetEntry.current = here.key;
    else if (marked) navigate(sameAddress, { replace: true, state: null });
    else if (sheet && sheetEntry.current) {
      sheetEntry.current = null;
      const ask = !closing.current && guard.current();
      closing.current = false;
      if (ask) navigate(sameAddress, { state: { sheet: sheet.mode } });
      else setSheet(null);
    }
  }, [here.key]);
  useEffect(() => {
    if (sheet || !returnFocus.current) return;
    if (returnFocus.current.isConnected) returnFocus.current.focus();
    returnFocus.current = null;
  }, [sheet]);

  const app = { lists, unset, lastPage, openAdd, openEdit, inventoryFilter };
  const fab = lists.ready && (pathname === '/today' || pathname === '/inventory');

  return <div className={`shell${lists.toast ? ' toast-visible' : ''}`}>
    <a className="skip-link" href="#main">跳到主要內容</a>
    <header className="topbar"><Link className="household-chip" to="/household">{icons.household}{householdName}</Link></header>
    <main id="main" className={fab ? 'main has-fab' : 'main'}>
      {notice}
      <Routes>
        <Route path="/today" element={<TodayPage app={app} />} />
        <Route path="/inventory" element={<InventoryPage app={app} />} />
        <Route path="/shopping" element={<ShoppingPage app={app} />} />
        <Route path="/household" element={<>
          <PageHeader app={app} title="家庭" sub="成員、邀請與通知設定" />
          <div className="narrow">{household}</div>
        </>} />
        <Route path="*" element={<Redirect />} />
      </Routes>
    </main>
    {fab && <button type="button" className="fab" aria-label="加入食材" hidden={sheet !== null}
      onClick={(event) => openAdd(event.currentTarget)}>{icons.plus}</button>}
    {sheet && <FoodSheet request={sheet} lists={lists} queue={queue}
      moreOpen={moreOpen} guard={guard} close={closeSheet} />}
    <aside className="sidebar">
      <p className="brand">鮮日子</p>
      <nav className="tabbar" aria-label="主要導覽">
        {tabs.map((tab) => <NavLink key={tab.to} to={tab.to} className="tab">
          <span className="tab-icon">{tab.icon}</span><span>{tab.label}</span>
        </NavLink>)}
      </nav>
      <p className="side-foot"><strong>{householdName}</strong>{email}</p>
    </aside>
    <div className="toast" role="status">{lists.toast && <><span>{lists.toast.message}</span>{lists.toast.link}</>}</div>
    {lists.conflict !== null && <Banner className="banner conflict-notice" title="儲存衝突" text={lists.conflict}>
      <button type="button" className="btn danger" aria-label="關閉儲存衝突提示" onClick={() => lists.setConflict(null)}>關閉</button>
    </Banner>}
    <ScrollRestoration />
  </div>;
}
