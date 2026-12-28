import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createBrowserRouter, RouterProvider, useLocation, useNavigate } from 'react-router';
import { OAUTH_AUTHORIZE_PATH } from './oauth';
import { OAuthAuthorize, OAuthNotice } from './OAuthAuthorize';
import { AdminEntry, AdminEntryLink, Gate, adminFlag, isAdminPath, type Check } from './adminEntry';
import LegacyApp from './App';
import HouseholdApp, { type AccountProfile, type HouseholdGuard, type Unresolved } from './HouseholdApp';
import { readBack, saveJson } from './HouseholdEditors';
import type { Release } from './householdScope';
import { currentFetch, isNetworkError, signedOut, UNAUTHORIZED_EVENT } from './network';
import { isAvatarId, isDisplayName, isHouseholdName } from './profile';
import { clearOfflineData, clearOtherAccountData, readOfflineHint, type OfflineHint } from './offlineData';
import { UpdateContext, useServiceWorkerUpdate } from './UpdatePrompt';
import { icons } from './ui';

/** #64: the name and portrait are global to the account; an older answer may lack them, so they are optional here. */
export type Session = { userId: string; email: string; canClaimLegacy: boolean; displayName?: string; avatarId?: string; isAdmin?: boolean };
type ProfileStatus = AccountProfile['status'];
/** A display name React can render as it is: a string, or none (an older answer may lack the name). */
const isDisplayField = (value: unknown) => value == null || typeof value === 'string';
/**
 * A session answer the app may hold: a real account ID, an email string (`users.email` is never null, and the household
 * account card falls back to it for the name) and a name /admin can render as it is. Anything else is a failed read: it
 * neither clears another account's data, switches the account nor opens the app.
 */
export const isSession = (value: unknown): value is Session => {
  const session = value as Partial<Session> | null;
  return typeof session?.userId === 'string' && session.userId !== ''
    && isDisplayField(session.displayName) && typeof session.email === 'string';
};
const completeProfile = (session: Session) => isDisplayName(session.displayName) && isAvatarId(session.avatarId);
/** Takes only the profile fields a session read confirms; a field it lacks keeps what is already known. */
const mergeProfile = (session: Session, read: Session): Session => ({
  ...session,
  displayName: isDisplayName(read.displayName) ? read.displayName : session.displayName,
  avatarId: isAvatarId(read.avatarId) ? read.avatarId : session.avatarId,
});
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

const SIGN_IN_FAILED = 'Google 登入失敗，請再試一次。';
const SESSION_EXPIRED = '登入已過期，請重新登入。';
const noticeTone = (message: string) => message === SIGN_IN_FAILED ? 'error' : message === SESSION_EXPIRED ? 'warn' : undefined;

/** The household a redeemed invitation answers with: its id and a name the backend would keep. */
type JoinedHousehold = { id: string; name: string };
const isJoinedHousehold = (value: unknown): value is JoinedHousehold => typeof value === 'object' && value !== null
  && typeof (value as JoinedHousehold).id === 'string' && (value as JoinedHousehold).id !== '' && isHouseholdName((value as JoinedHousehold).name);

/** A join or claim as it began: the sign-in, the account and its own number, checked by its answer, failure and end. */
type Step = { started: number; userId: string; id: number };

/** "已加入{家庭名稱}。" with what it is bound to: shown only for that sign-in, account and household (§Shell 家庭邀請). */
type Joined = { generation: number; userId: string; householdId: string; name: string };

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
 * clears it, together with every cached list, but only while `latest()` holds: a read that a newer start-up read, a
 * retry, a reconnect's check or a sign-in replaced rejects as aborted and clears nothing (§其他掛載邊界).
 */
async function readStartup(latest: () => boolean, signal?: AbortSignal): Promise<Signed> {
  const options: RequestInit = { signal, cache: 'no-store' };
  const replaced = () => new DOMException('A newer session read replaced this one.', 'AbortError');
  const product: Product = await checked(await fetch('/api/auth/config', options)).json();
  // A newer read replaced this one while the product mode was read: neither its mode nor its session read may follow.
  if (!latest()) throw replaced();
  if (product.mode === 'phase-one') return product;
  const current = await fetch('/api/auth/session', options);
  if (current.status === 401) {
    if (!latest()) throw replaced();
    clearOfflineData();
    return { ...product, session: null };
  }
  const session: unknown = await checked(current).json();
  if (!latest()) throw replaced();
  // A 200 without a usable session is a failed read: it neither clears another account's data nor opens the app.
  if (!isSession(session)) throw new Error('Invalid session');
  clearOtherAccountData(session.userId);
  return { ...product, session: { ...session, isAdmin: adminFlag(session) } };
}

const offlineStartup = (hint: OfflineHint): Startup => ({ mode: 'offline', hint, session: { userId: hint.userId, email: '', canClaimLegacy: false } });

