import { currentFetch } from "../network";
import { isSession } from "../session";
export type ISO = string;                      // UTC ISO 8601（DateTimeOffset）
export type Guid = string;
// GET /api/admin/overview?days=14|30
// NH-6：逐欄顯式型別，可直接貼進 strict: true 的 frontend/tsconfig.json（無 implicit any）。後端為 Int64，前端數量皆 < 2^53。
export type Kpis = {
  totalUsers: number; newUsers7d: number; newUsers30d: number;
  totalHouseholds: number; newHouseholds7d: number; newHouseholds30d: number;
  activeHouseholds7d: number; activeHouseholds30d: number;
  activeInventoryCount: number; expiringSoonInventoryCount: number; expiredInventoryCount: number;
  pendingShoppingCount: number; lineBoundHouseholdsCount: number;
  mcpEnabledHouseholdsCount: number; mcpActiveHouseholds7d: number;
}; // 15 欄
export type SeriesPoint = { date: string /* YYYY-MM-DD，台北日曆日 */; newUsers: number; newHouseholds: number; activeHouseholds: number };
/** PR #72 AdminActions.cs 目前寫入的四種值；`(string & {})` 保留未知值（前向相容）又不會讓已知值的自動完成消失。 */
export type AuditAction = 'revoke_user_sessions' | 'revoke_mcp_token' | 'revoke_oauth_grant' | 'revoke_invitation';
export type AuditTargetType = 'user' | 'mcp_token' | 'oauth_grant' | 'invitation';
export type AuditLog = { id: Guid; actorUserId: Guid | null /* 管理員帳號已刪除 → null；actorEmail 仍保留 */; actorEmail: string;
  action: AuditAction | (string & {}); targetType: AuditTargetType | (string & {}); targetId: string; summary: string; createdAt: ISO /* 非 null */ };
export const ACTION_LABEL: Record<AuditAction, string> = { revoke_user_sessions: '強制登出 Session', revoke_mcp_token: '撤銷 MCP Token', revoke_oauth_grant: '撤銷 OAuth 授權', revoke_invitation: '撤銷邀請' };
export const TARGET_LABEL: Record<AuditTargetType, string> = { user: '使用者', mcp_token: 'MCP Token', oauth_grant: 'OAuth 授權', invitation: '邀請' };
/** 未知值 → null：呼叫端改以原字串、等寬、虛線 tag 顯示（§6.4）。 */
export const actionLabel = (a: string): string | null => Object.hasOwn(ACTION_LABEL, a) ? ACTION_LABEL[a as AuditAction] : null;
export const targetLabel = (t: string): string | null => Object.hasOwn(TARGET_LABEL, t) ? TARGET_LABEL[t as AuditTargetType] : null;
export type Overview = { days: 14 | 30; kpis: Kpis; series: SeriesPoint[] /* 長度＝days，最後一筆＝今天 */; recentAuditLogs: AuditLog[] /* ≤10 */ };
export type Page<T> = { items: T[]; total: number; page: number; pageSize: number };

// GET /api/admin/users → Page<UserRow>
export type UserRow = { id: Guid; email: string; displayName: string /* 後端已套用前台同款 fallback，永不為 null */; avatarId: string;
  createdAt: ISO | null; lastActiveAt: ISO | null /* = GREATEST(users.last_active_at, 有效 MCP Token 與 OAuth 授權的最後使用) */;
  householdCount: number; activeSessionCount: number; activeMcpTokenCount: number; activeOAuthGrantCount: number };

// GET /api/admin/users/{userId}（注意：沒有 householdCount／active*Count，數量用陣列長度）
export type UserDetail = { id: Guid; email: string; displayName: string; avatarId: string; createdAt: ISO | null; lastActiveAt: ISO | null;
  sessions: { activeCount: number; nextExpiresAt: ISO | null /* 最近到期 min(expires_at) */; latestExpiresAt: ISO | null /* 最晚到期 max(expires_at) */ };
  households: { householdId: Guid; householdName: string; role: 'owner' | 'member' | string; roleLabel: string | null; joinedAt: ISO | null }[];
  mcpTokens: { id: Guid; name: string; tokenPrefix: string; householdId: Guid; householdName: string; createdAt: ISO; lastUsedAt: ISO | null }[];
  oauthGrants: { grantId: Guid; clientName: string; householdId: Guid; householdName: string; createdAt: ISO; lastUsedAt: ISO | null }[] };

