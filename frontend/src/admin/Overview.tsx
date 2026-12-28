import { useState, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { icon } from './icons';
import { type Overview, type Kpis, type SeriesPoint } from './api';
import { dayLabel, md, n, pct, rangeLabel } from './format';
import { Audit } from './Lists';

function Metrics({k, today}: {k: Kpis; today: string}) {
  const range = (days: number) => rangeLabel(days, today);
  const card = (label: string, value: string, meta: ReactNode, extra?: ReactNode) =>
    <div className="admin-kpi"><dt>{label}</dt><dd className="admin-kpi-value">{value}</dd>{extra}<dd className="admin-kpi-meta">{meta}</dd></div>;
  const inv = k.activeInventoryCount, soon = k.expiringSoonInventoryCount, exp = k.expiredInventoryCount, fresh = Math.max(0, inv - soon - exp);
  const split = inv > 0 ? <dd className="admin-kpi-split" aria-hidden="true"><span className="is-fresh" style={{flex:fresh}}></span><span className="is-soon" style={{flex:soon}}></span><span className="is-expired" style={{flex:exp}}></span></dd> : '';
  return <><dl className="admin-kpis" aria-label="核心指標">
    {card('總使用者', n(k.totalUsers), <><span>近 7 日 <b>+{n(k.newUsers7d)}</b></span><span>近 30 日 <b>+{n(k.newUsers30d)}</b></span></>)}
    {card('總家庭', n(k.totalHouseholds), <><span>近 7 日 <b>+{n(k.newHouseholds7d)}</b></span><span>近 30 日 <b>+{n(k.newHouseholds30d)}</b></span></>)}
    {card('近 7 日活躍家庭', n(k.activeHouseholds7d), <><span>近 30 日 <b>{n(k.activeHouseholds30d)}</b></span><span>佔全部 <b>{pct(k.activeHouseholds7d, k.totalHouseholds)}</b></span></>)}
    {card('有效庫存', n(inv), <><span><i className="admin-dot" style={{background:'#c47a00'}}></i>即期 3 天內 <b>{n(soon)}</b>（{pct(soon, inv)}）</span><span><i className="admin-dot" style={{background:'var(--a-danger)'}}></i>過期 <b>{n(exp)}</b>（{pct(exp, inv)}）</span></>, split)}
    {card('待買採買', n(k.pendingShoppingCount), <><span>未購項目總數</span></>)}
    {card('LINE 綁定家庭', n(k.lineBoundHouseholdsCount), <><span>佔全部家庭 <b>{pct(k.lineBoundHouseholdsCount, k.totalHouseholds)}</b></span></>)}
    {card('MCP 啟用家庭', n(k.mcpEnabledHouseholdsCount), <><span>目前 Token 或 OAuth 有效 · 佔全部家庭 <b>{pct(k.mcpEnabledHouseholdsCount, k.totalHouseholds)}</b></span></>)}
    {card('MCP 近 7 日活躍', n(k.mcpActiveHouseholds7d), <><span>近 7 日（{range(7)}）有 MCP 使用紀錄的家庭</span></>)}
  </dl><p className="admin-kpi-note">統計區間依台北時間（Asia/Taipei）日曆日計算，<b>含今天</b>：近 7 日＝{range(7)}、近 30 日＝{range(30)}。活躍家庭＝區間內有新增或更新庫存、採買項目；即期＝到期日在今天至 3 天後，過期＝到期日早於今天。</p></>;
}

const SER = [['newUsers', '新增使用者', 'var(--a-s-1)', ''], ['newHouseholds', '新增家庭', 'var(--a-s-2)', '7 4'], ['activeHouseholds', '活躍家庭', 'var(--a-s-3)', '2 3']] as const;
/** Y scale: max ≤ 4 (incl. all-zero) → fixed 0–4; else nice step (1/2/5×10^k) with ≤ 5 ticks. Never divides by 0. */
export function yScale(max: number) {
  if (!(max > 4)) return { top: 4, ticks: [0, 1, 2, 3, 4] };
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw)!;
  const count = Math.ceil(max / step);
  return { top: count * step, ticks: Array.from({length: count + 1}, (_, i) => i * step) };
}

