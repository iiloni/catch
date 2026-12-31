import { uuidv7 } from 'uuidv7';
import { catchUp } from './catchUp';
import { canTellOfReturn, compatibleShapeFetch } from './compatibility';

/**
 * Reads a shape past the browser's cache. An answer kept from an earlier start says "up to date"
 * without the rows added since, so a collection would be ready without a note that exists.
 *
 * It also keeps HTTP development sync from occupying every browser connection, and has a table that
 * failed say at once when it gets through again (ADR 0007).
 */
export const shapeFetch: typeof fetch = catchUp.follow(async (input, options) => {
  const init: RequestInit = { ...options, cache: 'no-store' };
  const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
  if (url.searchParams.get('live') !== 'true') return compatibleShapeFetch(input, init);
  if (import.meta.env.DEV && url.protocol === 'http:') {
    // Wait on the device, where the delay consumes no connection. Catch-up requests stay fast.
    await aSecond(init.signal ?? (input instanceof Request ? input.signal : undefined));
    const cursor = uuidv7();
    url.searchParams.set('cache-buster', cursor);
    return readNow(input, init, url, cursor);
  }
  // A server that is back holds a live request for some 20 seconds while nothing changes, and until it
  // is answered nothing tells the outbox. The next one, after the answer to this, is live again.
  if (canTellOfReturn(url.pathname))
    return readNow(input, init, url, url.searchParams.get('cursor') ?? '');
  return compatibleShapeFetch(input, init);
});

function aSecond(signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason);
    };
    const timer = setTimeout(finish, 1000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** Reads from a live request's handle and offset without holding the connection open for new rows. */
async function readNow(input: RequestInfo | URL, init: RequestInit, url: URL, cursor: string) {
  url.searchParams.delete('live');
  url.searchParams.delete('live_sse');
  url.searchParams.delete('experimental_live_sse');
  const response = await compatibleShapeFetch(
    input instanceof Request ? new Request(url, input) : url,
    init,
  );
  if (!response.ok) return response;
  // Electric validates this header for live requests. Non-live reads omit it, so supply
  // an opaque cache cursor while keeping the actual shape handle and offset unchanged.
  const headers = new Headers(response.headers);
  headers.set('electric-cursor', cursor);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