function Startup() {
  const { pathname } = useLocation();
  /** Subscribed here, not read at render: a failed admin start-up turns into the offline Gate when the network drops. */
  const online = useOnline();
  const [startup, setStartup] = useState<Startup>({ mode: 'loading' });
  const [attempt, setAttempt] = useState(0);
  /**
   * Numbers every session read (start-up, its retry, a reconnect's check) and every sign-in: only the latest read may
   * clear data or replace the session, so a slow start-up answer never undoes a check or sign-in that came after it.
   */
  const sessionRead = useRef(0);
  const nextRead = () => {
    const id = ++sessionRead.current;
    return () => id === sessionRead.current;
  };
  /**
   * /admin opened from the offline hint: its reconnect check failed (5xx, network error). Kept apart from the start-up,
   * so "返回鮮日子" still opens the offline household view. Every `offline` event clears it and bumps `drops`, which
   * ends the check in flight like the household reconnect's `live()`: its answer, even a 401, neither clears the hint
   * and the cached lists nor replaces the offline session.
   */
  const [adminFailed, setAdminFailed] = useState(false);
  const drops = useRef(0);
  useEffect(() => {
    const drop = () => {
      drops.current++;
      setAdminFailed(false);
    };
    window.addEventListener('offline', drop);
    return () => window.removeEventListener('offline', drop);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const latest = nextRead();
    const hint = readOfflineHint();
    const openOffline = () => setStartup((current) => current.mode === 'loading' ? offlineStartup(hint!) : current);
    // A known account is not kept on "正在連線…" by a very poor signal; a late answer still takes over, unless a
    // reconnect's check or a sign-in has replaced it.
    const timer = hint ? setTimeout(openOffline, startupTimeout) : undefined;
    void readStartup(latest, controller.signal).then(setStartup, (error: unknown) => {
      if (controller.signal.aborted || !latest()) return;
      if (hint && isNetworkError(error)) openOffline();
      else if (location.pathname === OAUTH_AUTHORIZE_PATH && isNetworkError(error)) setStartup({ mode: 'disconnected' });
      else setStartup((current) => current.mode === 'offline' ? current : { mode: 'error' });
    }).finally(() => clearTimeout(timer));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt]);

  /**
   * The connection returned to an app opened offline: true when the same account is still signed in. `live()` is the
   * reconnect's own lifetime: once the network drops again during the check, its answer (200, 401 or another account)
   * neither clears data nor replaces the session, so the next reconnect checks again (§其他掛載邊界). `latest()` is the
   * read's number, taken by the caller: `false` alone cannot tell a failed check from one a newer read replaced.
   */
  const checkSession = useCallback(async (latest: () => boolean, userId: string, live: () => boolean = () => true) => {
    try {
      // readStartup checks this last, right before it returns, so the session is set in the same turn it was checked.
      const signed = await readStartup(() => latest() && live());
      // The network dropped (an `offline` event or a request that could not reach the server) in the turn since: the
      // session it read is not applied, and the next reconnect checks again.
      if (!latest() || !live()) return false;
      setStartup(signed);
      return signed.mode === 'phase-two' && signed.session?.userId === userId;
    } catch {
      return false;
    }
  }, []);
  const recheck = useCallback((userId: string, live?: () => boolean) => checkSession(nextRead(), userId, live), [checkSession]);

  /**
   * An app opened offline knows no Google client ID. Once its session ends (a 401, signing out, deleting the account),
   * the start-up read or reconnect check that would have brought one is replaced, so the product mode is read again on
   * its own: the sign-in page then becomes the online one, with the session still ended. Failing, it offers a retry.
   */
  const [configFailed, setConfigFailed] = useState(false);
  const configReading = useRef(false);
  const readConfig = useCallback(async () => {
    if (configReading.current) return;
    configReading.current = true;
    setConfigFailed(false);
    try {
      const product: Product = await checked(await fetch('/api/auth/config', { cache: 'no-store' })).json();
      // Nothing else can change an ended offline session meanwhile: signing in needs this very client ID.
      setStartup(product.mode === 'phase-one' ? product : { ...product, session: null });
    } catch {
      setConfigFailed(true);
    } finally {
      configReading.current = false;
    }
  }, []);

  if (location.pathname === OAUTH_AUTHORIZE_PATH) {
    if (window.top !== window.self) return <OAuthNotice kind="framed" />;
    if (startup.mode === 'phase-one') return <OAuthNotice kind="legacy" />;
    if (startup.mode === 'disconnected') return <OAuthNotice kind="offline" retry={() => recheck('')} />;
    if (startup.mode === 'offline') return <OAuthNotice kind="offline" retry={() => recheck(startup.session.userId)} />;
  }
  if (isAdminPath(pathname) && startup.mode !== 'phase-two') {
    if (startup.mode === 'loading') return <Gate kind="boot" />;
    if (startup.mode === 'phase-one') return <Gate kind="phase-one" />;
    // A failed check (5xx, network error) keeps the hint's offline start-up and shows the retryable error Gate until
    // the network drops. A check that already replaced the start-up (401, another account) is kept as it is. Only the
    // latest check on a connection that has not dropped since fails the Gate, and only while still on /admin: one a
    // newer retry or reconnect replaced, or one answering after "返回鮮日子", changes nothing. Pressed while still
    // offline, "重試" checks nothing: the offline Gate stays, with its `online` listener checking once connected.
    if (startup.mode === 'offline') return <Gate kind={adminFailed ? 'error' : 'offline'} retry={() => {
      if (!navigator.onLine) return;
      const latest = nextRead();
      const drop = drops.current;
      const live = () => drop === drops.current;
      void checkSession(latest, startup.session.userId, live).then((same) => {
        if (!same && latest() && live() && isAdminPath(location.pathname)) setAdminFailed(true);
      });
    }} />;
    // Online, a failed start-up offers its retry; offline, the offline Gate retries by itself on `online` (§4.5).
    return <Gate kind={online ? 'error' : 'offline'} retry={() => {
      setStartup({ mode: 'loading' });
      setAttempt((current) => current + 1);
    }} />;
  }
  if (startup.mode === 'phase-one') return <LegacyApp />;
  // Signing in, signing out, deleting the account or a 401 replaces every session read still in flight: a start-up
  // read or a reconnect's check answering later may no longer bring back the session that ended.
  const sessionChanged = () => { sessionRead.current++; };
  if (startup.mode === 'phase-two') return <GoogleSignIn clientId={startup.googleClientId} initialSession={startup.session} onSessionChanged={sessionChanged} />;
  if (startup.mode === 'offline') return <GoogleSignIn clientId="" initialSession={startup.session} offline recheck={recheck} onSessionChanged={sessionChanged}
    signInConfig={{ failed: configFailed, read: readConfig }} />;

  return <main className="app-shell startup"><section className="card">
    <h1 className="brand">鮮日子</h1>
    {startup.mode === 'loading' ? <p role="status">正在連線…</p> :
      <><p role="alert">無法連線到鮮日子。</p><button className="btn secondary" onClick={() => {
        setStartup({ mode: 'loading' });
        setAttempt(attempt + 1);
      }}>重試</button></>}
  </section></main>;
}

