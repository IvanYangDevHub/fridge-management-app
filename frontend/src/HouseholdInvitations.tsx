import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useDraft, useHouseholdScope } from './householdScope';

type PendingInvitation = { id: string; email: string; expiresAt: string };
type CreatedInvitation = PendingInvitation & { token: string };

const copyFailedMessage = '無法自動複製，請手動複製。';
const shareFailedMessage = '無法開啟分享，請改用「複製」。';

const checkIcon = <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2"
  strokeLinecap="round" strokeLinejoin="round"><path d="M3 8.5l3.2 3L13 4.5" /></svg>;

const shareIcon = <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2"
  strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12" /><path d="M8 7l4-4 4 4" />
  <path d="M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7" /></svg>;

export default function HouseholdInvitations({ householdId, householdName }: {
  householdId: string;
  householdName: string;
}) {
  const [pending, setPending] = useState<PendingInvitation[] | null>(null);
  const [issued, setIssued] = useState<CreatedInvitation | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copyState, setCopyState] = useState<'idle' | 'copied'>('idle');
  // Copy and share share one line: only the latest failure is shown.
  const [message, setMessage] = useState('');
  const [liveMessage, setLiveMessage] = useState('');
  const [canShare] = useState(() => typeof navigator.share === 'function');
  const inviteLinkId = useId();
  const inviteInputRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const scope = useHouseholdScope();
  // An e-mail typed but not sent goes with this card (switching households, reading the list again, leaving): the
  // household page asks once for every draft first (§草稿的生命週期).
  useDraft(email.trim() !== '', () => setEmail(''), emailRef);
  const held = busy || scope.locked;
  const copiedTimer = useRef<number>(undefined);
  const announceTimer = useRef<number>(undefined);
  // Bumped whenever the shown link is replaced or the page is left, so a copy or share still
  // waiting on the browser can tell its result no longer applies.
  const generation = useRef(0);
  // The generation of the share sheet still open, if any. A share from an earlier generation
  // no longer blocks "分享" for the current link, and its ending cannot unblock a newer one.
  const sharing = useRef<number | null>(null);
  const path = `/api/households/${householdId}/invitations`;
  const inviteUrl = issued ? new URL(`/#invite=${issued.token}`, window.location.origin).href : '';

  function clearTimers() {
    window.clearTimeout(copiedTimer.current);
    window.clearTimeout(announceTimer.current);
  }

  useEffect(() => () => {
    generation.current++;
    clearTimers();
  }, []);

  function resetLinkFeedback() {
    generation.current++;
    clearTimers();
    setCopyState('idle');
    setMessage('');
    setLiveMessage('');
  }

  // Empty the live region first so repeating the same message is announced again.
  function announce(text: string) {
    window.clearTimeout(announceTimer.current);
    setLiveMessage('');
    announceTimer.current = window.setTimeout(() => setLiveMessage(text), 50);
  }

  async function load() {
    // Every request of this card holds the page's lock, so only one runs at a time, and none while another write does.
    const release = scope.begin();
    if (!release) return;
    setBusy(true);
    setError('');
    try {
      const response = await scope.fetch(path);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setPending(await response.json() as PendingInvitation[]);
      resetLinkFeedback();
      setIssued(null);
    } catch {
      setError('無法載入待處理的邀請，請再試一次。');
    } finally {
      release();
      setBusy(false);
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!email.trim()) return;
    const release = scope.begin();
    if (!release) return;
    setBusy(true);
    setError('');
    try {
      const response = await scope.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const invitation: CreatedInvitation = await response.json();
      setPending((current) => [...current!, invitation]);
      resetLinkFeedback();
      setIssued(invitation);
      setEmail('');
    } catch {
      setError('無法建立邀請，請再試一次。');
    } finally {
      release();
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    const release = scope.begin();
    if (!release) return;
    setBusy(true);
    setError('');
    try {
      const response = await scope.fetch(`${path}/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setPending((current) => current!.filter((invitation) => invitation.id !== id));
      if (issued?.id === id) {
        resetLinkFeedback();
        setIssued(null);
      }
    } catch {
      setError('無法撤銷邀請，請確認邀請狀態後再試。');
    } finally {
      release();
      setBusy(false);
    }
  }

  async function copyInvite(button: HTMLButtonElement) {
    const input = inviteInputRef.current!;
    const copyGeneration = generation.current;
    window.clearTimeout(copiedTimer.current);
    setMessage('');
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(inviteUrl);
        copied = true;
      }
    } catch {
      // Refused or unavailable: fall back to copying the selected field below.
    }
    if (generation.current !== copyGeneration) return;
    if (!copied) {
      try {
        input.focus();
        input.select();
        copied = document.execCommand('copy');
      } catch {
        // Unsupported: the field stays selected for manual copying.
      }
    }
    if (copied) {
      // The fallback had to focus the field to select it; success keeps focus on the button.
      button.focus();
      setCopyState('copied');
      announce('已複製邀請連結');
      copiedTimer.current = window.setTimeout(() => setCopyState('idle'), 3000);
    } else {
      setCopyState('idle');
      input.focus();
      input.select();
      setMessage(copyFailedMessage);
      announce(copyFailedMessage);
    }
  }

  async function shareInvite() {
    // The share sheet is already open: another tap must not open a second one.
    const shareGeneration = generation.current;
    if (sharing.current === shareGeneration) return;
    sharing.current = shareGeneration;
    clearTimers();
    setCopyState('idle');
    setMessage('');
    setLiveMessage('');
    try {
      // Called straight from the click: iOS refuses a share that waited on other work first.
      await navigator.share(householdName ? {
        title: `邀請你加入「${householdName}」｜鮮日子`,
        text: `邀請你加入鮮日子的「${householdName}」，一起管理冰箱食材。`,
        url: inviteUrl,
      } : {
        title: '邀請你加入鮮日子',
        text: '邀請你一起用鮮日子管理冰箱食材。',
        url: inviteUrl,
      });
    } catch (error) {
      // Closing the share sheet is the user's choice, not an error.
      const cancelled = error instanceof DOMException && error.name === 'AbortError';
      if (!cancelled && generation.current === shareGeneration) {
        setMessage(shareFailedMessage);
        announce(shareFailedMessage);
      }
    } finally {
      if (sharing.current === shareGeneration) sharing.current = null;
    }
  }

  return <div className="stack">
    <button className="secondary" disabled={held} onClick={() => void load()}>
      {pending === null ? '管理家庭邀請' : '重新載入待處理邀請'}
    </button>
    {error && <p role="alert">{error}</p>}
    {pending !== null && <>
      <form className="form-grid" onSubmit={create}>
        <label className="full">受邀者的 Google Email
          <input ref={emailRef} type="email" value={email} maxLength={254} required onChange={(event) => {
            scope.edited(event.currentTarget);
            setEmail(event.target.value);
          }} />
        </label>
        <button className="primary" disabled={held || !email.trim()}>建立邀請</button>
      </form>
      {issued && <div className="invite-link">
        <label htmlFor={inviteLinkId}>邀請連結
          <input id={inviteLinkId} ref={inviteInputRef} readOnly value={inviteUrl}
            onFocus={(event) => event.target.select()} />
        </label>
        <div className="invite-link-actions" role="group" aria-label="邀請連結操作">
          <button type="button" className={'secondary copy-btn' + (copyState === 'copied' ? ' is-copied' : '')}
            aria-label="複製邀請連結" onClick={(event) => void copyInvite(event.currentTarget)}>
            <span className="copy-sizer" aria-hidden="true">{checkIcon}已複製</span>
            <span className="copy-label" aria-hidden="true">{copyState === 'copied' ? <>{checkIcon}已複製</> : '複製'}</span>
          </button>
          {canShare && <button type="button" className="secondary share-btn"
            aria-label="分享邀請連結" onClick={() => void shareInvite()}>
            {shareIcon}分享
          </button>}
        </div>
        {message && <p className="line-copy-status is-error">{message}</p>}
        <p className="sr-only" aria-live="polite">{liveMessage}</p>
      </div>}
      {pending.length === 0 ? <p>目前沒有待處理的邀請。</p> :
        <ul>
          {pending.map((invitation) => <li className="item" key={invitation.id}>
            <div>
              <strong>{invitation.email}</strong>
              <p>到期 <time dateTime={invitation.expiresAt}>{new Date(invitation.expiresAt).toLocaleString('zh-TW')}</time></p>
            </div>
            <button className="secondary" disabled={held} onClick={() => void revoke(invitation.id)}>撤銷邀請</button>
          </li>)}
        </ul>}
    </>}
  </div>;
}
