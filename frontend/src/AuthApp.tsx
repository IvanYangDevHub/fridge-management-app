import { useCallback, useEffect, useRef, useState } from 'react';
import { createBrowserRouter, RouterProvider, useNavigate } from 'react-router';
import { OAUTH_AUTHORIZE_PATH } from './oauth';
import { OAuthAuthorize, OAuthNotice } from './OAuthAuthorize';
import LegacyApp from './App';
import HouseholdApp from './HouseholdApp';
import { isNetworkError, UNAUTHORIZED_EVENT } from './network';
import { clearOfflineData, readOfflineHint, type OfflineHint } from './offlineData';
import { UpdateContext, useServiceWorkerUpdate } from './UpdatePrompt';

export type Session = { userId: string; email: string; canClaimLegacy: boolean };
type Product = { mode: 'phase-one' } | { mode: 'phase-two'; googleClientId: string };
type Signed = { mode: 'phase-one' } | { mode: 'phase-two'; googleClientId: string; session: Session | null };
/** `offline`: the start requests could not reach the server, but the offline hint knows who was signed in (§3.3). */
type Startup = { mode: 'disconnected' } | { mode: 'loading' } | { mode: 'error' } | Signed | { mode: 'offline'; hint: OfflineHint; session: Session };

/** With an offline hint, start requests still unanswered after this long open the app offline. */
const startupTimeout = 10_000;
type GoogleButtonApi = {
  initialize(options: { client_id: string; callback: (response: { credential: string }) => void }): void;
  renderButton(element: HTMLElement, options: { theme: string; size: string; locale: string }): void;
};

declare global {
  interface Window {
    google?: { accounts: { id: GoogleButtonApi } };
  }
}