function GoogleSignIn({ clientId, initialSession, offline = false, recheck, onSessionChanged, signInConfig }: {
  clientId: string; initialSession: Session | null; offline?: boolean; recheck?: (userId: string, live: () => boolean) => Promise<boolean>;
  /** A sign-in succeeded or the session ended: a start-up read or reconnect check still in flight may no longer replace it. */
  onSessionChanged: () => void;
  /** Opened offline, without a client ID: `read()` fetches one once the session ends; `failed` when that read failed. */
  signInConfig?: { failed: boolean; read: () => void };
}) {
  /** The latest one: the 401 handler registered at mount outlives the app opened offline becoming the online one. */
  const signInConfigNow = useRef(signInConfig);
  signInConfigNow.current = signInConfig;
  const [session, setSession] = useState(initialSession);
  /** A session read at start-up is the profile's first reading already; only a Google answer may need another (§64). */
  const [profileStatus, setProfileStatus] = useState<ProfileStatus>('ready');
  /** Bumped whenever the signed-in account changes or ends: answers to older requests are then ignored. */
  const generation = useRef(0);
  const { pathname } = useLocation();
  const [check, setCheck] = useState<Check>('idle');
  const adminRead = useRef(0);
  function resetCheck() {
    adminRead.current++;
    setCheck('idle');
  }
  /** Bumped by every profile read and save, so only the latest one is applied. */
  const profileRequest = useRef(0);
  /** Numbers every profile PUT: only the latest one's answer is merged. */
  const profileWrite = useRef(0);
  const [householdWriting, setHouseholdWriting] = useState(false);
  const householdGuard = useRef<HouseholdGuard>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  /** Bumped by progress(): the shared notice takes focus once React has written the progress text into it. */
  const [focusNotice, setFocusNotice] = useState(0);
  useLayoutEffect(() => {
    if (focusNotice) noticeRef.current?.focus();
  }, [focusNotice]);
  // An app opened offline becomes the signed-in app in place once the session is confirmed (§3.3).
  const [givenSession, setGivenSession] = useState(initialSession);
  if (initialSession !== givenSession) {
    generation.current++;
    resetCheck();
    profileRequest.current++;
    setGivenSession(initialSession);
    setSession(initialSession);
    setProfileStatus('ready');
  }
  const [hint] = useState(readOfflineHint);
  const [invitationToken, setInvitationToken] = useState(() => new URLSearchParams(location.hash.slice(1)).get('invite'));
  /** The household just joined, for the household page a join mounts; used up by its first household list read. */
  const [preferredHouseholdId, setPreferredHouseholdId] = useState('');
  const [householdVersion, setHouseholdVersion] = useState(0);
  /** A claim or join mounted the household page: its first household list read moves focus (§版本變更後). */
  const [focusMount, setFocusMount] = useState(false);
  /**
   * The households whose permissions stayed unresolved for this account (§403). Kept here, outside the household page
   * that claiming and joining remount, and only for the account that found them: signing out, or another account
   * signing in, starts again with none.
   */
  const [unresolved, setUnresolved] = useState<{ userId?: string; ids: ReadonlySet<string> }>({ ids: noneUnresolved });
  if (unresolved.userId !== session?.userId) setUnresolved({ userId: session?.userId, ids: noneUnresolved });
  const [message, setMessage] = useState('');
  const [joined, setJoined] = useState<Joined | null>(null);
  const [busy, setBusyState] = useState(false);
  /** The same, known at once: a second click in the same render finds AuthApp busy. */
  const busyNow = useRef(false);
  function setBusy(value: boolean) {
    busyNow.current = value;
    setBusyState(value);
  }
  /** The household page's operation lock while AuthApp's own step holds it. */
  const stepRelease = useRef<Release | null>(null);
  function releaseStep() {
    stepRelease.current?.();
    stepRelease.current = null;
  }
  const [confirmAccountDeletion, setConfirmAccountDeletion] = useState(false);
  const sessionNow = useRef(session);
  sessionNow.current = session;
  const invitationNow = useRef(invitationToken);
  invitationNow.current = invitationToken;
  const navigate = useNavigate();

  /**
   * Changes the session only while `owns()` still holds for it when React applies the change: a session signed out,
   * signed in again or replaced by another account meanwhile is left as it is.
   */
  function updateSession(owns: (current: Session) => boolean, change: (current: Session) => Session) {
    setSession((current) => current && owns(current) ? change(current) : current);
  }

  // Another tab may already have signed in the server's account: only data of any other account is cleared.
  const onMismatch = useCallback((serverUserId: string) => {
    clearOtherAccountData(serverUserId);
    dropStep();
    generation.current++;
    adminRead.current++;
    profileRequest.current++;
    setCheck('mismatch');
    setProfileStatus('failed');
  }, []);

  // A profile save supersedes the profile fields, but not the permission check on the same GET.
  const readProfile = useCallback(async (userId: string, profile = true) => {
    const id = ++adminRead.current;
    const request = profile ? ++profileRequest.current : undefined;
    const ownsProfile = () => request === profileRequest.current;
    const current = () => id === adminRead.current || ownsProfile();
    setCheck('pending');
    if (profile) setProfileStatus('pending');
    try {
      const response = await currentFetch(current, '/api/auth/session', { cache: 'no-store' });
      const read: unknown = await checked(response).json();
      // Without a usable session the read establishes no account: a failed check, never an account switch.
      if (!isSession(read)) throw new Error('Invalid session');
      if (!current()) return;
      if (read.userId !== userId) {
        onMismatch(read.userId);
        return;
      }
      if (id === adminRead.current) {
        const flag = adminFlag(read) ?? sessionNow.current?.isAdmin;
        updateSession(c => c.userId === userId, c => ({ ...c, isAdmin: flag }));
        setCheck(flag === undefined ? 'failed' : 'idle');
      }
      if (ownsProfile()) {
        setSession(c => mergeProfile(c!, read));
        setProfileStatus('ready');
      }
    } catch {
      if (id === adminRead.current) setCheck('failed');
      if (ownsProfile()) setProfileStatus('failed');
    }
  }, [onMismatch]);

  const signIn = useCallback(async (credential: string) => {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential }),
      });
      const signedIn: unknown = await checked(response).json();
      // Like the start-up and admin checks, only a usable session is a sign-in: anything else clears nothing.
      if (!isSession(signedIn)) throw new Error('Invalid session');
      // A new sign-in, the same account's too: everything begun before belongs to the sign-in it replaced.
      onSessionChanged();
      clearOtherAccountData(signedIn.userId);
      generation.current++;
      resetCheck();
      dropStep();
      profileRequest.current++;
      signedIn.isAdmin = adminFlag(signedIn);
      setSession(signedIn);
      if (completeProfile(signedIn)) {
        setProfileStatus('ready');
        if (signedIn.isAdmin === undefined) void readProfile(signedIn.userId, false);
      }
      else void readProfile(signedIn.userId);
    } catch {
      setMessage(SIGN_IN_FAILED);
    } finally {
      setBusy(false);
    }
  }, []);

  function clearSession() {
    onSessionChanged();
    generation.current++;
    resetCheck();
    profileRequest.current++;
    clearOfflineData();
    setSession(null);
    setPreferredHouseholdId('');
    setFocusMount(false);
    setJoined(null);
    setConfirmAccountDeletion(false);
    dropStep();
    signInConfigNow.current?.read();
  }

  /**
   * The household open before is gone, another one or another role: what was bound to it goes too, the household just
   * joined included, so a later remount (claiming) never opens it again.
   */
  function leftHousehold() {
    setJoined(null);
    setConfirmAccountDeletion(false);
    setPreferredHouseholdId('');
  }

  // Any app request answered 401 means the session is over (§3.3).
  useEffect(() => {
    function expired() {
      clearSession();
      setMessage(SESSION_EXPIRED);
    }
    window.addEventListener(UNAUTHORIZED_EVENT, expired);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, expired);
  }, []);

  /**
   * AuthApp's own steps ask the household page first and take its operation lock: nothing else may hold it, unsaved
   * edits (every section's) are only dropped once the family agrees, and claiming or joining (`household`) also needs
   * the household list verified and current, with `still()` still true; all of it checked again once the discard is
   * agreed. False when the step must not start.
   */
  function takeStep(household: boolean, still: () => boolean = () => true) {
    const guard = householdGuard.current;
    if (!guard) return !household && !busyNow.current;
    // Every step waits for the household list to be verified and current, a permission check included (§互斥).
    const allowed = () => !busyNow.current && still() && guard.ready();
    if (!allowed() || !guard.leave() || !allowed()) return false;
    // leave() found the lock free, and nothing ran since.
    stepRelease.current = guard.take();
    return true;
  }

  async function deleteAccount() {
    if (!takeStep(false)) return;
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
      clearSession();
      setMessage(response.status === 401 ? SESSION_EXPIRED : '已刪除鮮日子帳號。');
    } catch {
      setMessage('無法刪除個人帳號，請再試一次。');
    } finally {
      releaseStep();
      setBusy(false);
    }
  }

  async function signOut() {
    if (!takeStep(false)) return false;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (response.status !== 401) checked(response);
      clearSession();
      return true;
    } catch {
      setMessage('登出失敗，請再試一次。');
      return false;
    } finally {
      releaseStep();
      setBusy(false);
    }
  }

  /**
   * Shows what AuthApp is doing in the shared notice and moves focus there, since the pressed button is now disabled:
   * after the text is in the DOM, as an empty notice is not displayed and could not take focus.
   */
  function progress(text: string) {
    setBusy(true);
    setMessage(text);
    setJoined(null);
    setFocusNotice((value) => value + 1);
  }

  /**
   * Numbers each join or claim. Going offline (or stale) moves it on, so an answer arriving after that neither shows a
   * notice, uses up the invitation link nor mounts the household page again: once reconnected, the family submits again.
   */
  const operation = useRef(0);
  /** A join or claim is waiting for its answer. */
  const waiting = useRef(false);

  /**
   * A join or claim begins: it is bound to this sign-in, this account and its own number. It mounts the household page
   * again, so the account deletion confirmation, which belongs to the household page as it is now, goes first.
   */
  function begin(text: string): Step {
    progress(text);
    setConfirmAccountDeletion(false);
    waiting.current = true;
    return { started: generation.current, userId: sessionNow.current!.userId, id: ++operation.current };
  }
  /** Still the same sign-in, the same account and the latest join or claim, not dropped by going offline. */
  const current = (step: Step) => step.started === generation.current && step.userId === sessionNow.current?.userId
    && step.id === operation.current;
  /** Unlocks unless something already did (going offline, a sign-out, another sign-in), possibly before a newer step began. */
  function finish(step: Step) {
    if (!current(step)) return;
    waiting.current = false;
    releaseStep();
    setBusy(false);
  }
  /** The join or claim in flight is dropped: its answer, failure and end change nothing, and the page is unlocked now. */
  function dropStep() {
    if (!waiting.current) return;
    waiting.current = false;
    operation.current++;
    releaseStep();
    setBusy(false);
  }
  // The session was replaced in place (an app opened offline is signed in again): a step begun before is dropped.
  useLayoutEffect(() => dropStep(), [givenSession]);
  /** Bumped by going offline (or stale): a profile refusal answered after that checks nothing again. */
  const away = useRef(0);
  /** Offline or stale: notices that may name a household go, and a join or claim in flight is dropped (§提示). */
  function dropPrivate() {
    away.current++;
    setMessage('');
    setJoined(null);
    setConfirmAccountDeletion(false);
    dropStep();
  }

  async function acceptInvitation(token: string) {
    if (!takeStep(true, () => invitationNow.current === token)) return;
    const step = begin('加入家庭中…');
    try {
      // Signed out, another account or offline meanwhile: its 401 or lost connection says nothing about the app now.
      const response = await currentFetch(() => current(step), '/api/households/invitations/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      // 201 Created is the only success; a household it does not name properly is not one joined.
      if (response.status !== 201) throw new Error(`HTTP ${response.status}`);
      const household: unknown = await response.json();
      if (!isJoinedHousehold(household)) throw new Error('invalid household');
      // Signed out, another account or offline meanwhile: the answer must not use up the link or move anyone.
      if (!current(step)) return;
      navigate({ search: location.search }, { replace: true });
      setInvitationToken(null);
      setPreferredHouseholdId(household.id);
      setHouseholdVersion((version) => version + 1);
      setFocusMount(true);
      setMessage('');
      setJoined({ generation: step.started, userId: step.userId, householdId: household.id, name: household.name });
    } catch {
      if (current(step)) setMessage('無法接受家庭邀請，請確認連結與登入的 Google 帳號。');
    } finally {
      finish(step);
    }
  }

  /**
   * Claiming answered (201, 403 or 409): the entry goes for good, keeping every newer field of the session; checked again
   * when React applies it, so a session signed out or replaced meanwhile is left as it is.
   */
  const closeClaim = (step: Step) => updateSession((current) => step.started === generation.current && current.userId === step.userId
    && step.id === operation.current, (current) => ({ ...current, canClaimLegacy: false }));

  async function claim() {
    // The entry may already be gone (another claim answered): nothing is sent, before or after the discard.
    if (!takeStep(true, () => sessionNow.current?.canClaimLegacy === true)) return;
    const step = begin('認領中…');
    try {
      // A 401 signs out through the app's event, and only while this claim is still current.
      const response = await currentFetch(() => current(step), '/api/households/legacy/claim', { method: 'POST' });
      // 201 Created (the only success), 403 or 409: the entry goes, checked when React applies it, so a claim dropped,
      // signed out or replaced by another account meanwhile leaves the session as it is.
      if (response.status === 201 || response.status === 403 || response.status === 409) closeClaim(step);
      if (!current(step)) return;
      if (response.status === 403 || response.status === 409) {
        setMessage(response.status === 403 ? '這個 Google 帳號無法認領舊家庭。' : '舊家庭已被認領。');
        return;
      }
      if (response.status !== 201) throw new Error(`HTTP ${response.status}`);
      setMessage('已認領舊家庭。');
      setHouseholdVersion((version) => version + 1);
      setFocusMount(true);
    } catch {
      if (current(step)) setMessage('無法認領舊家庭，請再試一次。');
    } finally {
      finish(step);
    }
  }

  /** The one PUT for the global profile; its 200 is merged here, so it lands even if the editor is gone by then. */
  function saveProfile(profile: { displayName: string; avatarId: string }) {
    const started = generation.current;
    const startedAway = away.current;
    const userId = sessionNow.current!.userId;
    const write = ++profileWrite.current;
    /**
     * Still the sign-in and account that saved: only then may its 200 count for the editor. The session itself takes it
     * only while it is also the latest profile write (checked when React applies it).
     */
    const sameAccount = () => started === generation.current && sessionNow.current?.userId === userId;
    /**
     * ...the latest profile write, and not offline since: only then may its 401 or lost connection speak for the app, its
     * read-back be sent, or its refusal check the sign-in again. A newer save replaces all of that, the session read a
     * 403 started included, so an older write's late 401 or failure never signs out or closes the app after it.
     */
    const stillCurrent = () => sameAccount() && write === profileWrite.current && startedAway === away.current;
    return saveJson<{ id: string; displayName: string; avatarId: string }>('/api/auth/profile', profile, (saved) => {
      // Signed out or another account meanwhile: this answer belongs to an editor that is gone.
      if (!sameAccount()) return 'gone';
      // Another account's profile, or a name or portrait the backend would not keep, does not say whether this one landed:
      // the session is read back first.
      if (saved.id !== userId || !isDisplayName(saved.displayName) || !isAvatarId(saved.avatarId)) return 'unclear';
      // Newer than any session read still in flight.
      profileRequest.current++;
      setProfileStatus('ready');
      updateSession((current) => started === generation.current && current.userId === userId && write === profileWrite.current,
        (current) => ({ ...current, displayName: saved.displayName, avatarId: saved.avatarId }));
    }, () => {
      // Signed out, another account or offline meanwhile: the editor is gone, and nothing is asked again.
      if (!stillCurrent()) return 'gone';
      // §403: the profile belongs to the signed-in account, so the sign-in is checked again; a 401 there signs out.
      void recheckSignIn(stillCurrent);
      return 'failed';
    }, stillCurrent,
    // No clear answer: the session shows whether this profile landed, for this account with exactly these values.
    () => readBack('/api/auth/session', stillCurrent, (data) => {
      const read = data as Partial<Session> | null;
      return read?.userId === userId && read.displayName === profile.displayName && read.avatarId === profile.avatarId
        ? { id: userId, displayName: profile.displayName, avatarId: profile.avatarId } : undefined;
    }));
  }

  /**
   * Reads the session after a profile refusal. Like appFetch, a 401 signs out and an unreachable server goes offline,
   * but only while the refused save is still current: an answer arriving after that tells the newer app nothing.
   */
  async function recheckSignIn(stillCurrent: () => boolean) {
    try {
      await currentFetch(stillCurrent, '/api/auth/session', { cache: 'no-store' });
    } catch {
      // currentFetch has already gone offline if that is still this account's news; nothing else is shown.
    }
  }

  // No client ID yet (opened offline, its configuration still to come): Google Identity Services is not set up without one.
  const googleButton = !clientId && signInConfig ? <ConfigRetry failed={signInConfig.failed} retry={signInConfig.read} />
    : <GoogleButton clientId={clientId} onCredential={signIn} />;
  if (check === 'mismatch' && !isAdminPath(pathname)) {
    return <main className="card" role="alert">
      <h1>登入帳號已變更</h1>
      <p>請重新載入頁面，以目前的帳號重新確認。</p>
      <button className="btn primary" onClick={() => location.reload()}>重新載入</button>
    </main>;
  }
  if (location.pathname === OAUTH_AUTHORIZE_PATH) return <OAuthAuthorize session={session} updateSession={setSession}
    message={message} signOut={signOut} signIn={<div inert={busy}>{googleButton}</div>} />;

  if (isAdminPath(pathname)) {
    const started = generation.current;
    const current = () => started === generation.current && sessionNow.current?.userId === session?.userId;
    async function retry() {
      if (!navigator.onLine) return;
      if (session) {
        updateSession(current, c => ({ ...c, isAdmin: undefined }));
        await readProfile(session.userId, !completeProfile(session));
        return;
      }
      const id = ++adminRead.current;
      const live = () => id === adminRead.current && current();
      try {
        const result = await currentFetch(signedOut(live), '/api/auth/session', { cache: 'no-store' });
        // Still signed out: the expected answer, not an expired session. The signed-out gate and its message stay.
        if (result.status === 401) {
          if (!live()) return;
          clearOfflineData();
          resetCheck();
          return;
        }
        const read: unknown = await checked(result).json();
        if (!live()) return;
        // Like readProfile, only a usable session is a session: a malformed answer clears nothing and is retryable.
        if (!isSession(read)) throw new Error('invalid session');
        clearOtherAccountData(read.userId);
        generation.current++;
        resetCheck();
        setMessage('');
        setProfileStatus('ready');
        setSession({ ...read, isAdmin: adminFlag(read) });
      } catch {
        if (live()) setCheck('failed');
      }
    }
    return <AdminEntry key={started} session={session} expired={message === SESSION_EXPIRED}
      check={check} retry={retry} isCurrent={current} onMismatch={onMismatch} onForbidden={() => {
        adminRead.current++;
        updateSession(current, c => ({ ...c, isAdmin: false }));
      }} />;
  }

  if (session === null) {
    return <SignInPage invited={Boolean(invitationToken)} busy={busy} message={message} googleButton={googleButton} />;
  }

  const locked = busy || householdWriting;
  // Roster reads end with their page, so only the page of the account signed in now changes this.
  const accountUnresolved: Unresolved = {
    ids: unresolved.ids,
    update: (change) => setUnresolved((current) => ({ ...current, ids: change(current.ids) })),
  };
  const offlineHousehold = hint?.userId === session.userId ? { id: hint.householdId, name: hint.householdName } : undefined;
  return <HouseholdApp key={`${session.userId}:${householdVersion}`} preferredHouseholdId={preferredHouseholdId} email={session.email}
    onPreferredUsed={() => setPreferredHouseholdId('')} focusOnMount={focusMount}
    userId={session.userId} offlineHousehold={offlineHousehold} startOffline={offline}
    revalidate={offline ? (live) => recheck!(session.userId, live) : undefined}
    guard={householdGuard} authBusy={busy} unresolved={accountUnresolved} onWriting={setHouseholdWriting} onOffline={dropPrivate} onLeftHousehold={leftHousehold}
    notice={({ ready, householdId }) => <>
      {ready && invitationToken && <section className="card invite-card" aria-label="家庭邀請">
        <p><strong>收到家庭邀請</strong></p>
        <button className="btn primary" disabled={locked} onClick={() => void acceptInvitation(invitationToken)}>接受家庭邀請</button>
      </section>}
      <p ref={noticeRef} className="notice" role="status" tabIndex={-1}>{message || (ready && joined
        && joined.generation === generation.current && joined.userId === session.userId && joined.householdId === householdId
        ? `已加入${joined.name}。` : '')}</p>
    </>}
    account={{
      profile: {
        displayName: session.displayName, avatarId: session.avatarId, status: profileStatus,
        retry: () => void readProfile(session.userId), save: saveProfile,
      },
      // While the household list is checked again, nothing here starts (§互斥).
      actions: (ready) => <>
        <div className="actions">
          <button className="btn secondary" disabled={locked || !ready} onClick={() => void signOut()}>登出</button>
          <button className="btn ghost" disabled={locked || !ready} onClick={() => {
            setMessage('');
            setConfirmAccountDeletion(true);
          }}>刪除個人帳號</button>
        </div>
        {confirmAccountDeletion && <div>
          <p>刪除後會登出所有裝置、退出家庭並解除 LINE 綁定。家庭的共用清單會保留，你的署名將移除。</p>
          <div className="actions">
            <button className="btn danger" disabled={locked || !ready} onClick={() => void deleteAccount()}>確認刪除個人帳號</button>
            <button className="btn secondary" disabled={locked} onClick={() => {
              setMessage('');
              setConfirmAccountDeletion(false);
            }}>取消</button>
          </div>
        </div>}
        {session.isAdmin === true && <AdminEntryLink />}
      </>,
    }}
    legacy={session.canClaimLegacy && ((ready) => <>
      <p className="muted">以前用配對碼建立的家庭，可以認領到這個 Google 帳號。</p>
      <button className="btn secondary" disabled={locked || !ready} onClick={() => void claim()}>認領舊家庭</button>
    </>)} />;
}

