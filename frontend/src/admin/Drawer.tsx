import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useBlocker } from 'react-router';
import { icon } from './icons';
import { type Api, type Detail, type HouseholdDetail, type UserDetail } from './api';
import { type Action, type Result, type Feedback, outcomeOf, reconcile } from './actions';
import { Modal } from './Modal';
import { Details } from './Details';
import { Skeleton } from './format';

type Props = {api: Api; view: string; id: string; online: boolean; busy: boolean;
  close: () => void; refresh: () => Promise<boolean>; settled: () => Promise<boolean>; announce: (message: string) => void};
const titleFocus = () => document.getElementById('drawer-title')!.focus();
const failedCheck = '無法取得最新狀態：請取消後在抽屜按「重新整理」，再重新確認。';

export function Drawer({api,view,id,online,busy,close,refresh,settled,announce}: Props) {
  const [data, setData] = useState<Detail|null>();
  const [confirm, ask] = useState<Action>();
  const [feedback, show] = useState<Feedback>();
  const [checkFailed, setCheckFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [sync, setSync] = useState<'loading'|'failed'|'ok'>('loading');
  const locked = useRef(true);
  const posting = useRef(false);
  useBlocker(pending);
  // Reloading, closing the tab or leaving the document mid-revocation would drop the confirmation and its outcome while the
  // server may already have acted, so the browser asks first for as long as the POST is pending (same pattern as HouseholdApp).
  useEffect(() => {
    if (!pending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [pending]);
  const readId = useRef(0);
  const currentConfirm = useRef(confirm);
  currentConfirm.current = confirm;
  const canAct = () => navigator.onLine && online && !locked.current && !busy && !posting.current;
  const cancel = () => { if (!posting.current) { currentConfirm.current = undefined; ask(undefined); } };
  const dismiss = () => { if (!posting.current && !currentConfirm.current) close(); };

  async function load(initial: boolean, reconnect = false) {
    const request = ++readId.current;
    locked.current = true;
    setSync('loading');
    const [answer, refreshed] = await Promise.all([
      api.request<Detail>('/api/admin/'+view+'/'+encodeURIComponent(id),'detail'),
      // A first read reuses the list on screen only once its own read (e.g. the reconnect read) has succeeded (MF-14).
      initial ? settled() : refresh(),
    ]);
    if (!answer || request !== readId.current) return;
    const missing = answer.status === 404;
    const ok = missing || (answer.status === 200 && answer.body!.id === id);
    const next = missing ? null : answer.body;
    const listed = missing && initial ? await refresh() : refreshed;
    if (request !== readId.current) return;
    if (reconnect) announce(listed && ok ? '已恢復連線，資料已重新整理' : '已恢復連線，但資料未能重新整理');
    if (!listed || !ok) {
      setSync('failed');
      show(old => old?.unsure ? {...old, title:'無法重新整理狀態',text:'請確認網路連線後再試，顯示的資料可能不是最新。'} : old);
      return;
    }
    setData(next);
    locked.current = false;
    setSync('ok');
    const target = currentConfirm.current;
    if (target) {
      const changed = reconcile(target,next,true);
      if (changed) { cancel(); show(changed); }
    }
    // Closing feedback never cancels a GET or recreates a dismissed message.
    show(old => old?.unsure ? reconcile(old.unsure,next,false) : old);
  }

  useLayoutEffect(() => {
    if (navigator.onLine) void load(true);
    else setSync('failed');
    const offline = () => {
      locked.current = true;
      // An in-flight detail read is abandoned so a late 200/404 can neither replace the details, unlock the drawer nor
      // refresh the list while offline; only the reconnect read updates it. A pending POST uses no slot and is untouched.
      readId.current++;
      api.cancel('detail');
      setSync(old => old === 'loading' ? 'failed' : old);
      if (!currentConfirm.current) return;
      const status = document.getElementById('confirm-status')!;
      status.hidden = false;
      // Only the primary button is about to be disabled; 取消 and the status stay where they are (MF-12).
      if (document.activeElement!.matches('#confirm .admin-btn-danger')) status.focus();
    };
    const connected = () => { if (!posting.current) void load(false,true); };
    window.addEventListener('offline',offline);
    window.addEventListener('online',connected);
    return () => {
      readId.current++;
      api.cancel('detail');
      window.removeEventListener('offline',offline);
      window.removeEventListener('online',connected);
    };
  }, []);
  const feedbackVisible = !!feedback && !confirm;
  useLayoutEffect(() => {
    if (feedbackVisible) document.getElementById('feedback')!.focus();
  }, [feedbackVisible]);
  useLayoutEffect(() => {
    if (confirm) return;
    const active = document.activeElement!;
    if (!document.getElementById('drawer')!.contains(active) || active.matches(':disabled')) {
      (document.getElementById('feedback') ?? document.getElementById('drawer-title')!).focus();
    }
  }, [sync, confirm, busy, online]);

  const status = pending ? (confirm!.busy.slice(0,-1)+'，完成前無法關閉此視窗。')
    : !online ? '目前離線：恢復連線後才能執行。' : sync === 'failed' ? failedCheck
    : sync === 'loading' ? '正在確認最新狀態，完成後才能執行。'
    : checkFailed ? '無法確認目前操作身分，操作尚未送出，請稍後再試。' : '';
  // The confirmation outlived a reconnect: its status line hides, so focus returns to 取消, never the primary button.
  useLayoutEffect(() => {
    if (!status && document.activeElement!.id === 'confirm-status') document.querySelector<HTMLElement>('#confirm [data-cancel]')!.focus();
  }, [status]);

  async function send(a: Action) {
    if (!navigator.onLine) {
      cancel();
      locked.current = true;
      setSync('failed');
      show({tone:'warn',title:'目前離線，撤銷未送出',text:'恢復連線後畫面會先重新整理，請依最新狀態再操作。'});
      return;
    }
    if (!canAct()) return;
    setCheckFailed(false);
    posting.current = true;
    const status = document.getElementById('confirm-status')!;
    status.hidden = false;
    status.focus();
    setPending(true);
    const result = await api.request<Result>(a.url);
    if (!result) return;
    posting.current = false;
    setPending(false);
    if (result.submitted === false) {
      if (locked.current || !navigator.onLine) {
        cancel();
        locked.current = true;
        show({tone:'warn', title:navigator.onLine ? '連線曾中斷，操作尚未送出' : '目前離線，操作尚未送出',
          text:'請待資料重新整理後，依最新狀態重新確認。'});
        if (navigator.onLine) void load(false,true);
        else setSync('failed');
      } else {
        setCheckFailed(true);
      }
      return;
    }
    cancel();
    const message = outcomeOf(a,result);
    show(message);
    locked.current = true;
    if (message.unsure || !navigator.onLine) setSync('failed');
    else void load(false);
  }

  // The requested resource type, never a response field, tells a user from a household (extra fields are allowed).
  const isUser = view === 'users';
  const noun = isUser ? '使用者' : '家庭';
  const title = data ? (isUser ? (data as UserDetail).displayName : (data as HouseholdDetail).name)
    : data === null ? '找不到此'+noun : sync === 'failed' ? '無法載入詳情' : '載入中…';
  const note = !online ? '離線中，支援動作暫停。' : sync === 'loading' ? '正在確認最新資料，完成前支援動作暫停。'
    : sync === 'failed' ? '資料尚未重新整理，支援動作暫停。' : '';
  const retry = <button className="admin-btn admin-btn-secondary" disabled={!online || sync === 'loading'} onClick={() => { if (navigator.onLine) void load(false); }}>
    {feedback?.unsure ? '重新整理狀態' : '重新整理'}</button>;
  return <>
    <Modal id="drawer" close={dismiss} restore={'[data-id="'+CSS.escape(id)+'"]'}>
      <div className="admin-drawer-head"><div className="admin-drawer-title">
        <h2 id="drawer-title" tabIndex={-1}>{title}</h2>
        {data && <p>{noun}詳情 · {isUser ? (data as UserDetail).email : (data as HouseholdDetail).members.length+' 位成員'}</p>}</div>
        <button className="admin-iconbtn" aria-label="關閉詳情" disabled={pending} onClick={dismiss}>{icon('x')}</button></div>
      <div className="admin-drawer-body">
        {sync === 'failed' && !feedback && <div id="sync-banner" className="admin-banner admin-banner-warn" role="status">
          {icon('alert')}<div className="admin-banner-text"><strong>資料未能重新整理</strong>尚未取得最新資料，為避免依舊資料操作，支援動作仍暫停。請重新整理後再試。</div>{retry}</div>}
        {feedback && <div id="feedback" tabIndex={-1} className={'admin-banner admin-banner-'+feedback.tone}
          role={feedback.tone === 'error' ? 'alert' : 'status'}>
          {icon(({ok:'check',info:'info',warn:'alert',error:'alert'} as const)[feedback.tone])}
          <div className="admin-banner-text"><strong>{feedback.title}</strong>{feedback.text}
            {sync === 'ok' ? feedback.synced : <span className="admin-feedback-note">
              {sync === 'loading' ? '正在重新整理畫面…' : feedback.failNote}</span>}
            {!online && <span className="admin-feedback-note">離線中：恢復連線後會先自動重新整理狀態。</span>}</div>
          {sync === 'failed' && retry}
          <button className="admin-iconbtn" aria-label="關閉提示" onClick={() => { show(undefined); titleFocus(); }}>{icon('x')}</button>
        </div>}
        {data ? <Details view={view} data={data} locked={!canAct()} note={note} ask={a => {
          if (canAct()) { show(undefined); setCheckFailed(false); ask(a); }
        }}/> : data === null ? <div className="admin-empty">{icon('alert')}<strong>{title}</strong>
          <p>可能已被刪除。清單已重新整理。</p><button className="admin-btn admin-btn-secondary" onClick={dismiss}>關閉</button>
        </div> : sync === 'loading' && <Skeleton count={7}/>}
      </div>
    </Modal>
    {confirm && <Modal id="confirm" close={cancel} restore={'[data-action="'+CSS.escape(confirm.id)+'"]'}>
      <div className="admin-confirm-body"><h2 id="confirm-title">{confirm.title}</h2><p id="confirm-desc">{confirm.desc}</p>
        <div className="admin-confirm-target" id="confirm-target"><strong>{confirm.target[0]}</strong><span>{confirm.target[1]}</span></div>
        <p id="confirm-status" className="admin-confirm-status" role="status" data-pending={pending} tabIndex={-1} hidden={!status}>{status}</p>
        <div className="admin-confirm-actions"><button data-cancel className="admin-btn admin-btn-secondary" disabled={pending} onClick={cancel}>取消</button>
          <button className="admin-btn admin-btn-danger" disabled={!canAct()} aria-busy={pending} onClick={() => void send(confirm)}>
            {pending ? <><span className="admin-spinner"/>{confirm.busy}</> : confirm.cta}</button></div>
      </div>
    </Modal>}
  </>;
}
