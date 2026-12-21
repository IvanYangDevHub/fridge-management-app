import { icons } from './ui';
import { loopback, type Context, type Household } from './oauth';
import type { Action } from './OAuthAuthorize';

const allowed = ['查看庫存、即將到期的食材與採買清單', '新增、消耗與修改庫存食材', '新增採買項目、勾選已買'];
const excluded = ['永久刪除食材或採買項目', '管理成員、邀請或家庭設定', '存取你沒有選擇的其他家庭'];

export function Consent({ context, email, busy, run, selected, select, missing, error, warning, lostName }: {
  context: Context; email: string; busy: Action | null; run: (action: Action) => void;
  selected: string; select: (id: string) => void; missing: boolean; error: string; warning: boolean; lostName: string;
}) {
  const { households, clientName, redirectUri } = context;
  const url = new URL(redirectUri);
  const empty = !households.length;
  const single = households.length === 1;
  const destination = <p className="oauth-dest"><span>{empty ? '拒絕' : '允許或拒絕'}後，會回到{loopback(url) && '這台裝置上的應用程式'}</span>
    <code>{url.host}</code></p>;
  const alert = error && <p className={warning ? 'oauth-warn' : 'oauth-error'} id="oauth-decision-error" role="alert" tabIndex={-1}>
    {icons.alert}<span>{error}</span></p>;
  const spinner = <i className="spinner" aria-hidden="true" />;
  function label(home: Household) {
    const showId = lostName === home.name || households.some((row) => row.id !== home.id && row.name === home.name);
    return <span className="oauth-house-text"><strong>{home.name}</strong>
      <small>你是{home.role === 'owner' ? '擁有者' : '成員'}{showId && '・家庭 ID ' + home.id}{single && '・一次授權只能存取一個家庭'}</small></span>;
  }

  return <>
    {empty ? <>
      <span className="oauth-state-icon">{icons.household}</span>
      <div className="oauth-state-text"><h1 id="oauth-title" tabIndex={-1}>還沒有可以授權的家庭</h1>
        <p>「{clientName}」需要存取一個家庭的庫存與採買清單。請先建立家庭，或接受家人的邀請。</p>
        <p>家庭頁會在新分頁開啟；完成後回到這個分頁，會自動重新檢查。</p></div>
      {alert}
      <div className="oauth-actions is-stacked">
        <a className="btn primary" href={busy ? undefined : '/household'} target="_blank" rel="noopener" role="link" tabIndex={0}
          aria-disabled={!!busy} onClick={(event) => { if (busy) event.preventDefault(); }}>在新分頁開啟家庭頁</a>
        <button className={busy === 'refresh' ? 'secondary is-busy' : 'secondary'} aria-disabled={!!busy}
          onClick={() => run('refresh')}>{busy === 'refresh' ? <>{spinner}檢查中…</> : '重新檢查'}</button>
      </div>
      {destination}
      <p className="oauth-alt">不想授權？<button id="oauth-deny-empty" className="oauth-link" aria-disabled={!!busy}
        onClick={() => run('deny')}>{busy === 'deny' ? '拒絕中…' : '拒絕並回到 App'}</button></p>
    </> : <>
      <h1 id="oauth-title" tabIndex={-1}>授權 AI 應用程式</h1>
      <p className="oauth-lead">以下應用程式要求連線到你的鮮日子：</p>
      <div className="oauth-app">
        <span className="oauth-app-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8ZM12 17v4" /></svg></span>
        <div className="oauth-app-body">
          <p className="oauth-app-name" id="oauth-app-name">「{clientName}」</p>
          <p className="oauth-app-note">名稱由應用程式自行提供，鮮日子無法驗證。請確認是你剛才操作的 App。</p>
          {destination}
        </div>
      </div>
      <div className="oauth-scope">
        <div className="oauth-scope-group oauth-can"><h2 id="oauth-can">它可以</h2>
          <ul aria-labelledby="oauth-can">{allowed.map((text) => <li key={text}>{icons.check}<span>{text}</span></li>)}</ul></div>
        <div className="oauth-scope-group oauth-cannot"><h2 id="oauth-cannot">它不能</h2>
          <ul aria-labelledby="oauth-cannot">{excluded.map((text) => <li key={text}>{icons.x}<span>{text}</span></li>)}</ul></div>
      </div>
      {single ? <div className="oauth-households" role="group" aria-labelledby="oauth-only">
        <h2 className="oauth-households-title" id="oauth-only">授權的家庭</h2>
        <div className="oauth-house is-only">{icons.household}{label(households[0])}</div>
      </div> : <fieldset className="oauth-households" id="oauth-households" disabled={!!busy}
        aria-invalid={missing} aria-describedby={missing ? 'oauth-house-error' : undefined}>
        <legend>要授權哪個家庭？</legend><p className="oauth-households-hint">一次授權只能存取一個家庭。</p>
        {households.map((home) => <label className={selected === home.id ? 'oauth-house is-selected' : 'oauth-house'} key={home.id}>
          <input type="radio" name="household" id={'oauth-house-' + home.id} value={home.id} checked={selected === home.id}
            onChange={() => select(home.id)} />{label(home)}</label>)}
        {missing && <p className="oauth-error" id="oauth-house-error" role="alert">{icons.alert}請先選擇要授權的家庭。</p>}
      </fieldset>}
      <p className="oauth-duration">若 App 連續 30 天未換發憑證，授權會自動失效。可隨時到「家庭」頁的「已授權的 AI 應用程式」撤銷。</p>
      {alert}
      <div className="oauth-actions">
        <button id="oauth-deny" type="button" className={busy === 'deny' ? 'secondary is-busy' : 'secondary'}
          aria-disabled={!!busy} onClick={() => run('deny')}>{busy === 'deny' ? <>{spinner}拒絕中…</> : '拒絕'}</button>
        <button id="oauth-allow" type="button" className={busy === 'allow' ? 'primary is-busy' : 'primary'}
          aria-disabled={!!busy} onClick={() => run('allow')}>{busy === 'allow' ? <>{spinner}授權中…</> : '允許授權'}</button>
      </div>
    </>}
    <p className="oauth-account"><span>目前登入：<strong>{email}</strong></span>
      <button className="oauth-link" id="oauth-switch" aria-disabled={!!busy} onClick={() => run('switch')}>切換帳號</button></p>
  </>;
}
