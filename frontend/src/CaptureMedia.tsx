import { useLayoutEffect, useRef } from 'react';
import { aiBlock, currentQuota, limit, unavailable, type Availability } from './captureDraft';
import { lockProps, type WriteLock } from './offline';
import { icons } from './ui';
import { isVoiceRecordingSupported } from './voiceRecorder';

type Actions = {
  lock: WriteLock; status: Availability; photo: () => void; ready: () => void;
};

export function CaptureOptions({ lock, status, photo, ready }: Actions) {
  const quota = currentQuota(status);
  const block = aiBlock(status);
  const voice = block || (!isVoiceRecordingSupported() && '這個瀏覽器不能錄音，可以改拍發票或手動新增。');
  const qr = block === limit ? '今天只能讀電子發票 QR 碼；讀不到時需要明天再用。' : block && '目前只能讀電子發票 QR 碼。';
  function option(id: 'voice' | 'photo', label: string, sub: string, press: () => void) {
    const mic = id === 'voice';
    const note = lock.readOnly ? '需要網路' : mic ? voice : qr;
    const disabled = mic && !!voice;
    return <div className="cap-option-wrap">
      <button type="button" className="cap-option" {...lockProps(lock, false, false, note ? id+'-note' : undefined)}
        aria-disabled={disabled || lock.readOnly || undefined} onClick={() => { if (!lock.block() && !disabled) press(); }}>
        <span className="cap-option-icon">{mic ? icons.mic : icons.receipt}</span>
        <span className="cap-option-text"><strong>{label}</strong><small>{sub}</small></span>{icons.chevron}</button>
      {note && <p id={id+'-note'} className={lock.readOnly ? 'capture-note is-offline' : disabled ? 'capture-note is-limit' : 'capture-note'}>
        {lock.readOnly ? icons.wifiOff : !mic ? icons.qr : block === limit ? icons.clock : block ? icons.alert : icons.micOff}<span>{note}</span></p>}
    </div>;
  }
  return <>
    <div className="cap-options">
      {option('photo', '拍發票／收據', '用相機拍，或從相簿選一張', photo)}
      {option('voice', '用說的', '按一下開始，再按一下停止，最長 60 秒', ready)}
    </div>
    {!lock.readOnly && !block && quota && <p className="capture-note">{icons.clock}<span>今天還能用 AI 辨識 <strong>{quota.remaining}</strong> 次。讀到電子發票 QR 碼不算次數。</span></p>}
    <p className="cap-privacy">{icons.lock}<span>照片和錄音只用來辨識，伺服器不保存；需要 AI 時會傳給 Google Gemini。</span></p>
  </>;
}

const clock = (seconds: number) => seconds >= 60 ? '1:00' : '0:'+String(seconds).padStart(2,'0');

export function Recorder({ lock, recording, seconds, press }: {
  lock: WriteLock; recording: boolean; seconds: number; press: () => void;
}) {
  const left = 60 - seconds;
  const ending = left <= 10;
  const warning = `還剩 ${left} 秒，時間到會自動送出`;
  return <div className="cap-rec">
    {recording ? <>
      <p className="cap-rec-status" role="status"><span className="rec-dot" aria-hidden="true" />錄音中</p>
      <p className="cap-timer" aria-hidden="true"><time>{clock(seconds)}</time><span> / 1:00</span></p>
      <div className={ending ? 'cap-meter is-ending' : 'cap-meter'} role="progressbar" aria-label="錄音時間"
        aria-valuemin={0} aria-valuemax={60} aria-valuenow={seconds} aria-valuetext={`已錄 ${seconds} 秒，最長 60 秒`}>
        <span style={{ width: seconds / 60 * 100+'%' }} /></div>
      <div className="cap-levels" aria-hidden="true">{[10,18,26,14,22,8,16].map(height => <i key={height} style={{ height }} />)}</div>
      <button type="button" className="cap-round is-stop" aria-label="停止並送出" onClick={press}>{icons.stop}<span>停止<br />並送出</span></button>
      {ending ? <p className="cap-ending" aria-hidden="true">{warning}</p> : <p className="cap-hint">說完了就按上面的按鈕。<br /><q>雞蛋兩盒、豬絞肉放冷凍</q></p>}
      <p className="sr-only" role="status">{(left === 10 || left === 5) && warning}</p>
    </> : <>
      <p className="cap-rec-status is-ready">{icons.mic}準備好了</p>
      <button type="button" className="cap-round" {...lockProps(lock)} aria-label="按一下開始說"
        onClick={() => { if (!lock.block()) press(); }}>{icons.mic}<span>按一下<br />開始說</span></button>
      <p className="cap-hint">可以一次說很多樣，例如：<br /><q>雞蛋兩盒、鮮奶兩瓶、豬絞肉一份放冷凍</q></p>
      <p className="capture-note">{icons.clock}<span>最長 60 秒，說完再按一下停止。</span></p>
    </>}
  </div>;
}

