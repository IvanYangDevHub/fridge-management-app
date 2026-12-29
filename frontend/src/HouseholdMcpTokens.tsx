import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { useDraft, useHouseholdScope } from './householdScope';
import { Banner, icons } from './ui';

const MCP_TOKEN_LIMIT = 10;
const MCP_TOKEN_NAME_MAX = 50;
const limitMessage = '已達 10 把上限。撤銷不再使用的 Token 後，才能產生新的。';
const invalidName = '這個名稱無法使用，請輸入 1–50 字的名稱。';
const revokeFailed = '無法撤銷 Token，請再試一次。';
const copyFailed = '無法自動複製，請手動複製。';

type Token = { id: string; name: string; tokenPrefix: string; createdAt: string; lastUsedAt: string | null };
type Issued = Token & { token: string; mcpEndpoint: string };
type Pending = { name: string; knownIds: Set<string> };
type Candidates = { snapshot: Pending; ids: string[]; original: number };
type Busy = 'create' | 'verify' | 'revoke' | 'refresh' | null;

function candidateText({ snapshot, ids, original }: Candidates) {
  if (!original) return `未收到伺服器回應，清單中目前沒有新的「${snapshot.name}」。可以重新整理清單再確認，或直接再產生一次。`;
  if (ids.length < original) return `原先找到 ${original} 把同名新項目，目前剩下 ${ids.length} 把，仍無法確認是否為這次建立。請核對建立時間與前綴，再決定是否撤銷。`;
  if (original === 1) return '未收到完整 Token，清單中有新出現的同名項目。請先核對建立時間與前綴，確認沒有其他裝置正在使用後，再決定是否撤銷並重新產生。';
  return `未收到完整 Token，清單中有 ${original} 把新出現的同名項目，無法判斷哪一把是這次建立的。請逐一核對建立時間與前綴，確認沒有其他裝置正在使用後，再決定是否撤銷。`;
}

function timestamp(iso: string) {
  return <time dateTime={iso}>{new Date(iso).toLocaleString('zh-TW', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit',
  })}</time>;
}

export function CopyField({ label, value, announce, onCopied }: {
  label: string; value: string; announce: (text: string) => void; onCopied?: () => void;
}) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const input = useRef<HTMLInputElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const timer = useRef<number>(undefined);
  const generation = useRef(0);
  useLayoutEffect(() => () => {
    generation.current++;
    window.clearTimeout(timer.current);
  }, []);

  async function copy(button: HTMLButtonElement) {
    const request = ++generation.current;
    window.clearTimeout(timer.current);
    let copied = false;
    try {
      await navigator.clipboard.writeText(value);
      copied = true;
    } catch {
      // Clipboard access may be denied or unavailable.
    }
    if (request !== generation.current) return;
    if (!copied) {
      const target = input.current ?? pre.current!;
      target.focus();
      if (target instanceof HTMLInputElement) target.select();
      else {
        const range = document.createRange();
        range.selectNodeContents(target);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      }
      try {
        copied = document.execCommand('copy');
      } catch {
        // Leave the selection in place for manual copying.
      }
    }
    if (copied) {
      button.focus();
      setStatus('copied');
      onCopied?.();
      announce(`已複製${label === '連線設定範例' ? '' : ' '}${label}`);
      timer.current = window.setTimeout(() => setStatus('idle'), 3000);
    } else {
      setStatus('failed');
      announce(copyFailed);
    }
  }

  const example = label === '連線設定範例';
  const copied = status === 'copied';
  const done = <>{icons.check}已複製</>;
  const button = <button type="button" className={`secondary copy-btn${copied ? ' is-copied' : ''}`}
    aria-label={example ? '複製連線設定範例' : `複製 ${label}`} onClick={(event) => copy(event.currentTarget)}>
    <span className="copy-sizer" aria-hidden="true">{done}</span>
    <span className="copy-label" aria-hidden="true">{copied ? done : '複製'}</span>
  </button>;
  return <>
    {example ? <><pre ref={pre} id="mcp-config" tabIndex={0} aria-label={label}>{value}</pre>{button}</>
      : <div className="line-command mcp-field">
        <label>{label}<input ref={input} readOnly value={value} spellCheck={false} autoComplete="off" autoCapitalize="off" autoCorrect="off" /></label>
        {button}
      </div>}
    {status === 'failed' && <p className="line-copy-status is-error">{copyFailed}</p>}
  </>;
}