// GET /api/admin/households → Page<HouseholdRow>
export type HouseholdRow = { id: Guid; name: string; createdAt: ISO | null; lastActiveAt: ISO | null; memberCount: number;
  activeInventoryCount: number; expiringSoonCount: number; expiredCount: number; pendingShoppingCount: number;
  lineBound: boolean; pendingInvitationCount: number };

// GET /api/admin/households/{householdId}（統計依 inventory／shopping／line 分組；沒有 memberCount／lineBound／pendingInvitationCount）
export type HouseholdDetail = { id: Guid; name: string; createdAt: ISO | null; lastActiveAt: ISO | null;
  inventory: { activeCount: number; expiringSoonCount: number; expiredCount: number; consumedCount: number };
  shopping: { pendingCount: number; completedCount: number };
  line: { isBound: boolean /* bindingCount > 0 */; boundAt: ISO | null /* max(bound_at)；上線前綁定或未綁定為 null */; bindingCount: number };
  members: { userId: Guid; displayName: string; email: string; avatarId: string; role: string; roleLabel: string | null; joinedAt: ISO | null }[];
  pendingInvitations: { id: Guid; invitedEmail: string; createdAt: ISO | null; expiresAt: ISO }[];
  mcpTokens: { id: Guid; name: string; tokenPrefix: string; userId: Guid; userEmail: string; createdAt: ISO; lastUsedAt: ISO | null }[];
  oauthGrants: { grantId: Guid; clientName: string; userId: Guid; userEmail: string; createdAt: ISO; lastUsedAt: ISO | null }[] };

// POST 回應（AdminActions.cs）
export type RevokeSessionsResult = { revokedCount: number };            // 只有這個欄位；沒有 revoked／alreadyRevoked
export type RevokeResult = { revoked: true; alreadyRevoked: boolean };  // mcp-tokens／oauth-grants／invitations
export const parsePage = (raw: string | null) => raw !== null && /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : 1;
/** MF-12：PR #72 Listing() 對含 \0 的 q 回 400 → 前端一律「移除」NUL（不提示；NUL 不可能是有意義的搜尋字元），
 *  再 trim、截到 100 字、再 trimEnd（截斷後不留尾端空白）。trim() 本身不會移除 NUL。 */
export const normQ = (raw: string | null) => (raw ?? '').replace(/\0/g, '').trim().slice(0, 100).trimEnd();
/** 共用 helper 若接受可變 pageSize，一律夾在 1–50；非數字 → 20。各頁固定傳 20。 */
export const clampPageSize = (v: number) => { const x = Math.trunc(v); return Number.isFinite(x) ? Math.min(50, Math.max(1, x)) : 20; };
export function listUrl(path: '/api/admin/users' | '/api/admin/households' | '/api/admin/audit-logs',
  { q = '', page, pageSize = 20 }: { q?: string; page: number; pageSize?: number }): string {
  const p = new URLSearchParams();                       // 一律 URLSearchParams 編碼（& = # 空白都安全）
  if (q && path !== '/api/admin/audit-logs') p.set('q', q);
  p.set('page', String(page)); p.set('pageSize', String(clampPageSize(pageSize)));
  return `${path}?${p}`;
}

export type Detail = UserDetail | HouseholdDetail;
export type Answer<T> = {status: number; body: T | null; submitted?: boolean};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
type Check = (v: unknown) => boolean;
const is = (type: string): Check => v => typeof v === type;
const [str, num, bool] = ['string', 'number', 'boolean'].map(is);
/** `dt()` throws on an unparseable instant, `dayLabel()` on anything but YYYY-MM-DD. */
const time: Check = v => str(v) && !Number.isNaN(Date.parse(v as string));
/** Only the overview `series[].date` uses this. `dayLabel()`/`dayOffset()` go through `Date.UTC`, which silently rolls over a
 *  non-existent day (2026-02-31 → 03-03) while `md()` shows the raw month/day, so the date must round-trip to itself. */
const ymd: Check = v => str(v) && /^\d{4}-\d{2}-\d{2}$/.test(v as string) && (([y, m, d]) =>
  new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) === v)((v as string).split('-').map(Number));
