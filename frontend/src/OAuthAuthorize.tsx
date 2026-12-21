import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Session } from './AuthApp';
import { appFetch, isNetworkError } from './network';
import { cleanName, invalidContext, parameters, validReturn, type Context, type Household } from './oauth';
import { clearOtherAccountData } from './offlineData';
import { Consent } from './OAuthConsent';
import { icons } from './ui';

const OAUTH_REQUEST_TIMEOUT = 15_000;
const OAUTH_SLOW_RETURN = 3_000;
const slowReturn = '如果沒有自動返回，請切換回原本的 App；這個分頁可以關閉。';
const changedAccount = '登入帳號已變更，請重新確認帳號與家庭。';
const unknownResult = '沒有收到伺服器回應，無法確認是否已送出。請確認網路連線後，再按一次你的選擇。';
const title = 'oauth-title';
const notices = {
  framed: ['無法在其他網站中開啟授權頁', '為了安全，鮮日子的授權頁只能在瀏覽器中直接開啟。請回到原本的 App 重新連線。'],
  legacy: ['目前無法授權 AI 應用程式', '這個鮮日子尚未啟用 Google 帳號登入，還不能使用 AI 應用程式授權。'],
  offline: ['授權需要網路連線', '連上網路後按「重試」。授權要求仍保留在這個分頁，不需要回到 App 重新開始。'],
  error: ['無法載入授權資訊', '請確認網路連線後再試一次。授權要求仍保留在這個分頁，不需要回到 App 重新開始。'],
  handled: ['這個授權要求已處理', '你已經在這個分頁做過選擇。如需重新連線，請回到 App 再次開始。'],
  invalid: ['無法處理這個授權要求', '連結不完整、已失效，或應用程式沒有正確註冊。為了保護你的資料，這個要求不會被送出，也不會跳轉到其他網站。'],
  redirect: ['無法處理這個授權要求', '無法確認應用程式的返回網址。為了保護你的資料，已停止跳轉。請回到原本的 App 重新開始連線。'],
};
type Notice = keyof typeof notices;
type Page = { kind: Notice; code?: string } | { kind: 'loading' | 'login' }
  | { kind: 'ready'; context: Context; email: string }
  | { kind: 'done'; approved: boolean; name: string; target: string };
export type Action = 'refresh' | 'allow' | 'deny' | 'switch';

function Frame({ children, loading = false, live }: { children: ReactNode; loading?: boolean; live?: string }) {
  useLayoutEffect(() => { document.title = '授權 AI 應用程式 · 鮮日子'; }, []);
  return <main className="oauth-page" id="main">
    <header className="oauth-head"><p className="brand">鮮日子</p></header>
    <section className="card oauth-card" aria-labelledby={title} aria-busy={loading}>{children}</section>
    <p className="sr-only" role="status" id="oauth-load-status">{loading && '正在確認授權要求…'}</p>
    <p className="sr-only" aria-live="polite" id="oauth-live">{live}</p>
  </main>;
}

function NoticeContent({ kind, code, retry }: { kind: Notice; code?: string; retry?: () => void }) {
  const [heading, text] = notices[kind];
  return <>
    <span className={kind === 'offline' ? 'oauth-state-icon is-warn' : 'oauth-state-icon is-danger'}>
      {kind === 'offline' ? icons.wifiOff : icons.alert}</span>
    <div className="oauth-state-text" role="alert">
      <h1 id={title} tabIndex={-1}>{heading}</h1><p>{text}</p>
      {kind === 'invalid' && <p>請回到原本的 App 重新連線。如果一直出現這個畫面，請不要再嘗試，並確認 App 是否可信任。</p>}
      {code && <p className="oauth-code">錯誤代碼：{code}</p>}
    </div>
    {kind !== 'framed' && <div className="oauth-actions">{retry
      ? <button className="primary" onClick={retry}>重試</button> : <a className="btn primary" href="/today">前往鮮日子</a>}</div>}
  </>;
}

export function OAuthNotice({ kind, retry }: { kind: Notice; retry?: () => Promise<boolean> }) {
  const [feedback, setFeedback] = useState('');
  useLayoutEffect(() => document.getElementById(title)!.focus(), [kind]);
  return <Frame><NoticeContent kind={kind} retry={retry && (async () => {
    setFeedback('');
    if (!await retry()) setFeedback('仍然沒有網路，請連線後再試。');
  })} /><p role="status" className="oauth-feedback">{feedback}</p></Frame>;
}