/** 未登入頁自己的連線提示：只顯示，不觸發任何請求（§6）。 */
const noneUnresolved: ReadonlySet<string> = new Set();

function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  return online;
}

/** 首次 commit 為 false：讓 live region 先以空白進入無障礙樹，下一次 commit 才寫入內容（§10.1）。 */
function useMounted() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

const FOOTER = <footer className="landing-foot"><p><span>鮮日子 Fresh Days</span> · <span>支援加入手機主畫面</span> · <span>資料僅家庭成員可見</span></p></footer>;

function SignInPage({ invited, busy, message, googleButton }: { invited: boolean; busy: boolean; message: string; googleButton: ReactNode }) {
  const online = useOnline();
  const mounted = useMounted();
  const shown = mounted ? (busy ? 'progress' : message) : '';
  const signIn = <section className="landing-signin" aria-labelledby="landing-signin-title">
    <h2 id="landing-signin-title" className="sr-only">登入</h2>
    <p className="landing-offline" role="status">{mounted && !online && <>{icons.wifiOff}<span>目前沒有網路。連上網路後，就能用 Google 登入。</span></>}</p>
    <div className="landing-gis" inert={busy} aria-busy={busy || undefined}>{googleButton}</div>
    <p className="landing-hint">用 Google 帳號登入，不必另外記密碼。</p>
    <p className="notice" role="status" data-tone={shown === 'progress' ? 'progress' : noticeTone(shown)}>
      {shown === 'progress' ? <><span className="spinner" aria-hidden="true" />正在登入，請稍候…</> : shown}
    </p>
  </section>;

  return <div className="landing" data-mode={invited ? 'invite' : 'general'}>
    <header className="landing-head"><p className="brand landing-brand">鮮日子<span className="landing-brand-en" lang="en">Fresh Days</span></p></header>
    <main className="landing-main">
      {invited ? <section className="landing-invite" aria-labelledby="landing-title">
        <span className="landing-invite-mark" aria-hidden="true">{icons.household}</span>
        <h1 id="landing-title">家人邀請你一起管理冰箱</h1>
        <p className="landing-invite-lede">收到家庭邀請，請使用受邀的 Google 帳號登入。</p>
        <ol className="landing-steps">
          <li>用受邀的 Google 帳號登入</li>
          <li>按「接受家庭邀請」</li>
          <li>和家人共用冰箱庫存與採買清單</li>
        </ol>
        {signIn}
        <p className="landing-invite-note">登入後若顯示無法接受，請確認邀請連結，或換成受邀的 Google 帳號再試一次。</p>
      </section> : <>
        <section className="landing-hero" aria-labelledby="landing-title">
          <div className="landing-intro">
            <h1 id="landing-title" className="landing-title"><span>今天先吃哪一樣，</span><span>打開就知道。</span></h1>
            <p className="landing-lede">鮮日子幫你記下冰箱裡有什麼、什麼時候到期。全家用手機一起看、一起更新，好好吃完每一份新鮮。</p>
            {signIn}
          </div>
          <TodayPreview />
        </section>
        <Scenes />
      </>}
    </main>
    {FOOTER}
  </div>;
}

