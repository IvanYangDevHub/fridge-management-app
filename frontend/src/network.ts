/** Fired on window whenever an app request never reached the server (§1.4: the app goes offline). */
export const NETWORK_ERROR_EVENT = 'fresh-days:network-error';
/** Fired on window whenever an app request is answered 401 (§3.3: the offline hint and list caches are cleared). */
export const UNAUTHORIZED_EVENT = 'fresh-days:unauthorized';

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
 * so it never goes out with a newer account's credentials.
 */
export async function currentFetch(current: () => boolean, ...request: Parameters<typeof fetch>) {
  const signal = request[1]?.signal;
  const live = () => !signal?.aborted && current();
  if (!current()) throw new DOMException('The request is no longer current.', 'AbortError');
  let response: Response;
  try {
    response = await fetch(...request);
  } catch (error) {
    if (isNetworkError(error) && live()) window.dispatchEvent(new Event(NETWORK_ERROR_EVENT));
    throw error;
  }
  if (response.status === 401 && live()) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  return response;
}
