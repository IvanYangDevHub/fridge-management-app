export const OAUTH_AUTHORIZE_PATH = '/oauth/authorize';
const OAUTH_NAME_DISPLAY_MAX = 60;

export function cleanName(name: string) {
  const text = name.replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, '').replace(/\s+/g, ' ').trim();
  const points = Array.from(text);
  return points.length > OAUTH_NAME_DISPLAY_MAX ? points.slice(0, OAUTH_NAME_DISPLAY_MAX).join('') + '…'
    : text || '未命名的應用程式';
}

export const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

function callback(value: string) {
  // URL normalizes away empty userinfo and fragments. Reject them before parsing.
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\\\s]+(?:[/?][^#\\\s]*)?$/i.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  return (url.protocol === 'https:' || loopback(url)) ? url : null;
}

export type Household = { id: string; name: string; role: string };
export type Context = {
  userId: string; clientId: string; clientName: string; redirectUri: string;
  state: string | null; scopes: string[]; households: Household[];
};

export function parameters(query: URLSearchParams) {
  return {
    clientId: query.get('client_id'), redirectUri: query.get('redirect_uri'), state: query.get('state'),
    codeChallenge: query.get('code_challenge'), codeChallengeMethod: query.get('code_challenge_method'),
    scope: query.get('scope'), resource: query.get('resource'),
  };
}

export function invalidContext(context: Context, query: URLSearchParams) {
  if (!context.clientId || !Array.isArray(context.scopes) || context.scopes.length !== 1 || context.scopes[0] !== 'mcp') return 'invalid_scope';
  const keys = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];
  const request = parameters(query);
  if (keys.some((key) => query.getAll(key).length > 1) || context.clientId !== request.clientId ||
    context.state !== request.state || !request.codeChallenge || !request.codeChallengeMethod) return 'invalid_request';
  const url = callback(context.redirectUri);
  if (!url || context.redirectUri !== request.redirectUri || ['code', 'error', 'state'].some((key) => url.searchParams.has(key))) return 'invalid_redirect';
  return '';
}

export function validReturn(context: Context, target: string, approved: boolean) {
  const original = callback(context.redirectUri);
  const result = callback(target);
  if (!original || !result || original.origin !== result.origin || original.pathname !== result.pathname) return false;
  // Compare decoded pairs in order, including duplicates and empty values.
  const pairs = [...original.searchParams];
  const actual = [...result.searchParams];
  if (pairs.some(([key, value], i) => ['code', 'error', 'state'].includes(key) ||
    actual[i]?.[0] !== key || actual[i][1] !== value)) return false;
  const extra = new URLSearchParams(actual.slice(pairs.length));
  if (extra.get('state') !== context.state || extra.size !== (context.state === null ? 1 : 2)) return false;
  return approved ? !!extra.get('code') : extra.get('error') === 'access_denied';
}
