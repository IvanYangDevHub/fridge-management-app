/** Fired on window whenever an app request never reached the server (§1.4: the app goes offline). */
export const NETWORK_ERROR_EVENT = 'fresh-days:network-error';
/** Fired on window whenever an app request is answered 401 (§3.3: the offline hint and list caches are cleared). */
export const UNAUTHORIZED_EVENT = 'fresh-days:unauthorized';

/**
 * A request's `current()` that belongs to a reconnect run: `run` is that run's own `live()`. Its network error is
 * then known to be the run's own failure (the run fails, with its retry) rather than another request finding the
 * network gone (see useConnection).
 */
export type RunCheck = (() => boolean) & { run?: () => boolean; signedOut?: true };
/** `check`, marked as sent by the reconnect run whose `live()` is `run`. */
export const forRun = (run: () => boolean, check: () => boolean): RunCheck => Object.assign(check, { run });
/**
 * `check` for a request sent while signed out (a signed-out visitor checking the sign-in again): its 401 is the expected
 * answer, not a session ending, so it fires no unauthorized event and the caller handles it itself.
 */
export const signedOut = (check: () => boolean): RunCheck => Object.assign(check, { signedOut: true as const });

/** fetch() rejects with a TypeError when the request never reached the server; an abort is a DOMException instead. */
export const isNetworkError = (error: unknown) => error instanceof TypeError;

/**
 * fetch() for the app's own API: tells the app when the network is gone or the session has ended, unless the request
 * was aborted first (its caller has already moved on).
 */
export function appFetch(...request: Parameters<typeof fetch>) {
  return currentFetch(() => true, ...request);
}

/**
 * appFetch for a request the app may have moved on from by the time it is answered (signed out, another account,
 * another household, a newer read): the network and 401 events fire only while `current()` still holds and the
 * request's signal is not aborted, checked before the event is sent, so a late answer tells the newer app nothing.
 * A request whose `current()` no longer holds when it would be sent (a read-back, a re-read or a check following an
 * answer that came after the sign-out, another account or the page's end) is not sent at all: it rejects as aborted,
 * so it never goes out with a newer account's credentials. The network event's `detail` is the run that sent the
 * request (`current.run`, or `current` itself, which a list read of a reconnect is).
 */
export async function currentFetch(current: RunCheck, ...request: Parameters<typeof fetch>) {
  const signal = request[1]?.signal;
  const live = () => !signal?.aborted && current();
  if (!current()) throw new DOMException('The request is no longer current.', 'AbortError');
  let response: Response;
  try {
    response = await fetch(...request);
  } catch (error) {
    // The event names the reconnect run the request was sent by, if any (its `live()`), so the run can tell its own.
    if (isNetworkError(error) && live()) window.dispatchEvent(new CustomEvent(NETWORK_ERROR_EVENT, { detail: current.run ?? current }));
    throw error;
  }
  if (response.status === 401 && !current.signedOut && live()) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  return response;
}