const opt = (check: Check): Check => v => v === null || check(v);
const obj = (shape: Record<string, Check>): Check => v => isObject(v) && Object.entries(shape).every(([key, ok]) => ok(v[key]));
const arr = (item: Check, min = 0): Check => v => Array.isArray(v) && v.length >= min && v.every(item);
const each = (keys: string, check: Check) => Object.fromEntries(keys.split(' ').map(key => [key, check]));
/** IDs that go through `encodeURIComponent` (directory rows, the detail itself, tokens, grants, invitations): an empty ID
 *  names no resource and a lone UTF-16 surrogate makes `encodeURIComponent` throw while Details renders its actions, so
 *  both are malformed reads. `\p{Cs}` under the `u` flag matches only unpaired surrogates (ES2022-safe `isWellFormed`). */
const rid: Check = v => str(v) && v !== '' && !/\p{Cs}/u.test(v as string);
const stamps = {createdAt: opt(time), lastActiveAt: opt(time)};
const audit = obj({...each('id actorEmail action targetType targetId summary', str), actorUserId: opt(str), createdAt: time});
/** `List` divides by `pageSize` and pages from `page`: both are positive whole numbers (PR #72 accepts page ≥ 1 and echoes an
 *  out-of-range page back with no items) and `total` is a count, so anything else is a malformed, retryable read. Every other
 *  count the screens show (KPIs, series points, row and detail counts) is `count(0)` too: a negative `sessions.activeCount`
 *  would otherwise make `reconcile()` report sessions still active. */
const count = (min: number): Check => v => Number.isSafeInteger(v) && (v as number) >= min;
const page = (item: Check) => obj({...each('page pageSize', count(1)), total: count(0), items: arr(item)});
const member = {role: str, roleLabel: opt(str), joinedAt: opt(time)};
const access = (scope: Record<string, Check>) => ({
  mcpTokens: arr(obj({id: rid, ...each('name tokenPrefix', str), ...scope, createdAt: time, lastUsedAt: opt(time)})),
  oauthGrants: arr(obj({grantId: rid, clientName: str, ...scope, createdAt: time, lastUsedAt: opt(time)})),
});
/** PR #72 echoes the requested `page` (default 1, also past the last page) and `pageSize` (default 20) as given; a list for any
 *  other page would be stored and paged under the wrong URL, so both must be the ones asked for. */
const listing = (url: string, check: Check): Check => {
  const query = new URLSearchParams(url.split('?')[1]);
  const asked = (key: string, fallback: number) => query.has(key) ? Number(query.get(key)) : fallback;
  const [page, pageSize] = [asked('page', 1), asked('pageSize', 20)];
  return v => check(v) && (v as Page<unknown>).page === page && (v as Page<unknown>).pageSize === pageSize;
};
/** PR #72 answers `days` 14 (also when not asked) or 30 with one series point per day; any other range would misstate
 *  the reporting period (and an absurd one breaks `rangeLabel()`), so it must be the range asked for, point for point.
 *  `Dashboard` dates the range from the last point and `Plot` places points by index, so each date must be the calendar day
 *  after the one before it: no repeat, gap or reordering. Valid `ymd` dates parse to UTC midnight, so the step is exactly
 *  one day across month, year and leap-day boundaries. */