function Connection({ issued, announce, onCopied }: { onCopied: () => void; issued: Issued; announce: (text: string) => void }) {
  const url = new URL(issued.mcpEndpoint ?? '/mcp', window.location.origin).href;
  const config = JSON.stringify({ mcpServers: {
    'fresh-days': { type: 'http', url, headers: { Authorization: `Bearer ${issued.token}` } },
  } }, null, 2);
  return <>
    <h3 id="mcp-issued-title" tabIndex={-1}>「{issued.name}」的 Token 已產生</h3>
    <div className="mcp-warning">{icons.alert}<div><strong>完整 Token 只會顯示這一次</strong>
      <p>離開此頁、重新整理、切換家庭或網路中斷後就無法再查看。請現在複製到 Agent 的設定；來不及複製的話，撤銷後再產生一把即可。</p>
    </div></div>
    <CopyField label="Token" value={issued.token} announce={announce} onCopied={onCopied} />
    <CopyField label="MCP 端點" value={url} announce={announce} />
    <p className="mcp-header-note">Agent 連線時，請在 HTTP 標頭加上 <code>Authorization: Bearer &lt;Token&gt;</code>。</p>
    <details className="mcp-example"><summary>{icons.down}連線設定範例</summary>
      <div className="mcp-example-body">
        <p>各 Agent 的設定格式略有不同，重點是填入端點網址與 Authorization 標頭。範例已帶入上方 Token，隱藏後會一起清除。</p>
        <CopyField label="連線設定範例" value={config} announce={announce} onCopied={onCopied} />
      </div>
    </details>
  </>;
}

