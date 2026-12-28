import { Component, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { Session } from './AuthApp';
import { icon } from './adminIcons';
import { UpdateContext } from './UpdatePrompt';
import './adminEntry.css';

export const isAdminPath = (p: string) => p === '/admin' || p.startsWith('/admin/');
export const adminFlag = (s: Session) => typeof s.isAdmin === 'boolean' ? s.isAdmin : undefined;
export type Check = 'idle' | 'pending' | 'failed' | 'mismatch';
export const AdminEntryLink = () => <div className="admin-entry"><p>你擁有系統管理權限</p>
  <Link to="/admin">{icon('admin')}系統管理{icon('chev')}</Link></div>;

const gates = {
    '401': ['lock', '需要管理員登入', '系統管理僅限管理員使用。請先以管理員的 Google 帳號登入鮮日子，再回到此頁。', '401'],
    'expired': ['lock', '登入已過期', '為了保護全站資料，登入逾時後需要重新驗證。重新登入後，請先重新整理並確認最新的操作狀態再繼續。', '401'],
    '403': ['shield', '沒有系統管理權限', '目前登入的帳號 ', '403'],
    'phase-one': ['lock', '此環境未啟用帳號登入', '系統管理需要以管理員的 Google 帳號登入；目前的部署沒有啟用帳號登入，因此無法使用系統管理。', '未啟用帳號登入'],
    'offline': ['offline', '系統管理需要網路連線', '為了保護全站資料，系統管理不提供離線瀏覽。恢復連線後會自動重新檢查。', '離線'],
    'error': ['alert', '無法確認管理員身分', '連線到伺服器時發生問題，請稍後再試。', '網路錯誤'],
    'account': ['alert', '登入帳號已變更', '伺服器目前的登入帳號與這個分頁不同，可能已在其他分頁登出或切換帳號。為了避免以錯誤的身分操作，請重新載入頁面，以目前的帳號重新確認。', '帳號不一致'],
    'chunk': ['alert', '無法載入系統管理', '系統管理的程式沒有下載成功，可能是網路不穩或鮮日子剛更新版本。請確認連線後重新載入。', '載入失敗'],
} as const;

function useOnline() {
  const [online, set] = useState(navigator.onLine);
  useEffect(() => {
    const sync = () => set(navigator.onLine);
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, []);
  return online;
}

type GateKind = keyof typeof gates | 'boot';
export function Gate({kind, retry, email}: {kind: GateKind; retry?: () => void; email?: string}) {
  const sw = useContext(UpdateContext);
  const online = useOnline();
  useEffect(() => {
    document.getElementById('gate-title')?.focus();
    if (kind !== 'offline') return;
    window.addEventListener('online', retry!);
    return () => window.removeEventListener('online', retry!);
  }, [kind, retry]);
  if (kind === 'boot') return <main className="admin-root admin-gate"><p role="status" className="admin-boot">
    <span className="admin-spinner"/>正在確認管理員身分…</p></main>;
  const [mark, title, description, code] = gates[kind];
  const primary = 'admin-btn admin-btn-primary', secondary = 'admin-btn admin-btn-secondary';
  const login = code === '401', reload = kind === 'account' || kind === 'chunk';
  async function reloadPage() {
    if (kind === 'chunk' && sw.available) {
      try {
        await sw.apply();
        return; // The new service worker reloads the page when it takes over.
      } catch {
        // Fall back to a regular reload.
      }
    }
    location.reload();
  }
  return <main className="admin-root admin-gate"><section className="admin-gate-card">
    <span className="admin-badge-sys">{icon('shield')}鮮日子 · 系統管理</span>
    <div className="admin-gate-mark">{icon(mark)}</div>
    <h1 id="gate-title" tabIndex={-1}>{title}</h1>
    <p>{description}{kind === '403' && <><b>{email}</b> 不在管理員名單中。如需權限，請聯絡負責維運的人員。</>}</p>
    <p className="admin-gate-code">狀態：{code}</p>
    <div className="admin-gate-actions">
      {login ? <><Link className={primary} to="/">{kind === '401' ? '前往登入' : '重新登入'}</Link>
        <button className={secondary} onClick={retry}>重新檢查登入狀態</button></> : <>
        {reload && <button className={primary} disabled={!online} onClick={reloadPage}>重新載入</button>}
        {(kind === 'offline' || kind === 'error') && <button className={primary} onClick={retry}>重試</button>}
        <Link className={kind === '403' || kind === 'phase-one' ? primary : secondary} to="/today">返回鮮日子</Link>
      </>}
    </div>
  </section></main>;
}

export const loadAdminApp = () => import('./admin/AdminApp');
const AdminApp = lazy(() => loadAdminApp().catch(() => { throw new Error('admin-chunk'); }));
export class AdminChunkBoundary extends Component<{children: ReactNode}> {
  state = { failed: false };
  static getDerivedStateFromError(error: Error) {
    if (error.message !== 'admin-chunk') throw error;
    return { failed: true };
  }
  render() { return this.state.failed ? <Gate kind="chunk"/> : this.props.children; }
}

type EntryProps = {session: Session | null; expired: boolean; check: Check; retry: () => void;
  isCurrent: () => boolean; onMismatch: (serverUserId: string) => void; onForbidden: () => void};

export function entryKind(online: boolean, mounted: boolean, {session, expired, check}: Pick<EntryProps, 'session'|'expired'|'check'>) {
  if (session && check === 'mismatch') return 'account';
  if (!online && !mounted) return 'offline';
  // A signed-out session check that failed stays connectivity-aware: offline shows (and rechecks from) the offline gate.
  if (!session) return check === 'failed' ? 'error' : expired ? 'expired' : '401';
  if (session.isAdmin === true) return 'app';
  if (session.isAdmin === false) return '403';
  return check === 'failed' ? 'error' : 'boot';
}

export function AdminEntry(props: EntryProps) {
  const online = useOnline();
  const [mounted, setMounted] = useState(false);
  const kind = entryKind(online, mounted, props);
  useEffect(() => {
    if (kind === 'boot' && props.check === 'idle') props.retry();
  }, [kind, props]);
  if (kind !== 'app') return <Gate kind={kind} retry={props.retry} email={props.session?.email}/>;
  return <AdminChunkBoundary><Suspense fallback={<Gate kind="boot"/>}>
    <AdminApp session={props.session!} isCurrent={props.isCurrent} onMismatch={props.onMismatch} onForbidden={props.onForbidden} mounted={setMounted}/>
  </Suspense></AdminChunkBoundary>;
}
