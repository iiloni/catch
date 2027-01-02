import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientDomain, fetchClient, isRegisteredRedirect, registrationSchema } from './clients';

const { lookup, get } = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock('node:dns', async (original) => ({ ...(await original<object>()), lookup }));
vi.mock('node:https', () => ({ default: { get } }));
afterEach(() => vi.resetAllMocks());

let names = 0;
const newId = () => `https://app${++names}.example/client.json`;

/** Has the site behind every name answer with this, from these addresses. */
function serve(
  id: string,
  document: object = {},
  { status = 200, headers = {}, addresses = ['93.184.215.14'] } = {},
) {
  lookup.mockImplementation((_host, _options, done) =>
    done(
      null,
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    ),
  );
  get.mockImplementation((url: URL, options, answer) => {
    const request = new EventEmitter();
    // As the socket does, which connects to whatever its lookup gives it.
    options.lookup(url.hostname, { all: true }, (error: Error | null) => {
      if (error) return queueMicrotask(() => request.emit('error', error));
      const response = Object.assign(new PassThrough(), {
        statusCode: status,
        headers: { 'content-type': 'application/json', ...headers },
      });
      response.end(
        JSON.stringify({
          client_id: id,
          client_name: 'An app',
          redirect_uris: ['https://app.example/callback'],
          ...document,
        }),
      );
      queueMicrotask(() => answer(response));
    });
    return request;
  });
}

describe('what an app’s site says about it', () => {
  it('is read, and kept for as long as the site allows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const id = newId();
      serve(id, {}, { headers: { 'cache-control': 'public, max-age=120' } });
      const client = { name: 'An app', redirects: ['https://app.example/callback'] };
      expect(await fetchClient(id)).toEqual(client);
      expect(await fetchClient(id)).toEqual(client);
      expect(get).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(121_000);
      await fetchClient(id);
      expect(get).toHaveBeenCalledTimes(2);

      const unkept = newId();
      serve(unkept, {}, { headers: { 'cache-control': 'no-store' } });
      await fetchClient(unkept);
      await fetchClient(unkept);
      expect(get).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is accepted from an app that can do without a secret', async () => {
    const id = newId();
    // ChatGPT’s, which names both.
    serve(id, {
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    });
    await expect(fetchClient(id)).resolves.toBeDefined();
  });

  it.each([
    ['is about another app', { client_id: 'https://other.example/client.json' }, {}],
    ['has no name', { client_name: undefined }, {}],
    ['has a name that hides something', { client_name: 'Claude\u202e' }, {}],
    ['sends answers to a script', { redirect_uris: ['javascript:alert(1)'] }, {}],
    ['needs a secret', { token_endpoint_auth_method: 'client_secret_basic' }, {}],
    ['needs a key', { token_endpoint_auth_methods_supported: ['private_key_jwt'] }, {}],
    ['is too long', { more: 'x'.repeat(40_000) }, {}],
    ['is a web page', {}, { headers: { 'content-type': 'text/html' } }],
    ['is missing', {}, { status: 404 }],
  ])('is refused when it %s', async (_why, document, answer) => {
    const id = newId();
    serve(id, document, answer);
    await expect(fetchClient(id)).rejects.toThrow();
    expect(get).toHaveBeenCalledOnce();
  });

  it('is never fetched from where the site sends the server on to', async () => {
    const id = newId();
    serve(id, {}, { status: 302, headers: { location: 'https://elsewhere.example/client.json' } });
    await expect(fetchClient(id)).rejects.toThrow('Too many redirects');
    expect(get).toHaveBeenCalledOnce();
  });

  it.each([['127.0.0.1'], ['10.0.0.8'], ['100.64.0.1'], ['169.254.169.254'], ['fd00::1']])(
    'is never fetched from %s, whatever name leads there',
    async (address) => {
      const id = newId();
      serve(id, {}, { addresses: [address] });
      await expect(fetchClient(id)).rejects.toThrow('private address');
    },
  );

  it.each([
    'http://app.example/client.json',
    'https://app.example',
    'https://app.example/',
    'https://app.example/a/../client.json',
    'https://app.example/client.json?x=1',
    'https://app.example/client.json#x',
    'https://user@app.example/client.json',
    'https://127.0.0.1/client.json',
    'https://[::1]/client.json',
    `https://app.example/${'a'.repeat(2100)}`,
  ])('is not looked for at %s', async (id) => {
    await expect(fetchClient(id)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it('is fetched for only so many apps at once', async () => {
    get.mockImplementation(() => new EventEmitter());
    const waiting = Array.from({ length: 8 }, () => fetchClient(newId()));
    await expect(fetchClient(newId())).rejects.toThrow('Too many');
    for (const { value } of get.mock.results) value.emit('error', new Error('gone'));
    expect((await Promise.allSettled(waiting)).every(({ status }) => status === 'rejected')).toBe(
      true,
    );
    const id = newId();
    serve(id);
    await expect(fetchClient(id)).resolves.toBeDefined();
  });
});

describe('where an app may have its answer sent', () => {
  it('is an address it registered, to the letter', () => {
    const registered = ['https://app.example/callback'];
    expect(isRegisteredRedirect('https://app.example/callback', registered)).toBe(true);
    for (const other of [
      'https://app.example/callback/',
      'https://app.example/callback?x=1',
      'https://app.example:8443/callback',
      'https://app.example.evil.example/callback',
      'http://app.example/callback',
      '',
    ])
      expect(isRegisteredRedirect(other, registered)).toBe(false);
  });

  it('can be any port of the same computer', () => {
    // As Claude Code registers them.
    const registered = ['http://localhost/callback', 'http://127.0.0.1/callback?a=1'];
    expect(isRegisteredRedirect('http://localhost:53682/callback', registered)).toBe(true);
    expect(isRegisteredRedirect('http://127.0.0.1:53682/callback?a=1', registered)).toBe(true);
    for (const other of [
      'http://localhost:53682/other',
      'http://127.0.0.1:53682/callback',
      'http://localhost:53682@evil.example/callback',
      'http://localhost.evil.example/callback',
      'https://localhost:53682/callback',
      'http://[::1]:53682/callback',
    ])
      expect(isRegisteredRedirect(other, registered)).toBe(false);
  });

  it.each([
    'http://app.example/callback',
    'javascript:alert(1)',
    'myapp://callback',
    'https://app.example/callback#part',
    'https://user:pw@app.example/callback',
    'not an address',
  ])('can never be registered as %s', (uri) => {
    expect(registrationSchema.safeParse({ redirect_uris: [uri] }).success).toBe(false);
  });
});

it('names a site only for an app whose site vouches for it', () => {
  expect(clientDomain('https://claude.ai/oauth/client.json')).toBe('claude.ai');
  expect(clientDomain('0199a0a0-0000-7000-8000-00000000000b')).toBeNull();
});