/** 冰箱門上的「今天」便條：固定示意資料，整塊 aria-hidden（§3.5）。 */
function TodayPreview() {
  return <div className="landing-door" aria-hidden="true">
    <div className="landing-memo">
      <div className="landing-memo-head"><strong>今天</strong><span>2 項需要優先處理</span></div>
      <p className="landing-memo-label">需要優先處理</p>
      <ul>
        <li><span><strong>鮮奶</strong><small>1 瓶 · 冷藏</small></span><span className="status today">今天到期</span></li>
        <li><span><strong>板豆腐</strong><small>1 盒 · 冷藏</small></span><span className="status soon">3 天內到期</span></li>
        <li><span><strong>高麗菜</strong><small>半顆 · 冷藏</small></span><span className="status">正常</span></li>
      </ul>
      <div className="landing-memo-recipe"><span>今晚吃什麼</span><strong>快手蔬菜烘蛋</strong></div>
    </div>
    <p className="landing-door-note">示意畫面</p>
  </div>;
}

/** 三張日常情境卡：微縮介面只用非互動元素（§3.6）。 */
function Scenes() {
  return <section className="landing-scenes" aria-labelledby="landing-scenes-title"><div className="landing-scenes-inner">
    <h2 id="landing-scenes-title">冰箱裡的日常小事，鮮日子幫你記著</h2>
    <ul className="landing-scene-list">
      <li className="landing-scene">
        <div className="scene-mini" aria-hidden="true">
          <div className="scene-row"><i className="scene-dot expired" /><b>原味優格</b><span className="status expired">已過期</span></div>
          <div className="scene-row"><i className="scene-dot soon" /><b>雞蛋</b><span className="status soon">3 天內到期</span></div>
          <div className="scene-row"><i className="scene-dot" /><b>蘋果</b><span className="status">正常</span></div>
        </div>
        <div><h3>效期紅綠燈提醒</h3><p>已過期、快到期、還新鮮，用顏色排好先後。打開就知道今天先吃哪一樣，少一點遺忘和浪費。</p></div>
      </li>
      <li className="landing-scene">
        <div className="scene-mini" aria-hidden="true">
          <div className="scene-row is-done"><span className="scene-check">{icons.check}</span><b>鮮奶</b><small>已買到</small></div>
          <div className="scene-row is-done"><span className="scene-check">{icons.check}</span><b>青江菜</b><small>已買到</small></div>
          <div className="scene-cta">{icons.moveIn}<span>將已買項目轉入庫存（2 件）</span></div>
        </div>
        <div><h3>採買清單一鍵轉庫存</h3><p>在賣場勾選已買到，回家按一下轉入庫存。放哪裡、何時到期會先幫你帶好，確認後才入庫。</p></div>
      </li>
      <li className="landing-scene">
        <div className="scene-mini" aria-hidden="true">
          <span className="scene-chip">{icons.household}<span>我們家 · 3 位家人</span></span>
          <div className="scene-family"><span>媽</span><span>爸</span><span>我</span></div>
          <div className="scene-row">{icons.inventory}<b>冰箱庫存</b><small>12 項</small></div>
          <div className="scene-row">{icons.shopping}<b>採買清單</b><small>3 項</small></div>
        </div>
        <div><h3>全家即時共用</h3><p>邀請家人加入同一個家庭，各自用手機看同一份庫存與採買清單，誰買了、誰用完都會同步更新。</p></div>
      </li>
    </ul>
  </div></section>;
}

/** Where the Google button goes while its client ID is still read: nothing, or the same failure and retry as the button's. */
function ConfigRetry({ failed, retry }: { failed: boolean; retry: () => void }) {
  return failed ? <><p role="alert">無法載入 Google 登入，請再試一次。</p><button className="secondary" onClick={retry}>重試</button></> : null;
}

function GoogleButton({ clientId, onCredential }: { clientId: string; onCredential: (credential: string) => Promise<void> }) {
  const container = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    function renderButton() {
      const identity = window.google?.accounts?.id;
      if (!identity) {
        setFailed(true);
        return;
      }
      const element = container.current!;
      element.replaceChildren();
      identity.initialize({ client_id: clientId, callback: ({ credential }) => { void onCredential(credential); } });
      identity.renderButton(element, { theme: 'outline', size: 'large', locale: 'zh_TW' });
    }
    if (window.google?.accounts?.id) {
      renderButton();
      return;
    }

    const src = 'https://accounts.google.com/gsi/client';
    if (attempt > 0) {
      document.querySelectorAll(`script[src="${src}"]`).forEach(script => script.remove());
    }
    const script = document.createElement('script');
    script.src = src;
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