export function WorkProgress({ file, seconds, qr, manualAI, qrSeen }: {
  manualAI?: boolean; file?: Blob; seconds: number; qr: boolean; qrSeen: boolean;
}) {
  const image = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <div className="cap-work" aria-busy="true">
    <figure className="cap-thumb">{file ? <><img ref={image} className="cap-thumb-img" alt="" /><figcaption>你拍的照片<small>只在這個畫面使用，不會保存</small></figcaption></>
      : <><span className="cap-option-icon">{icons.mic}</span><figcaption>你說的內容<small>錄了 {clock(seconds)}</small></figcaption></>}</figure>
    <ol className="cap-progress">
      {file && !qr && <li className="is-skip"><span>{icons.qr}</span>{manualAI ? <div>無法載入 QR 碼讀取工具<small>已選擇改用 AI 辨識</small></div>
        : qrSeen ? <div>發票 QR 碼無法解碼<small>自動改用 AI 看照片上的品名</small></div>
        : <div>讀不到發票 QR 碼<small>自動改用 AI 看照片</small></div>}</li>}
      <li className="is-active"><span><i className="spinner" aria-hidden="true" /></span>
        {qr ? <div>正在讀發票 QR 碼…<small>在手機上讀，不會上傳照片</small></div>
          : file ? <div>AI 辨識中…<small>照片會傳給 Google Gemini，辨識完不保存</small></div>
          : <div>AI 正在聽你說的內容…<small>錄音會傳給 Google Gemini，辨識完不保存</small></div>}</li>
      {qr && <li><span>{icons.bulb}</span><div>整理成清單</div></li>}
    </ol>
    <p className="cap-wait" role="status">{qr ? '通常幾秒內完成。' : '通常 10 到 20 秒，請稍候。超過 45 秒會停下來讓你重試。'}</p>
  </div>;
}

function isStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone;
}

function MicSteps() {
  const ios = /iPad|iPhone|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!ios) return <p>請在瀏覽器網址列的權限設定允許麥克風，再回來按「再試一次」。</p>;
  return isStandalone() ? <>
    <p className="cap-steps-title">從主畫面開啟時這樣開：</p><ol className="cap-steps">
      <li>打開裝置的<strong>「設定」</strong></li><li>找到<strong>「Safari」</strong>（新版 iOS 在「App」裡）</li>
      <li>點<strong>「麥克風」</strong>，選<strong>「允許」</strong></li><li>回到鮮日子，按<strong>「再試一次」</strong></li>
    </ol></> : <>
    <p className="cap-steps-title">在 Safari 裡這樣開：</p><ol className="cap-steps">
      <li>點網址列旁的<strong>頁面選單</strong>按鈕（可能顯示「大小」或「⋯」）</li><li>選<strong>「網站設定」</strong></li>
      <li>把<strong>「麥克風」</strong>改成<strong>「允許」</strong></li><li>回到這裡，按<strong>「再試一次」</strong></li>
    </ol></>;
}

