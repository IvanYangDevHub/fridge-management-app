import { aiBlock, limit, type Availability } from './captureDraft';
import { lockProps, useSheetLock } from './offline';
import { icons } from './ui';

export function CaptureEntry({ open, status }: { open: () => void; status: Availability }) {
  const lock = useSheetLock();
  const blocked = aiBlock(status);
  const note = lock.readOnly ? '需要網路' : blocked === limit ? limit + '仍可拍電子發票讀 QR 碼。'
    : blocked && 'AI 辨識暫時無法使用，仍可拍電子發票讀 QR 碼。';
  return <>
    <div className="capture-entry-block">
      <button type="button" className="capture-entry" {...lockProps(lock, false, false, note ? 'capture-entry-note' : undefined)}
        onClick={() => { if (!lock.block()) open(); }}>
        <span className="capture-entry-icons">{icons.camera}{icons.mic}</span>
        <span className="capture-entry-text"><strong>拍照／用說的入庫</strong><small>拍發票或說出買了什麼，確認後一次加入</small></span>{icons.chevron}
      </button>
      {note && <p id="capture-entry-note" role="status" className={lock.readOnly ? 'capture-note is-offline' : 'capture-note is-limit'}>
        {lock.readOnly ? icons.wifiOff : blocked === limit ? icons.clock : icons.alert}<span key={String(lock.silent)}>{note}</span></p>}
    </div>
    <p className="capture-or">或手動新增一項</p>
  </>;
}