function Plot({data, range}: {data: SeriesPoint[]; range: string}) {
  const last = data.length - 1;
  const [selected, select] = useState(last);
  const idx = Math.min(selected,last);
  useLayoutEffect(() => select(last), [last]);
  const [width, setWidth] = useState(640);
  const chart = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(chart.current!);
    return () => observer.disconnect();
  }, []);
  const H = width < 480 ? 200 : 240, L = 30, R = 8, T = 10, B = 26, pw = Math.max(10, width - L - R), ph = H - T - B;
  const max = Math.max(0, ...data.flatMap(d => SER.map(s => d[s[0]]))); const { top, ticks } = yScale(max);
  const x = (i: number) => L + (data.length === 1 ? pw / 2 : i * pw / (data.length - 1)); const y = (v: number) => T + ph - v / top * ph;
  const every = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(pw / 56))));
  const active = data.filter(d => SER.some(([key]) => d[key])).length;
  const pick = (e: PointerEvent) => select(Math.round(Math.max(0, Math.min(1,
    (e.clientX - chart.current!.getBoundingClientRect().left - L) / pw)) * last));
  return <>
    <div className="admin-legend" id="chart-readout" aria-live="polite" aria-atomic="true">
      <span className="admin-legend-date">{dayLabel(data[idx].date)}{idx === last && ' · 今天'}</span>
      {SER.map(([k,label,c,dash]) => <span key={k} className="admin-legend-item">
        <svg viewBox="0 0 22 10" aria-hidden="true"><line x1="1" x2="21" y1="5" y2="5" stroke={c} strokeWidth="2.5" strokeLinecap="round" strokeDasharray={dash}/></svg>
        {label} <b>{data[idx][k]}</b></span>)}
    </div>
    <div className="admin-chart" ref={chart} tabIndex={0} role="group" aria-roledescription="趨勢圖"
      aria-label={range + '每日新增使用者、新增家庭與活躍家庭趨勢。使用左右方向鍵逐日檢視數值，或切換表格檢視。'}
      aria-describedby="chart-readout" onPointerMove={pick} onPointerDown={pick} onKeyDown={e => {
        const keys: Record<string, number> = {Home: 0, End: last, ArrowLeft: Math.max(0,idx-1), ArrowRight: Math.min(last,idx+1)};
        if (Object.hasOwn(keys,e.key)) { e.preventDefault(); select(keys[e.key]); }
      }}>
      <svg viewBox={`0 0 ${width} ${H}`} aria-hidden="true" focusable="false">
        {ticks.map(t => <g key={t}><line x1={L} x2={L+pw} y1={y(t)} y2={y(t)} stroke={t ? '#e3e7ed' : '#9aa4b2'}/>
          <text className="admin-chart-axis" x={L-6} y={y(t)+4} textAnchor="end">{t}</text></g>)}
        {data.map((d,i) => (last-i)%every === 0 && <text key={d.date} className="admin-chart-axis" x={x(i)} y={H-8}
          textAnchor={i === 0 ? 'start' : i === last ? 'end' : 'middle'}>{md(d.date)}</text>)}
        {SER.map(([k,,c,dash]) => <polyline key={k} fill="none" stroke={c} strokeWidth="2" strokeLinejoin="round"
          strokeLinecap="round" strokeDasharray={dash} points={data.map((d,i) => x(i)+','+y(d[k])).join(' ')}/>)}
        <line x1={x(idx)} x2={x(idx)} y1={T} y2={T+ph} stroke="#4a5464" strokeDasharray="3 3"/>
        {SER.map(([k,,c]) => <circle key={k} cx={x(idx)} cy={y(data[idx][k])} r="4" fill={c} stroke="#fff" strokeWidth="2"/>)}
      </svg>
      {active === 0 && <div className="admin-chart-empty" role="note"><strong>趨勢資料累積中</strong><p>這段期間尚無新增或活躍紀錄。統計自後台上線起開始累積，較早的歷史資料沒有時間紀錄，不列入趨勢。</p></div>}
    </div>
    {active > 0 && active < 3 && <p className="admin-chart-note">資料仍在累積，目前只有少數幾天有紀錄，趨勢僅供參考。</p>}
    <p className="admin-chart-hint">日期依台北時間（Asia/Taipei，UTC+8）日曆日切分，最後一天是今天；今天的數值會持續累積至午夜。</p>
  </>;
}

export function Dashboard({data, change, busy, online}: {data: Overview; online: boolean; change: (days: number) => void; busy: boolean}) {
  const {days, series, recentAuditLogs} = data;
  const today = series.at(-1)!.date;
  const dates = rangeLabel(days,today);
  const range = `近 ${days} 天（台北時間日曆日 ${dates}，含今天）`;
  const [table, toggle] = useState(false);
  return <><Metrics k={data.kpis} today={today}/>
    <div className="admin-overview-grid">
      <section className="admin-card" aria-labelledby="trend-title" aria-busy={busy}>
        <div className="admin-card-head"><div><h2 id="trend-title">每日趨勢</h2>
          <p>近 {days} 天（{dates}，含今天）· 新增使用者、新增家庭、活躍家庭</p></div>
          <div className="admin-chart-tools"><div className="admin-seg" role="group" aria-label="趨勢期間">
            {[14,30].map(d => <button key={d} disabled={!online} aria-pressed={days === d} onClick={() => change(d)}>{d} 天</button>)}</div>
            <button className="admin-btn admin-btn-secondary" aria-pressed={table} onClick={() => toggle(!table)}>
              {table ? <>{icon('chart')}圖表檢視</> : <>{icon('table')}表格檢視</>}</button></div>
        </div>
        <div className="admin-card-body">{table ?
          <table className="admin-table admin-table-trend"><caption className="admin-sr">{range}每日趨勢</caption>
            <thead><tr><th>日期</th>{SER.map(([k,label]) => <th key={k} className="is-num">{label}</th>)}</tr></thead>
            <tbody>{series.slice().reverse().map(d => <tr key={d.date}><th scope="row">{dayLabel(d.date)}</th>
              {SER.map(([k]) => <td className="is-num" key={k}>{d[k]}</td>)}</tr>)}</tbody></table>
          : <Plot data={series} range={range}/>}</div>
      </section>
      <section className="admin-card" aria-labelledby="recent-title"><div className="admin-card-head">
        <h2 id="recent-title">近期稽核紀錄</h2><Link className="admin-card-link" to="/admin/audit-logs">檢視全部稽核紀錄{icon('chev')}</Link></div>
        {recentAuditLogs.length ? <Audit items={recentAuditLogs} caption="近期稽核紀錄（最近 10 筆）"/> :
          <div className="admin-empty">{icon('log')}<strong>還沒有稽核紀錄</strong><p>管理員執行強制登出或撤銷後，會在這裡留下紀錄。</p></div>}
      </section>
    </div></>;
}
