import { useLayoutEffect, useRef, useState } from 'react';
import { CaptureConfirm, type CaptureHost, type Progress } from './CaptureConfirm';
import type { PartialInfo } from './CapturePartial';
import { CaptureFrame } from './CaptureFrame';
import { CaptureOptions, Recorder, StateCard, WorkProgress, type Card } from './CaptureMedia';
import { aiBlock, currentQuota, limit, spent, switchMessage, type Availability, type CaptureResult } from './captureDraft';
import { localDate } from './food';
import { ListRequestError } from './listRequest';
import { useSheetLock } from './offline';
import { preparePhotoJpeg, readQrImageData } from './photoPrep';
import { readInvoiceQr } from './qrDecode';
import { getRecognitionStatus, recognizeMedia, RecognitionApiError, suggestQrItems,
  type QrItemInput, type RecognitionResponse, type RecognizedItem } from './recognitionApi';
import { icons } from './ui';
import { createVoiceRecorder, type VoiceRecorderError } from './voiceRecorder';

type Phase = 'choose' | 'ready' | 'recording' | 'qr' | 'ai' | Card;
type Media = {
  manualAI?: boolean; file?: Blob; items?: QrItemInput[]; jpeg?: Blob; wav?: ArrayBuffer;
  /** The QR codes recorded only some of the invoice's lines (#99): never sent to AI without the family asking. */
  partial?: PartialInfo;
};
type Props = {
  host: CaptureHost; householdName: string; manual: () => void;
  status: Availability; cache: (status: Availability) => void;
};