function cards(voice: boolean, offline: boolean, seen: boolean) {
  const media = voice ? '錄音' : '照片';
  const undecoded = '這張發票的 QR 碼無法解碼，可能是左邊的 QR 碼被蓋住。';
  return {
    permission: [icons.mic, '請允許使用麥克風', 'iPhone 會跳出詢問視窗，請按「允許」。錄音只用來辨識，不會保存。'],
    denied: [icons.micOff, '沒有麥克風權限', isStandalone() ? '要用說的，需要允許「鮮日子」使用麥克風。' : '要用說的，需要允許這個網站使用麥克風。'],
    disconnected: [icons.wifiOff, '網路斷了，這段錄音已丟棄', '連線後請再說一次。'],
    silent: [icons.micOff, '沒有聽到聲音', '請靠近手機，再說一次。'],
    missing: [icons.micOff, '找不到可以用的麥克風', '請確認麥克風可以使用。'],
    loader: [icons.qr, '無法載入 QR 碼讀取工具', '請重試。改用 AI 辨識會計入今日 AI 辨識次數。'],
    fail: [icons.alert, '辨識沒有成功，請再試一次。', offline ? media+'還在，連線後可以再試。' : voice ? '剛才的錄音還在，可以直接再試，或重新說一次。' : '照片還在，可以直接再試，或重拍一張。'],
    limit: [icons.clock, limit, voice ? '' : seen ? undecoded+'可以重拍，讓兩個 QR 碼清楚、完整入鏡，或改用手動新增。'
      : '這張照片讀不到電子發票 QR 碼。可以重拍，讓 QR 碼清楚、完整入鏡，或改用手動新增。'],
    noai: [icons.alert, unavailable, voice ? '' : seen ? undecoded+'也可以重拍，讓兩個 QR 碼清楚、完整入鏡。'
      : '這張照片讀不到電子發票 QR 碼。也可以重拍，讓 QR 碼清楚、完整入鏡。'],
    empty: [icons.receipt, '沒有找到可以入庫的品項，請重拍或再說一次。', voice ? '' : '拍照時讓整張發票或收據入鏡，字要清楚。電子發票請改拍列有商品名稱的交易明細。'],
    emptyQr: [icons.qr, '發票 QR 碼無法解碼', '可能是左邊的 QR 碼被文字、折痕或反光蓋住，AI 也沒有從照片讀到品項。請改拍列有商品名稱的交易明細。'],
    bad: [icons.camera, voice ? '這段錄音無法使用，請再說一次。' : '這張照片無法讀取，請重拍。', voice ? '' : '可以再拍一張，或從相簿選另一張。'],
    busy: [icons.people, '現在辨識的人比較多，請等一下再試。', media+'還在，等幾秒再按「再試一次」。'],
    progress: [icons.people, '家人正在辨識，請等一下再試。', '同一個家庭一次只能辨識一筆。'+media+'還在，等一下再按「再試一次」。'],
    forbidden: [icons.ban, '你已經不是這個家庭的成員', '無法入庫。剛才的照片、錄音和清單都已清除。'],
  } as const;
}
export type Card = keyof ReturnType<typeof cards>;

export function StateCard({ kind, voice, seen, lock, status, photo, ready, retry, ai, manual, close, repeated }: Actions & {
  kind: Card; voice: boolean; seen: boolean; repeated: boolean; retry: () => void; ai: () => void; manual: () => void; close: () => void;
}) {
  const [icon, title, text] = cards(voice, lock.readOnly, seen)[kind];
  const quota = currentQuota(status);
  const button = (label: string, press: () => void, symbol: keyof typeof icons, style = 'primary') =>
    <button type="button" className={'btn '+style} {...lockProps(lock)} onClick={() => { if (!lock.block()) press(); }}>{icons[symbol]}{label}</button>;
  const again = button('再試一次', retry, 'refresh');
  const alternate = button('改拍發票', photo, 'receipt', 'secondary');
  const redo = (style?: string) => voice ? button('重錄', ready, 'mic', style) : button('重拍', photo, 'camera', style);
  const block = aiBlock(status);
  function actions() {
    switch (kind) {
      case 'loader': return <>{button('重試', retry, 'refresh')}{block ? <p>{block}</p> : button('改用 AI 辨識', ai, 'camera', 'secondary')}</>;
      case 'fail': return <>{again}{redo('secondary')}</>;
      case 'progress': case 'busy': return again;
      case 'limit': case 'noai': return !voice && redo();
      case 'bad': return redo();
      case 'emptyQr': return <button type="button" className="btn primary" {...lockProps(lock, false, false, 'cap-state-quota')}
        onClick={() => { if (!lock.block()) photo(); }}>{icons.camera}拍交易明細</button>;
      case 'empty': return voice ? <>{button('再說一次', ready, 'mic')}{alternate}</>
        : <>{redo()}{!block && isVoiceRecordingSupported() && button('改用說的', ready, 'mic', 'secondary')}</>;
      case 'denied': return <>{again}{alternate}</>;
      case 'silent': case 'missing': case 'disconnected': return <>{button('再說一次', ready, 'mic')}{kind !== 'disconnected' && alternate}</>;
    }
  }
  const permission = kind === 'permission';
  const forbidden = kind === 'forbidden';
  return <div className={forbidden || kind === 'fail' ? 'cap-state is-error' : 'cap-state is-warn'} tabIndex={-1} role={permission ? 'status' : 'alert'}>
    <div className="cap-state-icon">{icon}</div><h3>{title}</h3>{text && <p>{text}</p>}
    {kind === 'denied' && <MicSteps />}
    {repeated && <p role="status">還是沒有麥克風權限</p>}
    {!permission && <div className="cap-state-actions">{forbidden ? <button type="button" className="btn secondary" onClick={close}>關閉</button>
      : <>{actions()}<button type="button" className="btn ghost" onClick={manual}>改用手動新增</button></>}</div>}
    {kind === 'emptyQr' && <p className="capture-note" id="cap-state-quota">{icons.clock}<span>拍交易明細會用 AI 辨識，計 1 次。
      {quota && <>今天還能用 AI 辨識 <strong>{quota.remaining}</strong> 次。</>}</span></p>}
  </div>;
}
