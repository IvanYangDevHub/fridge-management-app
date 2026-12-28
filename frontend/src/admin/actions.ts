import type { Answer, Detail, HouseholdDetail, UserDetail, RevokeResult, RevokeSessionsResult } from './api';
import { dt } from './format';

type Kind = 'sessions'|'mcp'|'oauth'|'invite';
type Token = Detail['mcpTokens'][number];
type Grant = Detail['oauthGrants'][number];
type Invitation = HouseholdDetail['pendingInvitations'][number];
export type Action = {kind: Kind; id: string; fingerprint: string; url: string;
  title: string; desc: string; target: string[]; cta: string; busy: string};
export type Feedback = {tone: 'ok'|'info'|'warn'|'error'; title: string; text: string;
  synced?: string; failNote?: string; unsure?: Action};
export type Result = RevokeSessionsResult | RevokeResult;

const AUDIT_NOTE = '實際執行異動時會寫入稽核紀錄。';
const CONFIRM = {
  sessions: (u: UserDetail) => ({ title: '強制登出全部 Session？', desc: `此帳號在所有裝置都會被登出，需要重新以 Google 登入。已儲存的家庭資料不受影響。${AUDIT_NOTE}`, target: [u.displayName, u.email], cta: '強制登出', busy: '登出中…' }),
  mcp: (t: Token, scope: string) => ({ title: '撤銷 MCP Token？', desc: `使用這組 Token 的 AI 工具會立即無法存取該家庭，需要由家庭成員重新建立新的 Token。${AUDIT_NOTE}`, target: [t.name, `${t.tokenPrefix}… · ${scope}`], cta: '撤銷 Token', busy: '撤銷中…' }),
  oauth: (g: Grant, scope: string) => ({ title: '撤銷 OAuth 授權？', desc: `此應用程式的存取權杖與更新權杖會全部失效，需重新授權才能再存取該家庭。${AUDIT_NOTE}`, target: [g.clientName, scope], cta: '撤銷授權', busy: '撤銷中…' }),
  invite: (i: Invitation) => ({ title: '撤銷邀請？', desc: `這個邀請連結會立即失效；對方若還沒接受，將無法再用它加入家庭。${AUDIT_NOTE}`, target: [i.invitedEmail, `到期 ${dt(i.expiresAt)}`], cta: '撤銷邀請', busy: '撤銷中…' })
};

function action(kind: Kind, id: string, snapshot: object, presentation: ReturnType<typeof CONFIRM[Kind]>): Action {
  const path = {sessions:'users',mcp:'mcp-tokens',oauth:'oauth-grants',invite:'invitations'}[kind];
  const url = '/api/admin/'+path+'/'+encodeURIComponent(id)+(kind === 'sessions' ? '/revoke-sessions' : '/revoke');
  return {kind, id, fingerprint: JSON.stringify(snapshot), url, ...presentation};
}
export const sessionAction = (u: UserDetail) => action('sessions',u.id,u.sessions,CONFIRM.sessions(u));
export const inviteAction = (i: Invitation) => action('invite',i.id,i,CONFIRM.invite(i));
/** `scope` names who the token or grant belongs to (家庭 … on a user's detail, 擁有者 … on a household's): the caller
 *  knows which detail it requested, so extra response fields never decide it. */
export const tokenAction = (t: Token, scope: string) => action('mcp',t.id,t,CONFIRM.mcp(t,scope));
export const grantAction = (g: Grant, scope: string) => action('oauth',g.grantId,g,CONFIRM.oauth(g,scope));

