const TZ = 'Asia/Taipei';
const fmtDT = new Intl.DateTimeFormat('zh-TW', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const fmtTime = new Intl.DateTimeFormat('zh-TW', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fmtWeek = new Intl.DateTimeFormat('zh-TW', { timeZone: 'UTC', weekday: 'narrow' });
const nf = new Intl.NumberFormat('zh-TW');
export const n = (v: number) => nf.format(v);
export function dt(iso: string) { const p = Object.fromEntries(fmtDT.formatToParts(new Date(iso)).map(x => [x.type, x.value])); return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}`; }
export const PRE = '上線前', PRE_HELP = '此資料在後台統計上線前建立，系統沒有記錄當時的時間。';
/** kind: 'created' (null → 上線前) | 'active' (null → 尚無活動紀錄) | 'used' (null → 尚未使用); compact → table cell */
export function when(iso: string | null, kind: 'created'|'active'|'used', compact = false) {
  if (iso) return <span className="admin-num">{dt(iso)}</span>;
  if (kind === 'created') return <span className="admin-null-pre" title={PRE_HELP}>{PRE}</span>;
  const label = kind === 'used' ? '尚未使用' : '尚無活動紀錄';
  return compact ? <><span className="admin-null" aria-hidden="true">—</span><span className="admin-sr">{label}</span></> : <span className="admin-null">{label}</span>;
}
export const pct = (part: number, whole: number) => whole > 0 ? (Math.round(part / whole * 1000) / 10).toFixed(1) + '%' : '—';
export const shortId = (id: string) => id.length > 8 ? id.slice(0, 8) + '…' : id;
export function dayLabel(ymd: string) { const [y, m, d] = ymd.split('-').map(Number); return `${m}/${d}（${fmtWeek.format(new Date(Date.UTC(y, m - 1, d)))}）`; }
export const md = (ymd: string) => `${+ymd.slice(5, 7)}/${+ymd.slice(8)}`;
const dayOffset = (ymd: string, d: number) => { const [y, m, dd] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd + d)).toISOString().slice(0, 10); };
export function rangeLabel(days: number, today = new Intl.DateTimeFormat('en-CA', {timeZone: TZ}).format(new Date())) {
  return md(dayOffset(today, 1-days)) + '–' + md(today);
}

export function Skeleton({count, overview = false}: {count: number; overview?: boolean}) {
  return <><p role="status" className="admin-sr">正在載入…</p>
    <div aria-hidden="true" className={overview ? 'admin-kpis' : 'admin-drawer-skel'}>
      {Array.from({length: count}, (_, i) => <span key={i} className="admin-skel" style={{height: overview ? 128 : 40}}/>)}
    </div>{overview && <div aria-hidden="true" className="admin-skel" style={{height: 220}}/>}</>;
}