// One operation spans multiple requests. Its signal invalidates late responses,
// while each individual request has a separate deadline (including body reads).
async function request(signal: AbortSignal, path: string, decision?: object, preflight = false,
  onStatus?: (status: number) => void) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OAUTH_REQUEST_TIMEOUT);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort);
  try {
    const response = await (preflight ? fetch : appFetch)(path, {
      signal: controller.signal, cache: 'no-store', redirect: 'error',
      ...decision && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(decision) },
    });
    onStatus?.(response.status);
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      // A decision response is definitive even when its redirect cannot be read.
      if (!decision && !(error instanceof SyntaxError)) throw error;
    }
    signal.throwIfAborted();
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function currentSession(signal: AbortSignal): Promise<Session> {
  const { status, data } = await request(signal, '/api/auth/session');
  if (status === 401) throw 'login';
  if (status !== 200 || !data?.userId || !data.email) throw 'error';
  return data;
}

function invalid(code: unknown): Page {
  return { kind: 'invalid', code: typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : '' };
}

export function OAuthAuthorize({ session, updateSession, signIn, signOut, message }: {
  session: Session | null; updateSession: (value: Session | null) => void; signIn: ReactNode;
  signOut: () => Promise<boolean>; message: string;
}) {
  const [originalSearch] = useState(location.search);
  const [page, setPage] = useState<Page>({ kind: 'loading' });
  const [busy, setBusy] = useState<Action | null>(null);
  const operation = useRef<AbortController>(null);
  const handled = useRef(false);
  const postingUser = useRef<string | null>(null);
  const focus = useRef('');
  const [selected, setSelected] = useState('');
  const [missing, setMissing] = useState(false);
  const [notice, setNotice] = useState<string | { lost: Household; message: string }>('');
  const error = typeof notice === 'string' ? notice : notice.message;
  const [uncertainUser, setUncertainUser] = useState<string | null>(null);
  const lostName = typeof notice === 'string' ? '' : notice.lost.name;
  const [live, setLive] = useState('');
  const context = page.kind === 'ready' ? page.context : null;
  const homes = context?.households ?? [];
  const choice = homes.length === 1 ? homes[0] : homes.find((home) => home.id === selected);

  function reset(next: Page, selection = '') {
    setSelected(selection);
    setMissing(false);
    setNotice('');
    setLive('');
    setPage(next);
  }

  function membershipError(previous: Household, rows: Household[]) {
    if (rows.some((row) => row.id === previous.id)) return '無法確認這個家庭的授權資格，請重新確認後再試一次。';
    const duplicate = [...homes, ...rows].some((row) => row.name === previous.name && row.id !== previous.id);
    const id = duplicate || previous.name === lostName ? `（家庭 ID ${previous.id}）` : '';
    const message = `你已不是「${previous.name}」${id}的成員，家庭清單已更新。` + (rows.length ? '請確認要授權的家庭後再按一次。' : '');
    return { lost: previous, message };
  }

  async function run(action: Action, source?: 'initial' | 'retry') {
    if (operation.current || handled.current) return;
    if (action === 'allow' && !choice) {
      setMissing(true);
      document.querySelector<HTMLInputElement>('#oauth-households input')!.focus();
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    const search = location.search;
    if (search !== originalSearch) {
      operation.current = null;
      return reset(invalid('invalid_request'));
    }
    const query = new URLSearchParams(search);
    const path = '/api/oauth/authorize/context' + search;
    setBusy(action);
    setLive('');
    let changed = false;
    let deniedMembership = false;
    let failure = '';

    async function recheckSession() {
      const current = await currentSession(signal);
      signal.throwIfAborted();
      clearOtherAccountData(current.userId);
      setUncertainUser((userId) => userId === current.userId ? userId : null);
      return current;
    }

    function discard() {
      changed = true;
      reset({ kind: 'loading' });
    }

    try {
      if (action === 'switch') {
        reset({ kind: 'loading' }, selected);
        const signedOut = await signOut();
        signal.throwIfAborted();
        if (signedOut) return reset({ kind: 'login' });
      }
      if (!session) {
        const { status, data } = await request(signal, path, undefined, true);
        signal.throwIfAborted();
        if (status === 400) return reset(invalid(data?.error));
        if (status === 401) return reset({ kind: 'login' });
        if (status !== 200) throw 'error';
      }
      let before = source === 'initial' && session ? session : await recheckSession();
      signal.throwIfAborted();
      const expected = context?.userId ?? session?.userId;
      if (expected && before.userId !== expected) discard();

      if (!changed && (action === 'allow' || action === 'deny')) {
        setNotice('');
        setUncertainUser(null);
        const approved = action === 'allow';
        const decision = { approved, expectedUserId: context!.userId, householdId: choice?.id ?? null, ...parameters(query) };
        postingUser.current = decision.expectedUserId;
        const result = await request(signal, '/api/oauth/authorize/decision', decision, false, status => {
          if (status === 200) {
            // A cancelled decision can still return 200 during a newer recheck.
            // Only the active decision may continue to process its redirect.
            handled.current = true;
            if (signal.aborted) showHandled();
            postingUser.current = null;
          }
        }).catch(() => null);
        signal.throwIfAborted();
        postingUser.current = null;
        if (result?.status === 200) {
          const target = result.data?.redirectTo;
          if (!validReturn(context!, target, approved)) return reset({ kind: 'redirect', code: 'invalid_redirect' });
          return reset({ kind: 'done', approved, target, name: context!.clientName });
        }
        if (result?.status === 400) return reset(invalid(result.data?.error));
        if (result?.status === 401) throw 'login';
        if (result?.status === 409) discard();
        else if (result?.status === 403 && approved) deniedMembership = true;
        else if (!result) setUncertainUser(context!.userId);
        else failure = homes.length ? '無法完成授權，請再試一次。' : '無法送出拒絕，請再試一次。';
        if (result?.status === 403) setBusy('refresh');
        before = await recheckSession();
        signal.throwIfAborted();
        if (before.userId !== context!.userId) discard();
        if (!changed && (failure || !result) && result?.status !== 403) {
          setNotice(failure);
          focus.current = homes.length ? 'oauth-' + action : 'oauth-deny-empty';
          return;
        }
      }

      // Publish the email and households together only after a stable read.
      // One account transition is recoverable. A second requires explicit retry.
      for (;;) {
        const { status, data } = await request(signal, path);
        signal.throwIfAborted();
        if (status === 400) return reset(invalid(data?.error));
        if (status === 401) throw 'login';
        if (status !== 200 || !Array.isArray(data?.households) || typeof data.clientName !== 'string') throw 'error';
        const code = invalidContext(data, query);
        if (code) return reset(invalid(code));
        const after = await recheckSession();
        signal.throwIfAborted();
        if (after.userId !== before.userId || data.userId !== before.userId) {
          if (changed) throw 'error';
          discard();
          before = after;
          continue;
        }
        const next: Context = { ...data, clientName: cleanName(data.clientName) };
        updateSession(after);
        setPage({ kind: 'ready', context: next, email: after.email });
        const rows = next.households;
        if (changed) {
          setNotice(changedAccount);
          focus.current = title;
        } else if (choice && (deniedMembership || !rows.some((row) => row.id === choice.id))) {
          setSelected('');
          setNotice(membershipError(choice, rows));
          focus.current = rows.length ? 'oauth-decision-error' : title;
        } else {
          if (rows.length === 1) setSelected('');
          if (failure) {
            setNotice(failure);
            focus.current = rows.length ? 'oauth-deny' : 'oauth-deny-empty';
          } else if (typeof notice !== 'string' && rows.some((row) => row.id === notice.lost.id)) {
            setNotice('');
          }
          if (!failure && context && !homes.length && !rows.length) setLive('目前仍沒有家庭。');
          if (!!homes.length !== !!rows.length) focus.current = title;
        }
        return;
      }
    } catch (reason) {
      if (signal.aborted) return;
      if (reason === 'login') {
        updateSession(null);
        reset({ kind: 'login' });
      } else if (isNetworkError(reason) && !deniedMembership) {
        reset({ kind: 'offline' });
        if (source === 'retry') setLive('仍然沒有網路，請連線後再試。');
      } else reset({ kind: 'error' });
    } finally {
      if (!signal.aborted) {
        operation.current = null;
        setBusy(null);
      }
    }
  }

  useLayoutEffect(() => {
    if (page.kind !== 'loading') document.getElementById(title)!.focus();
  }, [page.kind]);
  useLayoutEffect(() => {
    if (focus.current) {
      document.getElementById(focus.current)!.focus();
      focus.current = '';
    }
  });

  function abort() {
    postingUser.current = null;
    operation.current?.abort();
    operation.current = null;
  }

  function showHandled() {
    abort();
    setBusy(null);
    reset({ kind: 'handled' });
  }

  useEffect(() => {
    void run('refresh', 'initial');
    function hide() {
      if (postingUser.current) setUncertainUser(postingUser.current);
      abort();
    }
    window.addEventListener('pagehide', hide);
    return () => {
      abort();
      window.removeEventListener('pagehide', hide);
    };
  }, []);

  useEffect(() => {
    if (page.kind === 'login' && session) {
      reset({ kind: 'loading' });
      void run('refresh');
    }
  }, [session]);

  useLayoutEffect(() => {
    function visibility() {
      if (context && !handled.current && document.visibilityState === 'visible') void run('refresh');
    }
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      if (handled.current) showHandled();
      else void run('refresh');
    }
    function online() {
      if (page.kind === 'offline') setLive('');
    }
    function offline() {
      if (context && !postingUser.current && !handled.current) {
        abort();
        setBusy(null);
        reset({ kind: 'offline' });
      }
    }
    window.addEventListener('pageshow', restore);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pageshow', restore);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', visibility);
    };
  });

  useEffect(() => {
    if (page.kind !== 'done') return;
    const frame = requestAnimationFrame(() => {
      try { window.location.replace(page.target); } catch { /* The visible fallback still applies. */ }
    });
    function show() {
      if (document.visibilityState !== 'visible') return;
      setLive(slowReturn);
      document.removeEventListener('visibilitychange', show);
    }
    const timer = setTimeout(() => {
      document.addEventListener('visibilitychange', show);
      show();
    }, OAUTH_SLOW_RETURN);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', show);
    };
  }, [page]);

  function content() {
    switch (page.kind) {
      case 'loading': return <div className="oauth-skeleton" aria-hidden="true">
        {['line short', 'app', 'line', 'line', 'house', 'house'].map((shape, i) => <div key={i} className={'sk sk-' + shape} />)}
      </div>;
      case 'login': return <>
        <div className="oauth-state-text"><h1 id={title} tabIndex={-1}>登入以授權 AI 應用程式</h1>
          <p>有一個 AI 應用程式要求連線到你的鮮日子。登入後會顯示它的名稱與權限，由你決定是否允許。</p></div>
        <div className="oauth-login">{signIn}</div><p className="notice" role="status">{message}</p>
      </>;
      case 'ready': return <Consent context={page.context} email={page.email} selected={selected} lostName={lostName}
        missing={missing} busy={busy} run={run} select={(id) => { setMissing(false); setSelected(id); }}
        error={uncertainUser === page.context.userId ? [unknownResult, error].join(' ').trim() : error || message}
        warning={uncertainUser === page.context.userId} />;
      case 'done': return <>
        <span className="oauth-state-icon">{icons.check}</span>
        <div className="oauth-state-text"><h1 id={title} tabIndex={-1}>{page.approved ? '已允許授權' : '已拒絕授權'}</h1>
          <p>{page.approved ? `已允許「${page.name}」存取所選家庭。` : `「${page.name}」不會透過這次要求取得存取權限。`}
            {live || '正在回到應用程式…'}</p></div>
      </>;
      default: return <NoticeContent kind={page.kind} code={page.code}
        retry={page.kind === 'error' || page.kind === 'offline' ? () => {
          reset({ kind: 'loading' });
          void run('refresh', 'retry');
        } : undefined} />;
    }
  }
  return <Frame loading={page.kind === 'loading'} live={live}>
    {content()}
    {page.kind === 'offline' && <p className="oauth-feedback" aria-hidden="true">{live}</p>}
  </Frame>;
}
