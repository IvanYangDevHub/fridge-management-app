import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { OfflineRetry } from './offline';
import { Shell, useLists } from './Shell';
import { Empty, icons, Section } from './ui';

/** Phase-one app: the family lists are opened with a shared pairing code. */
export default function LegacyApp() {
  const [code, setCode] = useState(() => sessionStorage.getItem('fresh-days-household-code') || '');
  const [codeInput, setCodeInput] = useState(code);
  const [connecting, setConnecting] = useState(false);
  const lists = useLists({ code });

  useEffect(() => {
    if (connecting && lists.ready) {
      setConnecting(false);
      lists.setToast({ message: '已連線到家庭冰箱' });
    }
  }, [connecting, lists.ready]);

  function connect(event: FormEvent) {
    event.preventDefault();
    sessionStorage.setItem('fresh-days-household-code', codeInput.trim());
    setCode(codeInput.trim());
    setConnecting(true);
  }

  return <Shell lists={lists} householdName={code ? '家庭冰箱' : '尚未連線'}
    unset={<Empty icon={icons.household} title="先連線家庭冰箱" text="到家庭頁輸入配對碼，就能看到家裡的清單。">
      <Link className="btn primary" to="/household">前往家庭頁</Link>
    </Empty>}
    household={lists.connection.status === 'offline' ? <OfflineRetry icon={icons.household} title="家庭設定需要網路連線"
      text="家庭設定與邀請需連線使用，為保護帳號安全不提供離線瀏覽。" retry={lists.connection.reconnect}
      hint="可以先到「今天」「庫存」「採買」瀏覽上次的清單。" /> : <Section title="舊版家庭（配對碼）" className="card legacy">
      <h3>連線家庭冰箱</h3>
      <form onSubmit={connect} className="form-grid">
        <label className="full">家庭配對碼<input className="field" type="password" value={codeInput} onChange={(event) => setCodeInput(event.target.value)} required autoComplete="off" /></label>
        <button className="btn primary" type="submit">連線</button>
      </form>
      {lists.loadError && <p className="field-error" role="alert">{lists.loadError}</p>}
      <small>家人在 LINE 傳送「訂閱 配對碼」即可收到每日到期通知。</small>
    </Section>} />;
}