const SYNC = {
  done: '撤銷已完成，但畫面未能重新整理，顯示的資料可能不是最新。請按「重新整理」更新畫面，不需要再次撤銷。',
  keep: '目前無法更新畫面，顯示的資料可能不是最新。請按「重新整理」。',
  gone: '目前無法重新整理清單，顯示的資料可能不是最新。請按「重新整理」。',
  members: '目前無法更新成員與邀請清單，顯示的資料可能不是最新。請按「重新整理」。'
};
const NOUN = { sessions: '使用者', mcp: ' MCP Token ', oauth: ' OAuth 授權', invite: '邀請' };
const noun = (k: Kind, end = false) => end ? NOUN[k].trimEnd() : NOUN[k];
const UNSURE = '撤銷可能已完成，也可能沒有。請先重新整理狀態，再依最新清單決定是否需要再次撤銷。';
/** Keep POST results separate from the subsequent GET. An ambiguous response never authorizes a replay. */
export function outcomeOf(snap: Action, res: Answer<Result>): Feedback {
  const {kind} = snap;
  const result = res.body;
  if (res.status === 200 && kind === 'sessions' && result && 'revokedCount' in result
    && Number.isSafeInteger(result.revokedCount) && result.revokedCount >= 0) {
    const c = result.revokedCount;
    return c > 0 ? { tone: 'ok', title: `已強制登出 ${c} 個 Session`, text: '對方需要重新登入。已寫入稽核紀錄。', synced: '', failNote: SYNC.done }
      : { tone: 'info', title: '此使用者目前沒有活躍中的 Session', text: '沒有需要登出的裝置，未寫入稽核紀錄。', synced: '狀態已重新整理。', failNote: SYNC.keep };
  }
  if (res.status === 200 && kind !== 'sessions' && result && 'revoked' in result
    && result.revoked === true && typeof result.alreadyRevoked === 'boolean') return result.alreadyRevoked ? { tone: 'info', title: `此${noun(kind)}先前已撤銷`, text: '不需要再次撤銷，未寫入稽核紀錄。', synced: '清單已同步為最新狀態。', failNote: SYNC.keep }
    : { tone: 'ok', title: `已撤銷${noun(kind, true)}`, text: `${snap.target[0]}已失效，並寫入稽核紀錄。`, synced: '', failNote: SYNC.done };
  if (res.status === 409 && kind === 'invite') return { tone: 'warn', title: '此邀請已被接受，無法撤銷', text: '對方已經加入家庭。如需移除成員，請由家庭擁有者在前台處理。', synced: '成員與邀請清單已重新整理。', failNote: SYNC.members };
  if (res.status === 404) return { tone: 'warn', title: `找不到這個${noun(kind, true)}`, text: kind === 'sessions' ? '此使用者可能已被刪除。' : '它可能已被刪除或撤銷。', synced: '畫面已重新整理。', failNote: SYNC.gone };
  return { tone: 'error', title: res.status === 0 ? '連線中斷，無法確認撤銷結果' : '伺服器發生錯誤，無法確認撤銷結果', text: UNSURE, unsure: snap };
}

function goneFeedback(kind: Kind, cancelled: boolean): Feedback {
  if (kind === 'invite') return { tone: 'info', title: cancelled ? '此邀請已不在待處理清單，已取消原本的確認' : '狀態已重新整理：此邀請已不在待處理清單', text: '可能已接受、到期或撤銷。請確認最新成員清單。' };
  if (kind === 'sessions') return { tone: 'info', title: cancelled ? '找不到這個使用者，已取消原本的確認' : '狀態已重新整理：找不到這個使用者', text: cancelled ? '此使用者可能已被刪除。' : '此使用者可能已被刪除，無法確認先前強制登出的執行結果。' };
  const why = kind === 'oauth' ? '可能已撤銷、授權到期或刪除' : '可能已撤銷或刪除';
  return { tone: 'info', title: cancelled ? '此項目已不在有效清單中，已取消原本的確認' : '狀態已重新整理：此項目已不在有效清單中', text: cancelled ? `最新資料中已沒有這個項目（${why}），無法再對它執行撤銷。` : '無法確認先前撤銷的執行結果。' };
}
/** MF-21：結果不明（網路失敗／5xx）後重新讀取成功——只描述 GET 能確認的當前狀態，不斷言先前 POST 成功或失敗。 */
export function reconcile(a: Action, data: Detail | null, cancelled: boolean): Feedback | undefined {
  const kind = a.kind;
  if (!data) return goneFeedback(kind,cancelled);
  if (kind === 'sessions') {
    const now = data as UserDetail;
    if (cancelled) return now.sessions.activeCount === 0
      ? { tone: 'info', title: '此帳號目前沒有活躍 Session，已取消原本的確認', text: '最新資料中沒有需要登出的裝置。' }
      : { tone: 'info', title: '已取消原本的強制登出確認', text: '已重新取得登入狀態，請再次確認是否要登出目前所有裝置。' };
    return now.sessions.activeCount === 0
      ? { tone: 'info', title: '狀態已重新整理：此帳號目前沒有活躍 Session', text: '無法確認先前強制登出的執行結果；Session 也可能已自然到期或由對方自行登出。' }
      : { tone: 'info', title: '狀態已重新整理：此帳號目前仍有活躍 Session', text: '可能是撤銷沒有送達，或對方之後又重新登入。如仍需強制登出，請再按一次並重新確認；再次執行會登出目前所有裝置。' };
  }
  const current = kind === 'mcp' ? data.mcpTokens.find(t => t.id === a.id)
    : kind === 'oauth' ? data.oauthGrants.find(g => g.grantId === a.id)
    : (data as HouseholdDetail).pendingInvitations.find(i => i.id === a.id);
  if (!current) return goneFeedback(kind,cancelled);
  if (cancelled) {
    if (JSON.stringify(current) === a.fingerprint) return;
    return { tone: 'info', title: '項目狀態已變更，已取消原本的確認', text: '最新資料與開啟確認時不同。如仍需處理，請依最新狀態再按一次並重新確認。' };
  }
  return { tone: 'info', title: '狀態已重新整理：此項目目前仍然有效', text: '無法確認先前的撤銷請求是否已送達。如仍需撤銷，請再按一次「撤銷」並重新確認。' };
}
