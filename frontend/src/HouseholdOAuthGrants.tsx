import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CopyField } from './HouseholdMcpTokens';
import { useHouseholdScope } from './householdScope';
import { UNAUTHORIZED_EVENT } from './network';
import { cleanName } from './oauth';
import { Banner } from './ui';

type Grant = {
  grantId: string; clientId: string; clientName: string; scopes: string[];
  createdAt: string; lastUsedAt: string | null; expiresAt: string;
};
type LoadReason = 'initial' | 'restore' | 'reload' | 'removed';
function hasListFocus() {
  const active = document.activeElement!;
  return active.closest('.oauth-grants') && !active.closest('.line-command');
}

type Busy = 'refresh' | 'revoke' | null;
const title = 'oauth-grants-title';
const format = (iso: string) => new Date(iso).toLocaleString('zh-TW', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit',
});
const timestamp = (iso: string) => <time dateTime={iso}>{format(iso)}</time>;

function identify(item: Grant, grants: Grant[]) {
  const others = grants.filter((row) => row !== item && row.clientName === item.clientName);
  if (!others.length) return '';
  const prefix = item.clientId.slice(0, 8);
  const client = `用戶端 ${prefix}…`;
  const similar = others.filter((row) => row.clientId.slice(0, 8) === prefix && format(row.createdAt) === format(item.createdAt));
  if (!similar.length) return client;
  let length = 8;
  while (length < item.grantId.length && similar.some((row) => row.grantId.startsWith(item.grantId.slice(0, length)))) length++;
  return `${client}，授權識別碼 ${item.grantId.slice(0, length)}`;
}