function checked(response: Response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

export default function AuthApp() {
  const [router] = useState(() => createBrowserRouter([{ path: '*', Component: Startup }]));
  const update = useServiceWorkerUpdate();
  return <UpdateContext.Provider value={update}><RouterProvider router={router} /></UpdateContext.Provider>;
}

/**
 * The product mode and the session. Phase one never touches the offline hint; in phase two a 401 or another account
 * clears it, together with every cached list.
 */
async function readStartup(signal?: AbortSignal): Promise<Signed> {
  const options: RequestInit = { signal, cache: 'no-store' };
  const product: Product = await checked(await fetch('/api/auth/config', options)).json();
  if (product.mode === 'phase-one') return product;
  const current = await fetch('/api/auth/session', options);
  if (current.status === 401) {
    if (location.pathname !== OAUTH_AUTHORIZE_PATH) clearOfflineData();
    return { ...product, session: null };
  }
  const session = await checked(current).json() as Session;
  if (location.pathname !== OAUTH_AUTHORIZE_PATH && readOfflineHint()?.userId !== session.userId) clearOfflineData();
  return { ...product, session };
}

const offlineStartup = (hint: OfflineHint): Startup => ({ mode: 'offline', hint, session: { userId: hint.userId, email: '', canClaimLegacy: false } });

function Startup() {
  const [startup, setStartup] = useState<Startup>({ mode: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const hint = readOfflineHint();
    const openOffline = () => setStartup((current) => current.mode === 'loading' ? offlineStartup(hint!) : current);
    // A known account is not kept on "正在連線…" by a very poor signal; a late answer still takes over.
    const timer = hint ? setTimeout(openOffline, startupTimeout) : undefined;
    void readStartup(controller.signal).then(setStartup, (error: unknown) => {
      if (controller.signal.aborted) return;
      if (hint && isNetworkError(error)) openOffline();
      else if (location.pathname === OAUTH_AUTHORIZE_PATH && isNetworkError(error)) setStartup({ mode: 'disconnected' });
      else setStartup((current) => current.mode === 'offline' ? current : { mode: 'error' });
    }).finally(() => clearTimeout(timer));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt]);

  /** The connection returned to an app opened offline: true when the same account is still signed in. */
  const recheck = useCallback(async (userId: string) => {
    try {
      const signed = await readStartup();
      setStartup(signed);
      return signed.mode === 'phase-two' && signed.session?.userId === userId;
    } catch {
      return false;
    }
  }, []);

  if (location.pathname === OAUTH_AUTHORIZE_PATH) {
    if (window.top !== window.self) return <OAuthNotice kind="framed" />;
    if (startup.mode === 'phase-one') return <OAuthNotice kind="legacy" />;
    if (startup.mode === 'disconnected') return <OAuthNotice kind="offline" retry={() => recheck('')} />;
    if (startup.mode === 'offline') return <OAuthNotice kind="offline" retry={() => recheck(startup.session.userId)} />;
  }
  if (startup.mode === 'phase-one') return <LegacyApp />;
  if (startup.mode === 'phase-two') return <GoogleSignIn clientId={startup.googleClientId} initialSession={startup.session} />;
  if (startup.mode === 'offline') return <GoogleSignIn clientId="" initialSession={startup.session} offline recheck={recheck} />;

  return <main className="app-shell"><section className="card">
    <h1 className="brand">鮮日子</h1>
    {startup.mode === 'loading' ? <p role="status">正在連線…</p> :
      <><p role="alert">無法連線到鮮日子。</p><button className="btn secondary" onClick={() => {
        setStartup({ mode: 'loading' });
        setAttempt(attempt + 1);
      }}>重試</button></>}
  </section></main>;
}

function GoogleSignIn({ clientId, initialSession, offline = false, recheck }: {
  clientId: string; initialSession: Session | null; offline?: boolean; recheck?: (userId: string) => Promise<boolean>;
}) {
  const [session, setSession] = useState(initialSession);
  // An app opened offline becomes the signed-in app in place once the session is confirmed (§3.3).
  const [givenSession, setGivenSession] = useState(initialSession);
  if (initialSession !== givenSession) {
    setGivenSession(initialSession);
    setSession(initialSession);
  }
  const [hint] = useState(readOfflineHint);
  const [invitationToken, setInvitationToken] = useState(() => new URLSearchParams(location.hash.slice(1)).get('invite'));
  const [preferredHouseholdId, setPreferredHouseholdId] = useState('');
  const [householdVersion, setHouseholdVersion] = useState(0);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmAccountDeletion, setConfirmAccountDeletion] = useState(false);
  const navigate = useNavigate();

  const signIn = useCallback(async (credential: string) => {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential }),
      });
      setSession(await checked(response).json() as Session);
    } catch {
      setMessage('Google 登入失敗，請再試一次。');
    } finally {
      setBusy(false);
    }
  }, []);

  function clearSession(reason: 'expired' | 'logout' | 'deleted') {
    if (reason !== 'expired' || location.pathname !== OAUTH_AUTHORIZE_PATH) clearOfflineData();
    setSession(null);
    setPreferredHouseholdId('');
    setConfirmAccountDeletion(false);
  }

  // Any app request answered 401 means the session is over (§3.3).
  useEffect(() => {
    function expired() {
      clearSession('expired');
      setMessage('登入已過期，請重新登入。');
    }
    window.addEventListener(UNAUTHORIZED_EVENT, expired);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, expired);
  }, []);

  async function deleteAccount() {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/auth/account?confirm=true', { method: 'DELETE' });
      if (response.status === 409) {
        setConfirmAccountDeletion(false);
        setMessage('請先轉移擁有權或刪除你擁有的所有家庭。');
        return;
      }
      if (response.status !== 401) checked(response);
      clearSession('deleted');
      setMessage(response.status === 401 ? '登入已過期，請重新登入。' : '已刪除鮮日子帳號。');
    } catch {
      setMessage('無法刪除個人帳號，請再試一次。');
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (response.status !== 401) checked(response);
      clearSession('logout');
      return true;
    } catch {
      setMessage('登出失敗，請再試一次。');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function acceptInvitation(token: string) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/households/invitations/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const household: { id: string; name: string } = await checked(response).json();
      navigate({ search: location.search }, { replace: true });
      setInvitationToken(null);
      setPreferredHouseholdId(household.id);
      setHouseholdVersion((version) => version + 1);
      setMessage(`已加入${household.name}。`);
    } catch {
      setMessage('無法接受家庭邀請，請確認連結與登入的 Google 帳號。');
    } finally {
      setBusy(false);
    }
  }

  async function claim(current: Session) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/households/legacy/claim', { method: 'POST' });
      if (response.status === 401) {
        clearSession('expired');
        setMessage('登入已過期，請重新登入。');
        return;
      }
      if (response.status === 403 || response.status === 409) {
        setSession({ ...current, canClaimLegacy: false });
        setMessage(response.status === 403 ? '這個 Google 帳號無法認領舊家庭。' : '舊家庭已被認領。');
        return;
      }
      checked(response);
      setSession({ ...current, canClaimLegacy: false });
      setMessage('已認領舊家庭。');
      setHouseholdVersion((version) => version + 1);
    } catch {
      setMessage('無法認領舊家庭，請再試一次。');
    } finally {
      setBusy(false);
    }
  }

  if (location.pathname === OAUTH_AUTHORIZE_PATH) return <OAuthAuthorize session={session} updateSession={setSession}
    message={message} signOut={signOut} signIn={<div inert={busy}><GoogleButton clientId={clientId} onCredential={signIn} /></div>} />;

  const status = <p className="notice" role="status">{message}</p>;
  if (session === null) {
    return <main className="app-shell">
      <header className="login-head"><h1 className="brand">鮮日子</h1><p className="muted">把冰箱裡的每一份新鮮，好好記下來。</p></header>
      <section className="card">
        <h2>登入</h2>
        {invitationToken && <p>收到家庭邀請，請使用受邀的 Google 帳號登入。</p>}
        <div inert={busy}><GoogleButton clientId={clientId} onCredential={signIn} /></div>
        {status}
      </section>
    </main>;
  }

  const offlineHousehold = hint?.userId === session.userId ? { id: hint.householdId, name: hint.householdName } : undefined;
  return <HouseholdApp key={`${session.userId}:${householdVersion}`} preferredHouseholdId={preferredHouseholdId} email={session.email}
    userId={session.userId} offlineHousehold={offlineHousehold} startOffline={offline}
    revalidate={offline ? () => recheck!(session.userId) : undefined}
    notice={<>
      {invitationToken && <section className="card invite-card" aria-label="家庭邀請">
        <p><strong>收到家庭邀請</strong></p>
        <button className="btn primary" disabled={busy} onClick={() => void acceptInvitation(invitationToken)}>接受家庭邀請</button>
      </section>}
      {status}
    </>}
    account={<>
      <p><strong>{session.email}</strong><br /><span className="muted">Google 帳號</span></p>
      <div className="actions">
        <button className="btn secondary" disabled={busy} onClick={() => void signOut()}>登出</button>
        <button className="btn ghost" disabled={busy} onClick={() => {
          setMessage('');
          setConfirmAccountDeletion(true);
        }}>刪除個人帳號</button>
      </div>
      {confirmAccountDeletion && <div>
        <p>刪除後會登出所有裝置、退出家庭並解除 LINE 綁定。家庭的共用清單會保留，你的署名將移除。</p>
        <div className="actions">
          <button className="btn danger" disabled={busy} onClick={() => void deleteAccount()}>確認刪除個人帳號</button>
          <button className="btn secondary" disabled={busy} onClick={() => {
            setMessage('');
            setConfirmAccountDeletion(false);
          }}>取消</button>
        </div>
      </div>}
    </>}
    legacy={session.canClaimLegacy && <>
      <p className="muted">以前用配對碼建立的家庭，可以認領到這個 Google 帳號。</p>
      <button className="btn secondary" disabled={busy} onClick={() => void claim(session)}>認領舊家庭</button>
    </>} />;
}

function GoogleButton({ clientId, onCredential }: { clientId: string; onCredential: (credential: string) => Promise<void> }) {
  const container = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    function renderButton() {
      const identity = window.google?.accounts.id;
      if (!identity) {
        setFailed(true);
        return;
      }
      const element = container.current!;
      element.replaceChildren();
      identity.initialize({ client_id: clientId, callback: ({ credential }) => { void onCredential(credential); } });
      identity.renderButton(element, { theme: 'outline', size: 'large', locale: 'zh_TW' });
    }
    if (window.google) {
      renderButton();
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = renderButton;
    script.onerror = () => setFailed(true);
    document.head.append(script);
    return () => {
      script.onload = null;
      script.onerror = null;
      script.remove();
    };
  }, [clientId, onCredential, attempt]);

  return <><div ref={container} />{failed && <>
    <p role="alert">無法載入 Google 登入，請再試一次。</p>
    <button className="secondary" onClick={() => { setFailed(false); setAttempt(attempt + 1); }}>重試</button>
  </>}</>;
}