export default function HouseholdMcpTokens({ householdId, householdName, revision = 0, onMissed, onForbidden }: {
  householdId: string; householdName: string; revision?: number; onMissed?: () => void; onForbidden: () => void;
}) {
  const path = `/api/households/${householdId}/mcp-tokens`;
  const [list, setList] = useState<'loading' | 'ready' | 'error' | 'forbidden'>('loading');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [live, setLive] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [candidates, setCandidates] = useState<Candidates | null>(null);
  /**
   * The name in the field was sent and its outcome is still awaited: the POST, or the check of the list that follows an
   * unanswered one. A refresh the family asks for, or one after a definite refusal (409), sends no name.
   */
  const [sent, setSent] = useState(false);
  // A hide prompt temporarily covers the active DELETE target. Keep its ID and
  // error so cancelling or finishing the hide can restore that row's confirmation.
  const [confirmId, setConfirmId] = useState('');
  const [failedId, setFailedId] = useState('');
  const [hiding, setHiding] = useState(false);
  const hideOpen = useRef(false);
  const copied = useRef(false);
  const lock = useRef<Busy>(null);
  const controller = useRef<AbortController>(null);
  const pending = useRef<Pending | null>(null);
  const timer = useRef<number>(undefined);
  const focus = useRef('');
  const full = list === 'ready' && tokens.length >= MCP_TOKEN_LIMIT;
  const disabled = list !== 'ready' || full;
  const creating = busy === 'create' || busy === 'verify';
  const refreshing = busy === 'refresh' || busy === 'verify';
  const scope = useHouseholdScope();
  const nameField = useRef<HTMLInputElement>(null);
  // A token name not sent yet goes with this card; once sent it is no longer a draft, so switching households while
  // the token is generated still aborts it without asking (§其他掛載邊界). Only the sending itself counts: a refresh of
  // the list (even one showing 確認中…) leaves the name in the field unsent.
  useDraft('token', name.trim() !== '' && !sent, () => setName(''), nameField);

  useLayoutEffect(() => {
    if (!focus.current) return;
    const target = document.getElementById(focus.current);
    const fallback = document.getElementById('mcp-list-title')!;
    focus.current = '';
    (target && !target.matches(':disabled') ? target : fallback).focus();
  });

  function announce(text: string) {
    window.clearTimeout(timer.current);
    setLive('');
    timer.current = window.setTimeout(() => setLive(text), 50);
  }

  function setLock(value: Busy) {
    lock.current = value;
    setBusy(value);
  }

  function showHideConfirm(open: boolean) {
    hideOpen.current = open;
    setHiding(open);
  }

  function clearConfirmation() {
    showHideConfirm(false);
    setConfirmId('');
    setFailedId('');
  }

  function invalidate() {
    controller.current?.abort();
    window.clearTimeout(timer.current);
    focus.current = '';
    lock.current = null;
  }

  function reset() {
    invalidate();
    setBusy(null);
    setSent(false);
    setIssued(null);
    clearConfirmation();
    setError('');
    setLive('');
    setStatus('');
  }

  // Only one request can run at a time. Its signal also identifies its generation,
  // including while reading JSON or when a transport ignores abort().
  async function request<T>(url: string, init: RequestInit, finish: (status: number, data: T | undefined) => void) {
    controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    let status = 0;
    let data: T | undefined;
    try {
      const response = await scope.fetch(url, { ...init, signal });
      status = response.status;
      if (response.ok && status !== 204) data = await response.json();
    } catch {
      // Keep any received status for metadata invalidation even when the secret is unreadable.
    }
    // A transport may finish a POST even after abort. Only invalidate metadata, never forward the secret.
    if (!scope.alive.current && (init.method === 'DELETE' || status === 201)) onMissed?.();
    if (signal.aborted || !scope.alive.current) return;
    setLock(null);
    if (status === 403) {
      reset();
      // The form goes with the permission (§403): its name is not kept as a draft nobody can see, edit or focus.
      setName('');
      pending.current = null;
      setCandidates(null);
      setTokens([]);
      setList('forbidden');
      focus.current = 'mcp-list-title';
      return;
    }
    finish(status, data);
  }

  function updateList(rows: Token[]) {
    setTokens(rows);
    setCandidates((previous) => {
      if (!previous?.original) return previous;
      const ids = previous.ids.filter((id) => rows.some((row) => row.id === id));
      return ids.length ? { ...previous, ids } : null;
    });
  }

  function load(reason: 'initial' | 'retry' | 'restore' | 'limit' | 'verify' | 'removed') {
    const snapshot = pending.current;
    const verifying = reason === 'verify' || reason === 'limit';
    setLock(verifying ? 'verify' : 'refresh');
    if (reason === 'retry' || reason === 'restore') setList('loading');
    setError(reason === 'limit' ? '已達 10 把上限，正在更新清單…'
      : snapshot ? '沒有收到伺服器回應，正在確認 Token 是否已產生…' : '');
    void request<Token[]>(path, {}, (code, rows) => {
      setSent(false);
      if (code !== 200 || !Array.isArray(rows)) {
        setList('error');
        setError(snapshot ? '無法確認 Token 是否已產生。請重新載入清單後再確認。' : '');
        if (!document.activeElement!.closest('.mcp-issued')) {
          focus.current = 'mcp-list-title';
        }
        return;
      }
      setList('ready');
      setError('');
      if (reason === 'removed') {
        const focusedId = document.activeElement!.closest<HTMLElement>('.mcp-token')?.dataset.tokenId;
        if (focusedId && !rows.some((row) => row.id === focusedId)) focus.current = 'mcp-list-title';
        // The refresh may natively disable the focused form control (the list reaches the limit, or an empty name
        // disables 產生 Token once nothing is busy), which would drop focus to <body>. Read the name from the DOM: this
        // runs in a callback started by revoke(), so the closure's name may be stale.
        const active = document.activeElement!.id;
        const full = rows.length >= MCP_TOKEN_LIMIT;
        if ((active === 'mcp-name' && full) || (active === 'mcp-submit' && (full || !nameField.current!.value.trim()))) {
          focus.current = 'mcp-list-title';
        }
      }
      updateList(rows);
      // A refresh after another token's 404 may also reveal a revocation in another tab.
      if (issued && !rows.some((row) => row.id === issued.id)) {
        setIssued(null);
        showHideConfirm(false);
        if (document.activeElement!.closest('.mcp-issued')) focus.current = 'mcp-list-title';
      }
      if (reason === 'retry' || reason === 'restore') focus.current = 'mcp-list-title';
      if (snapshot) {
        pending.current = null;
        const ids = rows.filter((row) => !snapshot.knownIds.has(row.id) && row.name.trim() === snapshot.name).map((row) => row.id);
        const result = { snapshot, ids, original: ids.length };
        setCandidates(result);
        announce(candidateText(result));
        if (rows.length >= MCP_TOKEN_LIMIT) focus.current = 'mcp-list-title';
      } else if (reason === 'limit') {
        if (rows.length >= MCP_TOKEN_LIMIT) {
          announce(limitMessage);
          focus.current = 'mcp-list-title';
        } else setError('清單已更新，目前未達上限，請再試一次。');
      }
    });
  }

  const seenRevision = useRef(revision);
  useLayoutEffect(() => {
    if (seenRevision.current === revision || (busy && busy !== 'refresh')) return;
    seenRevision.current = revision;
    clearConfirmation();
    setList('loading');
    load('initial');
  }, [revision, busy]);

  useLayoutEffect(() => {
    load('initial');
    function leave() {
      flushSync(reset);
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) load('restore');
    }
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      // A revocation already sent is not cut short by leaving the card (§互斥): it keeps the page's lock until answered.
      if (lock.current === 'revoke') window.clearTimeout(timer.current);
      else invalidate();
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, []);

  function create(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (lock.current || disabled || !trimmed) return;
    if (trimmed.length > MCP_TOKEN_NAME_MAX || trimmed.includes('\0')) {
      setError(invalidName);
      focus.current = 'mcp-name';
      return;
    }
    // The one write switching households may abort: it holds the page's lock as a cancellable one.
    const release = scope.begin(true);
    if (!release) return;
    setLock('create');
    setSent(true);
    clearConfirmation();
    setCandidates(null);
    setStatus('');
    setError('');
    focus.current = 'mcp-submit';
    pending.current = { name: trimmed, knownIds: new Set(tokens.map((token) => token.id)) };
    void request<Issued>(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: trimmed }),
    }, (code, result) => {
      if (code === 201 && result?.token) {
        pending.current = null;
        setSent(false);
        // Never keep the POST response in the list after the reveal is dismissed.
        const { token, mcpEndpoint, ...metadata } = result;
        setTokens([metadata, ...tokens]);
        copied.current = false;
        setIssued(result);
        setName('');
        focus.current = 'mcp-issued-title';
        return;
      }
      if (code < 400 || code >= 500) {
        load('verify');
        return;
      }
      pending.current = null;
      setSent(false);
      if (code === 409) load('limit');
      else if (code === 400) {
        setError(invalidName);
        focus.current = 'mcp-name';
      } else setError('無法產生 Token，請再試一次。');
    }).finally(release);
  }

  function hide() {
    showHideConfirm(false);
    setIssued(null);
    announce('已隱藏 Token');
    focus.current = 'mcp-name';
  }

  function cancel() {
    if (hideOpen.current) {
      showHideConfirm(false);
      focus.current = 'mcp-hide';
    } else if (confirmId && !lock.current) {
      clearConfirmation();
      focus.current = `mcp-revoke-${confirmId}`;
    }
  }

  function revoke(item: Token, index: number) {
    if (lock.current) return;
    const release = scope.begin();
    if (!release) return;
    setLock('revoke');
    setFailedId('');
    void request(`${path}/${item.id}`, { method: 'DELETE' }, (code) => {
      if (code !== 204 && code !== 404) {
        setFailedId(item.id);
        if (hideOpen.current) announce(revokeFailed);
        else focus.current = 'mcp-confirm-revoke';
        return;
      }
      setConfirmId('');
      const remaining = tokens.filter((row) => row.id !== item.id);
      updateList(remaining);
      if (issued?.id === item.id) {
        setIssued(null);
        showHideConfirm(false);
      }
      const message = code === 404 ? `「${item.name}」已無法使用，清單已更新。`
        : `已撤銷「${item.name}」。Agent 無法再用這把 Token 發出新請求。`;
      setStatus(message);
      announce(message);
      const next = remaining[index] ?? remaining[index - 1];
      if (!hideOpen.current) focus.current = next ? `mcp-revoke-${next.id}` : 'mcp-name';
      if (code === 404) load('removed');
    }).finally(release);
  }

  function row(item: Token, index: number) {
    const { id, name, tokenPrefix, createdAt, lastUsedAt } = item;
    const confirming = !hiding && confirmId === id;
    const revoking = busy === 'revoke';
    return <li className="item mcp-token" key={id} data-token-id={id}>
      <div className="mcp-token-body">
        <div className="mcp-token-name"><strong>{name}</strong>
          {issued?.id === id && <span className="tag">剛建立</span>}
          {candidates?.ids.includes(id) && <span className="tag mcp-tag-warn">{candidates.original > 1 ? '同名新項目' : '可能是本次建立'}</span>}
        </div>
        <code className="mcp-prefix">{tokenPrefix}…</code>
        <p className="mcp-meta"><span>建立 {timestamp(createdAt)}</span>
          <span>{lastUsedAt ? <>最後使用 {timestamp(lastUsedAt)}</> : '尚未使用'}</span></p>
      </div>
      <button type="button" className="secondary" id={`mcp-revoke-${id}`} aria-label={`撤銷「${name}」的 Token，前綴 ${tokenPrefix}`}
        aria-expanded={confirming} aria-controls={confirming ? `mcp-confirm-${id}` : undefined}
        aria-disabled={!!busy} onClick={() => {
          if (lock.current) return;
          showHideConfirm(false);
          setStatus('');
          setFailedId('');
          setConfirmId(id);
          focus.current = 'mcp-cancel';
        }}>撤銷</button>
      {confirming && <div className="confirm-block" id={`mcp-confirm-${id}`}>
        <p id={`mcp-prompt-${id}`}>撤銷「{name}」（<code className="mcp-prefix">{tokenPrefix}…</code>）後，Agent 無法再用這把 Token 發出新請求，而且無法復原。之後要再連線，需要產生新的 Token。</p>
        <div className="confirm-actions">
          <button id="mcp-confirm-revoke" className={revoking ? 'primary is-busy' : 'primary'} aria-disabled={!!busy || scope.locked}
            onClick={() => revoke(item, index)}>{revoking ? <><i className="spinner" aria-hidden="true" />撤銷中…</> : '確認撤銷'}</button>
          <button id="mcp-cancel" className="secondary" aria-describedby={`mcp-prompt-${id}`} aria-disabled={!!busy} onClick={cancel}>取消</button>
        </div>
        {failedId === id && <p className="field-error" role="alert">{revokeFailed}</p>}
      </div>}
    </li>;
  }

  return <>
    <div className="stack mcp-tokens" onKeyDown={(event) => {
      if (event.key === 'Escape') cancel();
    }}>
      <p>讓 Grok Bot、Claude、Codex、Muse 等 AI Agent 透過 MCP 查詢與更新「{householdName}」的庫存和採買清單。每把 Token 只能存取這個家庭。</p>
      <p className="mcp-note">Token 只屬於你，家人看不到，也無法替你撤銷。</p>
      {issued ? <div className="mcp-issued" role="region" aria-labelledby="mcp-issued-title">
        <Connection issued={issued} announce={announce} onCopied={() => { copied.current = true; }} />
        {hiding ? <div className="confirm-block" id="mcp-hide-confirm">
          <p id="mcp-hide-prompt">請確認你已備份 Token。隱藏後就無法再查看，只能撤銷後重新產生。</p>
          <div className="confirm-actions">
            <button className="primary" onClick={hide}>確認隱藏</button>
            <button className="secondary" id="mcp-hide-cancel" aria-describedby="mcp-hide-prompt" onClick={cancel}>取消</button>
          </div>
        </div> : <button className="secondary" id="mcp-hide" onClick={() => {
          if (copied.current) return hide();
          if (!lock.current && !failedId) setConfirmId('');
          showHideConfirm(true);
          focus.current = 'mcp-hide-cancel';
        }}>我已複製，隱藏 Token</button>}
      </div> : list !== 'forbidden' && <form className="form-grid mcp-create" id="mcp-form" noValidate onSubmit={create}>
        <label className="full">Token 名稱<input ref={nameField} id="mcp-name" maxLength={MCP_TOKEN_NAME_MAX} placeholder="例如 Grok Bot"
          autoComplete="off" enterKeyHint="done" value={name} disabled={disabled} readOnly={(!!busy || scope.locked) && !disabled}
          aria-describedby={['mcp-name-hint', full && 'mcp-limit', error && 'mcp-create-error'].filter(Boolean).join(' ')}
          aria-invalid={error === invalidName} onChange={(event) => {
            scope.edited('token', event.currentTarget);
            setName(event.target.value);
            setError('');
          }} />
          <small id="mcp-name-hint">用來分辨是哪個 Agent 在連線，最多 50 字。</small></label>
        {full && <p className="mcp-limit" id="mcp-limit">{icons.alert}<span>{limitMessage}</span></p>}
        <button className={creating ? 'primary is-busy' : 'primary'} id="mcp-submit" type="submit"
          disabled={disabled || (!busy && !name.trim())} aria-disabled={!!busy || scope.locked}>
          {creating ? <><i className="spinner" aria-hidden="true" />{busy === 'create' ? '產生中…' : '確認中…'}</> : '產生 Token'}
        </button>
        {error && <p className="field-error" role={refreshing ? 'status' : 'alert'} id="mcp-create-error">{error}</p>}
      </form>}

      <div className="mcp-list">
        <div className="mcp-list-head"><h3 id="mcp-list-title" tabIndex={-1}>已建立的 Token</h3>
          {list === 'ready' && <span className={full ? 'mcp-count is-full' : 'mcp-count'}>{tokens.length}／{MCP_TOKEN_LIMIT} 把{full && '・已達上限'}</span>}
        </div>
        {status && <p className="mcp-status">{status}</p>}
        {hiding && failedId && <p className="mcp-status is-error">{revokeFailed}</p>}
        {candidates && list === 'ready' && <div className="mcp-candidate" id="mcp-candidate">
          <p className="mcp-orphan">{icons.alert}<span>{candidateText(candidates)}</span></p>
          {candidates.original ? <button className="secondary" onClick={() => {
            setCandidates(null);
            focus.current = 'mcp-list-title';
          }}>知道了</button> : <button className="secondary" aria-disabled={!!busy} onClick={() => {
            if (lock.current) return;
            pending.current = candidates.snapshot;
            setCandidates(null);
            setConfirmId('');
            focus.current = 'mcp-submit';
            load('verify');
          }}>重新整理清單</button>}
        </div>}
        {list === 'loading' ? <div className="mcp-skeleton" aria-hidden="true">
          {[0, 1].map((key) => <div className="row" key={key}>
            <div className="body"><div className="sk sk-title" /><div className="sk sk-meta" /></div><div className="sk sk-button" />
          </div>)}
        </div> : list === 'error' ? <Banner className="banner" title="無法載入 Token 清單" text="請確認網路連線後再試一次。">
          <button className="btn danger" onClick={() => load('retry')}>重試</button>
        </Banner> : list === 'forbidden' ? <Banner className="banner" title="無法管理這個家庭的 Token" text={`你可能已不是「${householdName}」的成員。請重新載入家庭清單。`}>
          <button className="btn danger" aria-disabled={scope.locked || undefined} onClick={onForbidden}>重新載入家庭清單</button>
        </Banner> : !tokens.length ? <p className="muted">尚未建立 API Token。產生一把後，Agent 就能連線到「{householdName}」。</p>
          : <ul aria-labelledby="mcp-list-title" aria-busy={refreshing}>{tokens.map(row)}</ul>}
      </div>
    </div>
    <p className="sr-only" role="status" id="mcp-load-status">{list === 'loading' && '正在載入 Token…'}</p>
    <p className="sr-only" aria-live="polite">{live}</p>
  </>;
}