export default function HouseholdOAuthGrants({ userId, householdId, householdName, onMissed, onForbidden }: {
  userId: string | undefined; householdId: string; householdName: string; onMissed?: () => void; onForbidden: () => void;
}) {
  const path = `/api/households/${householdId}/oauth-grants`;
  const [list, setList] = useState<'loading' | 'ready' | 'error' | 'forbidden'>('loading');
  const [grants, setGrants] = useState<Grant[]>([]);
  const [confirm, setConfirm] = useState('');
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState('');
  const [live, setLive] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const lock = useRef<Busy>(null);
  const controller = useRef<AbortController>(null);
  const focus = useRef('');
  const timer = useRef<number>(undefined);
  const scope = useHouseholdScope();

  useLayoutEffect(() => {
    if (!focus.current) return;
    const target = document.getElementById(focus.current);
    focus.current = '';
    (target && !target.matches(':disabled') ? target : document.getElementById(title)!).focus();
  });

  function announce(message: string) {
    clearTimeout(timer.current);
    setLive('');
    timer.current = window.setTimeout(() => setLive(message), 50);
  }

  function setLock(value: Busy) {
    lock.current = value;
    setBusy(value);
  }

  async function request(url: string, reason: LoadReason | 'revoke', finish: (code: number, rows: Grant[]) => void) {
    controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    let code = 0;
    let rows: Grant[] = [];
    try {
      const method = reason === 'revoke' ? 'DELETE' : 'GET';
      const response = await scope.fetch(url, { method, signal, cache: 'no-store' });
      const isList = response.status === 200 && method === 'GET';
      const missingGrant = method === 'DELETE' && response.status === 404;
      if (isList || missingGrant) {
        const data: Grant[] = isList ? await response.json() : [];
        // Another household member sees a different list and gets 404 for this user's grants.
        const session = await scope.fetch('/api/auth/session', { method: 'GET', signal, cache: 'no-store' });
        if (!session.ok) throw new Error('Session check failed');
        const account = await session.json();
        if (signal.aborted || !scope.alive.current) return;
        if (!userId || account.userId !== userId) {
          window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
          return;
        }
        if (isList) rows = data.map((row) => ({ ...row, clientName: cleanName(row.clientName) }))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.grantId.localeCompare(b.grantId));
      }
      code = response.status;
    } catch {
      // Network errors and unreadable lists use the same retry actions.
    }
    if (signal.aborted || !scope.alive.current) return;
    setLock(null);
    if (code === 403) {
      clearTimeout(timer.current);
      setLive('');
      setStatus('');
      setConfirm('');
      setGrants([]);
      setList('forbidden');
      focus.current = title;
    } else finish(code, rows);
  }

  function load(reason: LoadReason) {
    setLock('refresh');
    if (reason === 'reload' || reason === 'restore') {
      // The loading skeleton removes the list controls before the request completes.
      if (reason === 'restore' && hasListFocus()) focus.current = title;
      setConfirm('');
      setStatus('');
      setList('loading');
    }
    void request(path, reason, (code, rows) => {
      const active = document.activeElement!;
      if (code !== 200) {
        setList('error');
        const moveFocus = reason === 'removed'
          ? !document.activeElement!.closest('.oauth-grants .line-command')
          : reason === 'reload' || hasListFocus();
        if (moveFocus) focus.current = title;
        return;
      }
      const id = active.closest<HTMLElement>('.oauth-grant')?.dataset.grantId;
      if (reason === 'reload' || (id && !rows.some((row) => row.grantId === id))) focus.current = title;
      setGrants(rows);
      setList('ready');
    });
  }

  useLayoutEffect(() => {
    load('initial');
    function restore(event: PageTransitionEvent) {
      if (event.persisted) load('restore');
    }
    window.addEventListener('pageshow', restore);
    return () => {
      // A revocation already sent is not cut short by leaving the card (§互斥): it keeps the page's lock until answered.
      if (lock.current !== 'revoke') controller.current!.abort();
      clearTimeout(timer.current);
      window.removeEventListener('pageshow', restore);
    };
  }, []);

  function cancel() {
    if (!confirm || lock.current) return;
    focus.current = 'oauth-revoke-' + confirm;
    setConfirm('');
  }

  function revoke(item: Grant, index: number) {
    if (lock.current) return;
    const release = scope.begin();
    if (!release) return;
    setLock('revoke');
    setFailed(false);
    void request(path + '/' + encodeURIComponent(item.grantId), 'revoke', (code) => {
      if (code !== 204 && code !== 404) {
        setFailed(true);
        focus.current = 'oauth-confirm-revoke';
        return;
      }
      const remaining = grants.filter((row) => row.grantId !== item.grantId);
      const message = code === 404 ? `「${item.clientName}」的授權已失效或已被撤銷，清單已更新。`
        : `已撤銷「${item.clientName}」的這筆授權。這個 App 無法再透過這筆授權存取「${householdName}」。`;
      const next = remaining[index] ?? remaining[index - 1];
      // Commit the new focus before a fast 404 refresh can remove that row too.
      flushSync(() => {
        focus.current = next ? 'oauth-revoke-' + next.grantId : title;
        setConfirm('');
        setGrants(remaining);
        setStatus(message);
        announce(message);
      });
      if (code === 404) load('removed');
    }).finally(() => {
      if (!scope.alive.current) onMissed?.();
      release();
    });
  }

  function row(item: Grant, index: number) {
    const { grantId: id, clientName: name, createdAt, lastUsedAt, expiresAt } = item;
    const identity = identify(item, grants);
    const description = '授權於 ' + format(createdAt) + (identity ? '，' + identity : '');
    const expired = Date.parse(expiresAt) <= Date.now();
    const open = confirm === id;
    const revoking = busy === 'revoke';
    return <li key={id} data-grant-id={id} className="item oauth-grant">
      <div className="oauth-grant-body">
        <div className="oauth-grant-name"><strong>{name}</strong>{expired && <span className="tag oauth-grant-expired">已失效</span>}</div>
        {identity && <code className="oauth-client">{identity}</code>}
        <p className="oauth-grant-meta"><span>授權 {timestamp(createdAt)}</span>
          <span>{lastUsedAt ? <>最後使用 {timestamp(lastUsedAt)}</> : '尚未使用'}</span></p>
        <p className="oauth-grant-meta"><span>{expired ? '授權已失效，App 需要重新授權'
          : expiresAt ? <>若 App 未再換發憑證，將於 {timestamp(expiresAt)} 自動失效</>
          : '授權有效，若 App 連續 30 天未換發憑證，授權將自動失效。'}</span></p>
      </div>
      <button className="secondary" id={'oauth-revoke-' + id} aria-label={`撤銷「${name}」的授權，${description}`}
        aria-expanded={open} aria-controls={open ? 'oauth-confirm-' + id : undefined} aria-disabled={!!busy}
        onClick={() => {
          if (lock.current) return;
          setStatus('');
          setFailed(false);
          setConfirm(id);
          focus.current = 'oauth-cancel';
        }}>撤銷</button>
      {open && <div className="confirm-block" id={'oauth-confirm-' + id}>
        <p id={'oauth-prompt-' + id}>撤銷「{name}」（{description}）後，這個 App 無法再用這次授權存取「{householdName}」，而且無法復原。其他授權與 MCP Token 不受影響。</p>
        <div className="confirm-actions">
          <button id="oauth-confirm-revoke" className={revoking ? 'primary is-busy' : 'primary'} aria-disabled={!!busy || scope.locked}
            onClick={() => revoke(item, index)}>{revoking ? <><i className="spinner" aria-hidden="true" />撤銷中…</> : '確認撤銷'}</button>
          <button id="oauth-cancel" className="secondary" aria-describedby={'oauth-prompt-' + id} aria-disabled={!!busy} onClick={cancel}>取消</button>
        </div>
        {failed && <p className="field-error" role="alert">無法撤銷授權，請再試一次。</p>}
      </div>}
    </li>;
  }

  return <>
    <div className="stack oauth-grants" onKeyDown={(event) => {
      if (event.key === 'Escape') cancel();
    }}>
      <p>在 Claude、ChatGPT 等支援 MCP 授權的 App 中一鍵連線到「{householdName}」後，會列在這裡。每個授權只能存取這個家庭，可隨時撤銷。</p>
      <p className="oauth-grants-note">這裡只列出你本人的授權，家人看不到，也無法替你撤銷。</p>
      {list !== 'forbidden' && <>
        <CopyField label="MCP 連線網址" value={new URL('/mcp', location.origin).href} announce={announce} />
        <p className="oauth-endpoint-hint">在 App 新增 MCP 伺服器（或自訂連接器）時貼上這個網址，App 會開啟鮮日子授權頁。不支援授權的工具，請改用下方的 MCP Token。</p>
      </>}
      <div className="oauth-grant-list">
        <div className="oauth-grant-head"><h3 id={title} tabIndex={-1}>已授權的應用程式</h3>
          {list === 'ready' && grants.length > 0 && <span className="oauth-grant-count">{grants.length} 個</span>}</div>
        {status && <p className="oauth-grant-status">{status}</p>}
        {list === 'loading' ? <div className="mcp-skeleton oauth-grant-skeleton" aria-hidden="true">
          {[0, 1].map((key) => <div className="row" key={key}>
            <div className="body"><div className="sk sk-title" /><div className="sk sk-meta" /></div><div className="sk sk-button" />
          </div>)}
        </div> : list === 'error' ? <Banner className="banner" title="無法載入已授權的應用程式" text="請確認網路連線後再試一次。">
          <button className="btn danger" onClick={() => load('reload')}>重試</button>
        </Banner> : list === 'forbidden' ? <Banner className="banner" title="無法管理這個家庭的授權" text={`你可能已不是「${householdName}」的成員。請重新載入家庭清單。`}>
          <button className="btn danger" aria-disabled={scope.locked || undefined} onClick={onForbidden}>重新載入家庭清單</button>
        </Banner> : !grants.length ? <p className="muted">還沒有授權任何 AI 應用程式。在支援 MCP 授權的 App 加入上方網址，並在授權頁選擇「{householdName}」後，就會出現在這裡。</p>
          : <ul aria-labelledby={title} aria-busy={busy === 'refresh'}>{grants.map(row)}</ul>}
      </div>
    </div>
    <p className="sr-only" role="status" id="oauth-grants-load-status">{list === 'loading' && '正在載入已授權的應用程式…'}</p>
    <p className="sr-only" aria-live="polite" id="oauth-grants-live">{live}</p>
  </>;
}
