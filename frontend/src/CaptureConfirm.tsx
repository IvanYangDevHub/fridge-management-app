import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { CaptureItem } from './CaptureItem';
import { CapturePartial, revealRange, type Outcome, type PartialInfo, type SupplementKind } from './CapturePartial';
import { aiBlock, captureRow, currentQuota, invalid, limit, manualRow, mergeSupplement, nextBatch, spent, unavailable,
  type Availability, type Batch, type CaptureResult } from './captureDraft';
import { lockProps, useSheetLock } from './offline';
import { preparePhotoJpeg } from './photoPrep';
import { recognizeMedia, RecognitionApiError, saveInventoryBatch } from './recognitionApi';
import { inventoryChange } from './transferDraft';
import type { TransferHost } from './TransferSheet';
import { icons } from './ui';
import { CaptureFrame } from './CaptureFrame';

export type CaptureHost = Pick<TransferHost, 'lists' | 'guard' | 'close' | 'showInventory'>;
export type Progress = { done: number; left: number; uncertain: boolean };
type SaveState = 'ready' | 'sending' | 'failed' | 'unknown' | 'conflict';

const afterLock = '清單維持原樣，可以手動加一項，或直接入庫。';
const unreadablePhoto: Outcome = { tone: 'error', icon: 'alert', main: '這張照片無法讀取，請重拍。清單維持原樣。' };

