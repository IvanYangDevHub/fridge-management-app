/** Fired on window whenever an app request never reached the server (§1.4: the app goes offline). */
export const NETWORK_ERROR_EVENT = 'fresh-days:network-error';
/** Fired on window whenever an app request is answered 401 (§3.3: the offline hint and list caches are cleared). */
export const UNAUTHORIZED_EVENT = 'fresh-days:unauthorized';

/** fetch() rejects with a TypeError when the request never reached the server; an abort is a DOMException instead. */
export const isNetworkError = (error: unknown) => error instanceof TypeError;

/** fetch() for the app's own API: tells the app when the network is gone or the session has ended. */
export async function appFetch(...request: Parameters<typeof fetch>) {
  let response: Response;
  try {
    response = await fetch(...request);
  } catch (error) {
    if (isNetworkError(error)) window.dispatchEvent(new Event(NETWORK_ERROR_EVENT));
    throw error;
  }
  if (response.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  return response;
}
