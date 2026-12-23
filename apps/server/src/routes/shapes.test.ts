import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { fetchShape } from './shapes';

describe('fetchShape', () => {
  const url = new URL('http://electric:3000/v1/shape?table=notes&offset=-1');
  const failed = (code: string, nested = false) => {
    const socket = Object.assign(new Error(`read ${code}`), { code });
    return new TypeError('fetch failed', {
      cause: nested ? Object.assign(new Error('other side closed'), { cause: socket }) : socket,
    });
  };

  it('answers although the connection it was sent on is closed under it', async () => {
    // As Electric does with one it has kept idle too long: accepts the read, then hangs up.
    let reads = 0;
    const electric = createServer((request, response) => {
      reads += 1;
      if (reads === 2) request.socket.destroy();
      else response.end('[]');
    });
    await new Promise<void>((resolve) => electric.listen(0, '127.0.0.1', resolve));
    try {
      const shape = new URL(`http://127.0.0.1:${(electric.address() as AddressInfo).port}/`);
      expect(await (await fetchShape(shape)).text()).toBe('[]');
      expect(await (await fetchShape(shape)).text()).toBe('[]');
      expect(reads).toBe(3);
    } finally {
      electric.closeAllConnections();
      electric.close();
    }
  });

  it.each([
    ['ECONNRESET', false],
    ['UND_ERR_SOCKET', false],
    ['EPIPE', false],
    ['ECONNRESET', true],
  ])('reads again once after a stale socket fails with %s (nested: %s)', async (code, nested) => {
    const answer = new Response('[]', { status: 200 });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(failed(code, nested))
      .mockResolvedValueOnce(answer);
    expect(await fetchShape(url, fetcher)).toBe(answer);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, url);
  });

  it('fails when the fresh connection fails too', async () => {
    const second = failed('ECONNRESET');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(failed('ECONNRESET'))
      .mockRejectedValueOnce(second)
      .mockResolvedValue(new Response('[]'));
    await expect(fetchShape(url, fetcher)).rejects.toBe(second);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a refused connection', failed('ECONNREFUSED')],
    ['an abort', new DOMException('This operation was aborted', 'AbortError')],
    ['an error with no cause', new TypeError('fetch failed')],
  ])('does not read again after %s', async (_, error) => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(error);
    await expect(fetchShape(url, fetcher)).rejects.toBe(error);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('passes an error response through without reading again', async () => {
    const answer = new Response('{}', { status: 500 });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(answer);
    expect(await fetchShape(url, fetcher)).toBe(answer);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