export function CaptureConfirm({ result, host, progress, denied, partial, photo, availability, remember, refresh }: {
  result: CaptureResult; host: CaptureHost; progress: RefObject<Progress>; denied: (error: unknown) => boolean;
  /** Set when the QR codes recorded only some of the invoice's lines (#99). */
  partial?: PartialInfo; photo: RefObject<Blob | undefined>;
  availability: RefObject<Availability>; remember: (next: Availability) => void;
  /** Reads the AI status again when online. */
  refresh: () => void;
}) {
  const { date, source } = result;
  const { lists, close, showInventory, guard } = host;
  const householdId = lists.scope.householdId!;
  const lock = useSheetLock();
  const [rows, setRows] = useState(() => result.items.map((item, id) => captureRow(item, id, date, source)));
  const [state, setState] = useState<SaveState>('ready');
  const [validate, setValidate] = useState(false);
  const [rejected, setRejected] = useState<number>();
  const [discard, setDiscard] = useState(false);
  const [done, setDone] = useState(0);
  const previous = useRef<Batch>(undefined);
  // The row IDs behind `previous`. Deleted rows never go into a batch, so they stay restorable until the sheet closes.
  const sent = useRef<number[]>([]);
  const sending = useRef<AbortController | null>(null);
  const focus = useRef('');
  const reveal = useRef(false);
  // Supplements (#99 §4.2): one at a time; the list stays editable and is only ever appended to.
  const [job, setJob] = useState<SupplementKind>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [addedTotal, setAddedTotal] = useState(0);
  const [photoUsed, setPhotoUsed] = useState(false);
  const [live, setLive] = useState('');
  const running = useRef<AbortController | null>(null);
  const retained = useRef<Blob | undefined>(undefined);
  const nextId = useRef(result.items.length);
  const latest = useRef(rows);
  latest.current = rows;
  const discarding = useRef(discard);
  discarding.current = discard;
  const ended = useRef(false);
  const lost = useRef(false);
  const announce = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saving = state === 'sending';
  const unknown = state === 'unknown';
  const conflict = state === 'conflict';
  const active = rows.filter(row => row.checked);
  const count = active.length;
  const errors = validate && active.filter(invalid).length;
  const frozen = unknown ? sent.current : [];
  const origin = partial ? rows.some(row => row.origin === 'ai') ? '發票 QR 碼與 AI 補充' : '發票 QR 碼（不完整）'
    : { qr: '發票 QR 碼', image: '照片', voice: '你說的話' }[source];

  function hold() {
    if (saving) return true;
    if (conflict) return false;
    if (discard) document.getElementById('cap-stay')!.focus();
    else { focus.current = '#cap-stay'; setDiscard(true); }
    return true;
  }

  useLayoutEffect(() => {
    if (partial) announce.current = setTimeout(() => setLive(`QR 碼只記錄了部分品項，還有 ${partial.total - partial.recorded} 項沒有讀到。`), 400);
    return () => {
      clearTimeout(announce.current);
      sending.current?.abort();
      running.current?.abort();
    };
  }, []);
  useLayoutEffect(() => {
    guard.current = hold;
    if (!saving) progress.current = { done, left: count, uncertain: unknown };
    if (focus.current) {
      const target = document.querySelector<HTMLElement>(focus.current)!;
      focus.current = '';
      if (reveal.current) {
        // Focus alone only reveals the target itself; the sentence above it must show too (#99 §8).
        reveal.current = false;
        target.focus({ preventScroll: true });
        // A new row's heading shows down to its name field, the heading first when both do not fit (#100 A10).
        if (target.matches('.cap-name')) revealRange(target, target.closest('li')!.querySelector<HTMLElement>('input.field')!);
        else revealRange(target.closest<HTMLElement>('.cap-partial-work') ?? target, target);
      } else target.focus();
    }
  });

  // A supplement stops as soon as the connection drops; whether it was counted is only known to the server.
  useLayoutEffect(() => {
    if (lock.readOnly && running.current) {
      running.current.abort();
      lost.current = true;
      end({ tone: 'error', icon: 'wifiOff', main: '網路斷了，補充已停止，清單維持原樣。', retry: job });
    } else if (!lock.readOnly && lost.current) {
      lost.current = false;
      refresh();
    }
  }, [lock.readOnly]);

  function end(next: Outcome) {
    running.current = null;
    if (!next.retry) retained.current = undefined;
    setJob(undefined);
    setOutcome(next);
    setLive('');
    // While "放棄並關閉" is on screen, focus stays on it; "留下" moves it to the result instead.
    if (discarding.current) ended.current = true;
    else { focus.current = '#cap-partial-msg'; reveal.current = true; }
  }

  async function supplement(kind: SupplementKind, blob: Blob) {
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    retained.current = kind === 'photo' ? blob : undefined;
    ended.current = false;
    clearTimeout(announce.current);
    setJob(kind);
    setOutcome(undefined);
    setLive(kind === 'same' ? 'AI 正在看剛才的照片，請稍候。' : 'AI 正在讀交易明細，請稍候。');
    focus.current = '#cap-partial-cancel';
    reveal.current = true;
    try {
      const jpeg = await preparePhotoJpeg(blob);
      signal.throwIfAborted();
      // AI may have become unavailable, or the day's uses run out, while the photo was being prepared.
      if (aiBlocked()) return;
      const response = await recognizeMedia(householdId, jpeg, 'image/jpeg', signal);
      signal.throwIfAborted();
      remember({ ...availability.current, quota: response.quota });
      const first = nextId.current;
      nextId.current += response.items.length;
      const { added, skipped } = mergeSupplement(latest.current, response.items, date, first);
      // Merge into the rows as they are now: edits made while waiting stay.
      setRows(current => mergeSupplement(current, response.items, date, first).rows);
      if (added) {
        setAddedTotal(total => total + added);
        if (kind === 'same') { setPhotoUsed(true); photo.current = undefined; }
        end({ tone: 'ok', icon: 'check', main: `已補上 ${added} 項，加在清單最後，標有「AI 補充」。`,
          more: skipped ? `有 ${skipped} 項和清單上的品名相同，沒有重複加入。` : undefined });
      } else end({ tone: 'info', icon: 'alert', main: skipped ? `AI 讀到的 ${skipped} 項都已經在清單上，沒有新增。清單維持原樣。`
        : kind === 'same' ? 'AI 沒有從這張照片讀到其他品項，清單維持原樣。可以補拍交易明細，或手動加一項。'
        : '這張照片沒有讀到品項，清單維持原樣。請拍列有商品名稱的交易明細，字要清楚。' });
    } catch (error) {
      if (signal.aborted || denied(error)) return;
      if (!(error instanceof RecognitionApiError) || [400,413,415].includes(error.status)) { end(unreadablePhoto); return; }
      if (error.quota) remember({ ...availability.current, quota: error.quota });
      // The server counts a use before calling the AI and its failure carries no quota: read it again (#99).
      if (spent(error)) refresh();
      if (error.code === 'daily_limit_reached') end({ tone: 'error', icon: 'clock', main: limit, more: afterLock });
      else if (error.code === 'ai_unavailable') {
        remember({ ...availability.current, aiAvailable: false });
        end({ tone: 'error', icon: 'alert', main: unavailable, more: afterLock });
      } else end({ tone: 'error', icon: 'alert', retry: kind, main: error.code === 'recognition_busy' ? '現在辨識的人比較多，請等一下再試。清單維持原樣。'
        : error.code === 'recognition_in_progress' ? '家人正在辨識，請等一下再試。清單維持原樣。' : '補充沒有成功，清單維持原樣。可以再試一次。' });
    }
  }

  function aiBlocked() {
    const block = aiBlock(availability.current);
    if (block === limit) end({ tone: 'error', icon: 'clock', main: limit, more: afterLock });
    else if (block) end({ tone: 'error', icon: 'alert', main: unavailable, more: afterLock });
    return !!block;
  }

  function picked(file?: File) {
    // An old picker may report late, after another supplement already started.
    if (running.current) return;
    if (!file || lock.block()) { document.getElementById('cap-partial-photo')!.focus(); return; }
    // AI may have become unavailable, or the day's uses run out, while the picker was open.
    if (aiBlocked()) return;
    if (!file.size) end(unreadablePhoto);
    else void supplement('photo', file);
  }

  function stopSupplement() {
    running.current!.abort();
    end({ tone: 'info', icon: 'alert', main: '已取消補充，清單維持原樣。照片已經送出時，這次仍可能計 1 次。' });
    refresh();
  }

  function addManual() {
    const id = nextId.current++;
    // The new row opens on its heading, not in its name field: the keyboard waits for the person (#100 A10).
    focus.current = '.cap-list > li:last-child .cap-name';
    reveal.current = true;
    setRows(current => [...current, manualRow(id)]);
  }

  // Between batches the next one has never been attempted. While a write is
  // in flight only the server knows whether it committed, even after abort.
  useLayoutEffect(() => {
    if (!lock.readOnly || !sending.current || !progress.current.left) return;
    sending.current.abort();
    sending.current = null;
    focus.current = '#cap-error';
    if (previous.current) {
      previous.current.uncertain = true;
      setState('unknown');
    } else setState('failed');
  }, [lock.readOnly]);

  async function save() {
    if (sending.current || lock.block()) return;
    if (!unknown && active.some(invalid)) {
      focus.current = '.cap-list [aria-invalid=true]';
      setRows(rows.map(row => invalid(row) ? { ...row, editing: true } : row));
      setValidate(true);
      return;
    }
    const controller = new AbortController();
    sending.current = controller;
    setState('sending');
    setRejected(undefined);
    focus.current = '.capture-sheet h2';
    let remaining = active;
    let total = done;
    const token = lists.inventory.token();
    while (remaining.length) {
      // An uncertain batch is resent as it was; its rows are still the ones in `sent`.
      if (!previous.current?.uncertain) sent.current = remaining.slice(0, 50).map(row => row.id);
      const batch = nextBatch(remaining, previous.current);
      previous.current = batch;
      progress.current = { done: total, left: remaining.length, uncertain: true };
      let response;
      try {
        response = await saveInventoryBatch(householdId, batch.requestId, batch.items, controller.signal);
        controller.signal.throwIfAborted();
      } catch (error) {
        if (controller.signal.aborted || denied(error)) return;
        sending.current = null;
        focus.current = '#cap-error';
        if (error instanceof RecognitionApiError && error.status >= 400 && error.status < 500 &&
          (!batch.uncertain || (error.status === 409 && error.code === 'request_conflict'))) {
          batch.uncertain = false;
          setState(error.status === 409 ? 'conflict' : 'failed');
          if (error.index !== undefined) setRejected(sent.current[error.index]);
        } else {
          batch.uncertain = true;
          setState('unknown');
        }
        return;
      }
      previous.current = undefined;
      total += batch.items.length;
      const stored = new Set(sent.current);
      remaining = remaining.filter(row => !stored.has(row.id));
      setDone(total);
      setRows(current => current.filter(row => !stored.has(row.id)));
      progress.current = { done: total, left: remaining.length, uncertain: false };
      await lists.inventory.apply(inventoryChange(response.createdInventoryItems, token, token.readSeq), token, Date.now() + 8000);
      if (controller.signal.aborted) return;
      // Confirm only the uncertain batch. The rest may have been edited since the first attempt.
      if (unknown && remaining.length) {
        sending.current = null;
        setState('ready');
        return;
      }
    }
    lists.setToast({ message: `已加入 ${total} 項`, duration: 6000,
      link: <button type="button" className="toast-action" onClick={showInventory}>查看</button> });
    close();
  }

  const leave = unknown ? done ? `已加入 ${done} 項。另外 ${count} 項的結果還無法確認，關閉後請先到「庫存」查看，避免重複加入。`
    : '上次入庫的結果還無法確認，可能已經存進庫存。關閉後請先到「庫存」查看，避免重複加入。'
    : done ? `已加入的 ${done} 項會留在庫存。剩下 ${count} 項還沒入庫，關閉就會放棄。`
    : `清單還沒入庫，關閉就會放棄，這 ${count} 項都不會存。`;
  const retry = `再送剩下的 ${count} 項`;
  const action = unknown ? '確認入庫結果' : done && count ? retry : `全部入庫（${count} 項）`;
  const message = saving ? '正在入庫，請稍候…' : job ? '正在補充品項，完成或取消後才能入庫。' : !count ? '清單是空的。至少要有 1 項才能入庫。'
    : errors ? `有 ${errors} 項需要修正，已標在清單上。` : unknown ? '清單已鎖定，只能確認剛才的入庫結果。' : '保存期限僅供建議，請依包裝確認。';
  const offline = unknown ? '需要網路。連線後再按「確認入庫結果」；不會自動送出。'
    : `需要網路。清單會先留在這個畫面，連線後再按「${done ? retry : '全部入庫'}」；不會自動送出。`;
  return <CaptureFrame title="確認要入庫的食材" subtitle={`共 ${count} 項 · 來自${origin}`} saving={saving}
    close={() => { if (!hold()) close(); }} foot={<>
      {lock.readOnly && <p className="sheet-offline-note" role="status" id={lock.describedBy}>{!lock.silent && offline}</p>}
      {conflict ? <button type="button" className="btn secondary block" onClick={() => close()}>關閉</button>
        : discard ? <div className="sheet-confirm" role="alert"><p>{leave}</p><div className="sheet-foot-actions">
          <button type="button" className={unknown ? 'btn secondary' : 'btn danger'} onClick={() => close(unknown ? showInventory : undefined)}>
            {unknown ? '關閉並查看庫存' : done ? '放棄剩下的並關閉' : '放棄並關閉'}</button>
          <button type="button" id="cap-stay" className="btn primary" onClick={() => {
            reveal.current = !!job || ended.current;
            focus.current = job ? '#cap-partial-cancel' : ended.current ? '#cap-partial-msg' : count ? '#cap-submit' : '.capture-sheet h2';
            ended.current = false;
            setDiscard(false);
          }}>留下</button>
        </div></div> : <>
          <p className={errors ? 'transfer-foot-msg is-error' : 'transfer-foot-msg'} role={errors ? 'alert' : 'status'} id="cap-foot-msg">{message}</p>
          <div className="sheet-foot-actions">
            <button type="button" className="btn ghost" disabled={saving} onClick={hold}>{count ? '取消' : '關閉'}</button>
            <button type="button" className="btn primary" id="cap-submit" {...lockProps(lock, saving || !count || !!job, false, 'cap-foot-msg')} onClick={save}>
              {saving ? <><span className="spinner" aria-hidden="true" />入庫中…</> : <>{unknown || done ? icons.refresh : icons.check}{action}</>}
            </button>
          </div>
        </>}
    </>}>
    {unknown && <div className="transfer-notice" id="cap-error" role="alert" tabIndex={-1}>
      <strong>{icons.alert}無法確認是否已入庫</strong>
      {done > 0 && <p>已加入 {done} 項，還有 {count} 項沒有完成</p>}
      <p>網路中斷或伺服器沒有回應。為了避免重複加入，清單先鎖住不能修改。</p>
      <p>請按「確認入庫結果」，會用同一份清單再問一次；已經存過的不會再新增。</p>
    </div>}
    {(state === 'failed' || conflict) && <div className="sheet-error" id="cap-error" role="alert" tabIndex={-1}>
      {conflict ? <strong>這份清單剛才送出的內容不一樣，請關閉後到庫存查看</strong>
        : done ? <><strong>已加入 {done} 項，還有 {count} 項沒有完成</strong><p>已加入的不會再送一次。請按「{retry}」。</p></>
        : <><strong>沒有入庫成功，請再試一次。</strong><p>清單和你的修改都還在，沒有任何一項被存進庫存。</p></>}
    </div>}
    {partial && (state === 'ready' || state === 'failed') && !done && <CapturePartial info={partial} addedTotal={addedTotal}
      outcome={outcome} working={job} showSame={!photoUsed && outcome?.retry !== 'same'} lock={lock}
      block={aiBlock(availability.current)} quota={currentQuota(availability.current)}
      retry={() => void supplement(outcome!.retry!, outcome!.retry === 'same' ? photo.current! : retained.current!)}
      same={() => void supplement('same', photo.current!)} manual={addManual} cancel={stopSupplement} picked={picked} />}
    {!conflict && <div className="cap-summary"><p>{unknown ? count > frozen.length ? '結果未確認的這一批已鎖定，其他項目仍可修改或刪除。' : '清單已鎖定，確認入庫結果前不能修改或刪除。' : '請看一下每一項，不對的按「修改」，不要的按「刪除」。'}</p></div>}
    {source !== 'voice' && !unknown && !conflict && <p className="cap-tip">{icons.bulb}<span>發票上的衛生紙、清潔用品等日用品，請按「刪除」，不要入庫。</span></p>}
    <fieldset className="cap-lock" disabled={saving}><legend className="sr-only">要入庫的食材</legend>
      <ul className="cap-list">
        {done > 0 && <li className="cap-done-group">{icons.check}<span>已加入庫存的 {done} 項（已完成，不能再修改）</span></li>}
        {rows.map(row => <CaptureItem key={row.id} row={row} householdId={householdId} date={date} denied={denied}
          locked={saving || conflict || frozen.includes(row.id)} validate={validate} rejected={row.id === rejected}
          change={transform => setRows(current => current.map(item => item.id === row.id ? transform(item) : item))} />)}
      </ul>
    </fieldset>
    {partial && <p className="sr-only" role="status" id="cap-live">{live}</p>}
  </CaptureFrame>;
}