const overview = (url: string): Check => {
  const days = new URLSearchParams(url.split('?')[1]).get('days') === '30' ? 30 : 14;
  return v => reads.overview(v) && (v as Overview).days === days && (v as Overview).series.length === days
    && (v as Overview).series.every((point, i, all) => !i || Date.parse(point.date) - Date.parse(all[i - 1].date) === 864e5);
};
const reads: Record<string, Check> = {
  overview: obj({days: num, kpis: obj(each('totalUsers newUsers7d newUsers30d totalHouseholds newHouseholds7d newHouseholds30d '
    + 'activeHouseholds7d activeHouseholds30d activeInventoryCount expiringSoonInventoryCount expiredInventoryCount '
    + 'pendingShoppingCount lineBoundHouseholdsCount mcpEnabledHouseholdsCount mcpActiveHouseholds7d', count(0))),
    series: arr(obj({date: ymd, ...each('newUsers newHouseholds activeHouseholds', count(0))}), 1), recentAuditLogs: arr(audit)}),
  users: page(obj({id: rid, ...each('email displayName', str), ...stamps,
    ...each('householdCount activeSessionCount activeMcpTokenCount activeOAuthGrantCount', count(0))})),
  households: page(obj({id: rid, name: str, ...stamps, lineBound: bool,
    ...each('memberCount activeInventoryCount expiringSoonCount expiredCount pendingShoppingCount pendingInvitationCount', count(0))})),
  'audit-logs': page(audit),
  user: obj({id: rid, ...each('email displayName', str), ...stamps,
    sessions: obj({activeCount: count(0), nextExpiresAt: opt(time), latestExpiresAt: opt(time)}),
    households: arr(obj({...member, ...each('householdId householdName', str)})),
    ...access(each('householdName', str))}),
  household: obj({id: rid, name: str, ...stamps,
    inventory: obj(each('activeCount expiringSoonCount expiredCount consumedCount', count(0))),
    shopping: obj(each('pendingCount completedCount', count(0))),
    line: obj({isBound: bool, boundAt: opt(time), bindingCount: count(0)}),
    members: arr(obj({...member, ...each('userId displayName email', str)})),
    pendingInvitations: arr(obj({id: rid, invitedEmail: str, createdAt: opt(time), expiresAt: time})),
    ...access(each('userEmail', str))}),
};
/** A 200 admin GET is only usable when every field the screens read is present and well-formed (array elements too);
 *  anything else is a retryable failure. `/api/admin/overview`, a list `/api/admin/{kind}` or a detail `/api/admin/{kind}/{id}`. */
export function validRead(url: string, body: unknown) {
  const [, , , kind, id] = url.split('?')[0].split('/');
  return (id ? reads[kind.slice(0, -1)] : kind === 'overview' ? overview(url) : listing(url, reads[kind]))(body);
}

export function transport(userId: string, isCurrent: () => boolean, onMismatch: (serverUserId: string) => void, forbidden: () => void) {
  const slots = new Map<string, AbortController>();
  let alive = true;
  function stop() {
    alive = false;
    slots.forEach(c => c.abort());
    slots.clear();
  }
  async function request<T>(url: string, slot?: string): Promise<Answer<T> | undefined> {
    const controller = new AbortController();
    if (slot) {
      slots.get(slot)?.abort();
      slots.set(slot,controller);
    }
    const current = () => alive && isCurrent() && !controller.signal.aborted;
    try {
      if (!slot) {
        const preflight = new AbortController();
        const offline = () => preflight.abort();
        window.addEventListener('offline', offline);
        let actor;
        let status = 0;
        try {
          const check = await currentFetch(current, '/api/auth/session', {
            method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: preflight.signal,
          });
          if (check.status === 200) actor = await check.json();
          status = check.status;
        } catch {
          // Network, abort and JSON errors all leave the operation unsubmitted.
        } finally {
          window.removeEventListener('offline', offline);
        }
        if (!current()) return;
        if (preflight.signal.aborted || !navigator.onLine) status = 0;
        if (status !== 200 || !actor) return {status, body: null, submitted: false};
        // A 200 that AuthApp would not accept as a session (no real account ID, a non-string email or a name React cannot
        // render) establishes no account at all: nothing is submitted and nothing may be cleared on its account.
        if (!isSession(actor)) return {status, body: null, submitted: false};
        if (actor.userId !== userId) { stop(); onMismatch(actor.userId); return; }
        if (actor.isAdmin === false) { stop(); forbidden(); return; }
        if (actor.isAdmin !== true) return {status, body: null, submitted: false};
      }
      const response = await currentFetch(current,url,{
        method: slot ? 'GET' : 'POST', signal: slot ? controller.signal : undefined,
        cache: 'no-store', credentials: 'same-origin', headers: {Accept:'application/json'},
      });
      const body = response.ok ? await response.json() : null;
      if (response.ok && !(slot ? validRead(url, body) : isObject(body))) throw new Error('Invalid response');
      if (!current()) return;
      if (response.status === 403) { stop(); forbidden(); return; }
      return {status: response.status, body};
    } catch {
      if (current()) return {status: 0, body: null};
    }
  }
  return {request, stop, start() { alive = true; }, cancel(slot: string) { slots.get(slot)?.abort(); }};
}
export type Api = ReturnType<typeof transport>;
