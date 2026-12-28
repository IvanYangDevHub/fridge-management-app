/** #64: the name and portrait are global to the account; an older answer may lack them, so they are optional here. */
export type Session = { userId: string; email: string; canClaimLegacy: boolean; displayName?: string; avatarId?: string; isAdmin?: boolean };
/** A display name React can render as it is: a string, or none (an older answer may lack the name). */
const isDisplayField = (value: unknown) => value == null || typeof value === 'string';
/**
 * A session answer the app may hold: a real account ID, an email string (`users.email` is never null, and the household
 * account card falls back to it for the name) and a name /admin can render as it is. Anything else is a failed read: it
 * neither clears another account's data, switches the account nor opens the app.
 * It lives apart from AuthApp so the lazily loaded /admin chunk can apply the same rule before a revocation without
 * importing the main app.
 */
export const isSession = (value: unknown): value is Session => {
  const session = value as Partial<Session> | null;
  return typeof session?.userId === 'string' && session.userId !== ''
    && isDisplayField(session.displayName) && typeof session.email === 'string';
};