export function CaptureSheet({ host, householdName, manual, status, cache }: Props) {
  const { lists, guard, close } = host;
  const [home] = useState({ id: lists.scope.householdId!, name: householdName, user: lists.owner?.userId, refused: lists.refused });
  const [phase, setPhase] = useState<Phase>('choose');
  const [voice, setVoice] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [repeated, setRepeated] = useState(false);
  const [result, setResult] = useState<CaptureResult>();
  const [partial, setPartial] = useState<PartialInfo>();
  // The original photo of a partial list, kept for "用 AI 看這張照片補充" until it is used or the sheet closes.
  const kept = useRef<Blob | undefined>(undefined);
  // The photo carries an invoice QR code that could not be decoded (#99): the wording changes, not the flow.
  const seen = useRef(false);
  const progress = useRef<Progress>({ done: 0, left: 0, uncertain: false });
  const lock = useSheetLock();
  const online = useRef(!lock.readOnly);
  online.current = !lock.readOnly;
  const input = useRef<HTMLInputElement>(null);
  const recorder = useRef<ReturnType<typeof createVoiceRecorder> | undefined>(undefined);
  const media = useRef<Media>({});
  const work = useRef<AbortController | undefined>(undefined);
  const availability = useRef(status);
  const statusRequest = useRef<AbortController | undefined>(undefined);
  const loaded = useRef<Promise<void> | undefined>(undefined);
  // A status request still in flight when a recognition result brought a newer count: it only fills in aiAvailable.
  const superseded = useRef<AbortController | undefined>(undefined);

  // A newer count from any recognition result or error (#99): a status request still in flight only fills in aiAvailable.
  function remember(next: Availability) {
    if (next.quota && next.quota !== availability.current.quota) superseded.current = statusRequest.current;
    availability.current = next;
    cache(next);
  }

  function clearMedia() {
    recorder.current?.cancel();
    recorder.current = undefined;
    work.current?.abort();
    media.current = {};
    setRepeated(false);
  }

  function reset() {
    clearMedia();
    statusRequest.current!.abort();
    setResult(undefined);
    kept.current = undefined;
    guard.current = Boolean;
  }

  function forbidden() {
    reset();
    remember({});
    setPhase('forbidden');
  }

  function denied(error: unknown) {
    if (!(error instanceof RecognitionApiError || error instanceof ListRequestError)) return false;
    if (error.status === 401) { reset(); remember({}); close(); return true; }
    if (error.status !== 403) return false;
    forbidden();
    lists.refuse(home.id);
    return true;
  }

  function refreshStatus() {
    statusRequest.current?.abort();
    const request = new AbortController();
    statusRequest.current = request;
    loaded.current = getRecognitionStatus(home.id, request.signal).then(next => {
      remember(superseded.current === request ? { ...availability.current, aiAvailable: next.aiAvailable } : next);
    }, error => {
      if (!request.signal.aborted && !denied(error) && superseded.current !== request) remember({});
    });
  }

  // Offline, a status request would only fail and wipe the cached count; it is read again on reconnect instead.
  function recount() {
    if (online.current) refreshStatus();
  }

  useLayoutEffect(() => {
    guard.current = Boolean;
    refreshStatus();
    return () => {
      statusRequest.current!.abort();
      clearMedia();
      guard.current = Boolean;
    };
  }, []);

  const changed = lists.scope.householdId !== home.id || lists.owner?.userId !== home.user;
  useLayoutEffect(() => {
    if (changed) {
      const { done, left, uncertain } = progress.current;
      const message = switchMessage(home.name, done, left, uncertain, !!result);
      if (message && lists.owner?.userId === home.user) lists.setToast({ message, duration: 6000 });
      reset();
      close();
    } else if (lists.refused !== home.refused) forbidden();
  }, [changed, lists.refused]);

  // The reset time already read again once: a device clock ahead of the server would otherwise get the same past time back and ask forever (#99).
  const rechecked = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (changed || !status.quota) return;
    const { resetsAt } = status.quota;
    const delay = Date.parse(resetsAt) - Date.now();
    if (Number.isNaN(delay)) return;
    const expire = () => {
      remember({ ...availability.current, quota: undefined });
      setPhase(current => current === 'limit' ? 'choose' : current);
      if (rechecked.current === resetsAt) return;
      rechecked.current = resetsAt;
      recount();
    };
    // A count whose reset has already passed is stale now, not later: lift the limit and read it again at once (#99).
    if (delay <= 0) return expire();
    const timer = setTimeout(expire, delay);
    return () => clearTimeout(timer);
  }, [changed, status.quota, lock.readOnly]);

  function show(next: Phase) {
    clearMedia();
    setPhase(next);
    setVoice(next === 'ready');
  }
  const choose = () => show('choose');
  // A cancelled AI request may already have been counted by the server: read the count again (#99).
  const cancel = () => {
    const spending = phase === 'ai';
    choose();
    if (spending) recount();
  };
  const ready = () => show('ready');
  const exit = () => { reset(); close(); };
  const photo = () => input.current!.click();

  const working = phase === 'qr' || phase === 'ai';
  const recording = phase === 'recording';
  const asking = phase === 'permission';
  // An AI request stopped by a dropped connection may already have been counted: read the count again on reconnect (#99).
  const lost = useRef(false);
  useLayoutEffect(() => {
    if (!lock.readOnly) {
      if (lost.current) recount();
      lost.current = false;
    } else if (result) return;
    else if (recording || asking) {
      clearMedia();
      setPhase('disconnected');
    } else if (working) {
      lost.current = phase === 'ai';
      work.current!.abort();
      setPhase('fail');
    }
  }, [lock.readOnly]);

  function present(list: CaptureResult, info: PartialInfo | undefined, file: Blob | undefined) {
    clearMedia();
    setPhase('choose');
    setResult(list);
    setPartial(info);
    kept.current = file;
  }

  function finish(response: RecognitionResponse) {
    const { partial: info, file } = media.current;
    remember({ ...availability.current, quota: response.quota });
    if (response.items.length) present(response, info, info && file);
    else {
      clearMedia();
      setPhase(seen.current ? 'emptyQr' : 'empty');
    }
  }

  // Suggestions were refused for a partial list (#99 §2.1): show what the codes read, with no suggestions, and no AI.
  function showLocal({ items, partial: info, file }: Media) {
    const list: CaptureResult = { source: 'qr', date: localDate(), warnings: [], items: items!.map(({ name, quantity, unit }): RecognizedItem => ({
      name, quantity, unit, location: 'fridge', category: 'other', expiresAt: null,
      quantityDefaulted: false, locationSource: 'suggested', suggestionSource: 'none',
    })) };
    const quota = currentQuota(availability.current);
    if (quota) list.quota = quota;
    present(list, { ...info!, noSuggest: true }, file);
  }

  async function recognize(useAI: boolean) {
    const current = media.current;
    if (phase === 'loader' && useAI) current.manualAI = true;
    const controller = new AbortController();
    work.current = controller;
    const signal = controller.signal;
    const audio = current.wav;
    setPhase(useAI ? 'ai' : 'qr');
    try {
      if (!useAI) {
        if (!current.items) {
          const pixels = await readQrImageData(current.file!);
          signal.throwIfAborted();
          const read = await readInvoiceQr(pixels);
          signal.throwIfAborted();
          seen.current = read.status === 'unreadable' && read.seen;
          if (read.status === 'loader_failed') { setPhase('loader'); return; }
          if (read.status === 'ok' || read.status === 'partial') current.items = read.items;
          if (read.status === 'partial') current.partial = { recorded: read.recorded, total: read.total, excluded: read.excluded };
        }
        if (current.items) {
          try {
            const response = await suggestQrItems(home.id, current.items, signal);
            signal.throwIfAborted();
            finish(response);
            return;
          } catch (error) {
            if (!(error instanceof RecognitionApiError && error.status === 422 && error.code === 'qr_unreadable')) throw error;
            if (current.partial) { showLocal(current); return; }
          }
        }
      }
      await loaded.current;
      signal.throwIfAborted();
      const block = aiBlock(availability.current);
      if (block) { setPhase(block === limit ? 'limit' : 'noai'); clearMedia(); return; }
      setPhase('ai');
      if (!audio) current.jpeg ??= await preparePhotoJpeg(current.file!);
      signal.throwIfAborted();
      const response = await recognizeMedia(home.id, audio ?? current.jpeg!, audio ? 'audio/wav' : 'image/jpeg', signal);
      signal.throwIfAborted();
      finish(response);
    } catch (error) {
      if (signal.aborted || denied(error)) return;
      if (!(error instanceof RecognitionApiError) || [400,413,415].includes(error.status)) {
        clearMedia();
        setPhase('bad');
        return;
      }
      if (error.quota) remember({ ...availability.current, quota: error.quota });
      if (current.items && !current.jpeg) { setPhase('fail'); return; }
      // The server counts a use before calling the AI and its failure carries no quota: read it again (#99).
      if (spent(error)) recount();
      switch (error.code) {
        case 'daily_limit_reached': setPhase('limit'); clearMedia(); break;
        case 'ai_unavailable': remember({ ...availability.current, aiAvailable: false }); setPhase('noai'); clearMedia(); break;
        case 'recognition_busy': setPhase('busy'); break;
        case 'recognition_in_progress': setPhase('progress'); break;
        default: setPhase('fail');
      }
    }
  }

  async function start() {
    clearMedia();
    seen.current = false;
    setPhase('permission');
    const session = createVoiceRecorder(value => { setSeconds(value); setPhase('recording'); });
    recorder.current = session;
    try {
      const wav = await session.start();
      if (!wav) return;
      media.current = { wav };
      void recognize(true);
    } catch (error) {
      const code = (error as VoiceRecorderError).code;
      if (code === 'NotAllowedError') {
        setRepeated(phase === 'denied');
        setPhase('denied');
      } else setPhase(code === 'no_sound' ? 'silent' : 'missing');
    }
  }

  // A slow status response may arrive after the user has already chosen voice.
  useLayoutEffect(() => {
    const block = aiBlock(status);
    if (block && (phase === 'ready' || asking || recording)) {
      clearMedia();
      setPhase(block === limit ? 'limit' : 'noai');
    }
  }, [status, phase]);

  function retry() {
    if (phase === 'denied') void start();
    else void recognize(voice || !!media.current.manualAI || !!media.current.jpeg);
  }

  if (changed) return null;
  if (result) return <CaptureConfirm result={result} progress={progress} host={host} denied={denied} partial={partial}
    photo={kept} availability={availability} remember={remember} refresh={recount} />;
  const choosing = phase === 'choose';
  const general = choosing || phase === 'forbidden';
  const offline = choosing ? '目前離線。連線後才能拍照或錄音辨識。可以先手動填寫，連線後再加入。'
    : phase === 'ready' ? '需要網路。連線後再按「按一下開始說」。' : '需要網路';
  const actions = { lock, status, photo, ready };
  const footer = choosing ? <button type="button" className="btn secondary" onClick={manual}>{icons.back}改用手動新增</button>
    : working ? <button type="button" className="btn ghost" onClick={cancel}>取消辨識</button>
    : recording ? <button type="button" className="btn ghost" onClick={ready}>取消，不送出</button>
    : (phase === 'ready' || asking) && <button type="button" className="btn ghost" onClick={choose}>取消</button>;
  return <CaptureFrame phase={phase} title={general ? '拍照／用說的入庫' : voice ? '用說的' : '拍發票／收據'}
    subtitle={choosing ? '辨識後會先給你確認，按「全部入庫」才會存' : undefined}
    close={exit} back={general || working || recording ? undefined : choose}
    foot={<>{lock.readOnly && <p className="sheet-offline-note" id={lock.describedBy} role="status">{!lock.silent && offline}</p>}
      {footer && <div className="sheet-foot-actions">{footer}</div>}</>}>
    <input hidden type="file" accept="image/*" ref={input} onChange={e => {
      const file = e.target.files![0];
      e.target.value = '';
      choose();
      if (!file || lock.block()) return;
      media.current = { file };
      void recognize(false);
    }} />
    {choosing ? <CaptureOptions {...actions} />
      : working ? <WorkProgress file={media.current.file} seconds={seconds} qr={phase === 'qr'} manualAI={media.current.manualAI} qrSeen={seen.current} />
      : recording || phase === 'ready' ? <Recorder recording={recording} lock={lock} seconds={seconds}
        press={() => { if (recording) void recorder.current!.stop(); else void start(); }} />
      : <StateCard {...actions} kind={phase} voice={voice} seen={seen.current} repeated={repeated} manual={manual} retry={retry}
        ai={() => void recognize(true)} close={exit} />}
  </CaptureFrame>;
}
