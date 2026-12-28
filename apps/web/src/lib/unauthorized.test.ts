import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@catch/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A 401 can come from something in front of the server, which says nothing of the session (ADR 0013).

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({ getAuthToken: () => 'token', getSignedInUser: () => null }));

const NOTE = '0199a0a0-0000-7000-8000-000000000001';
const SHAPE = 'https://catch.example/api/shapes/notes';
const mark = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };
const range = { min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION };

/** What answers each kind of request. */
let checked: () => Response | Promise<Response>;
let session: () => Response | Promise<Response>;
let data: (path: string) => Response | Promise<Response>;
const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  if (pathname === '/api/compatibility') return checked();
  if (pathname === '/api/auth/get-session') return session();
  return data(pathname);
});
const asked = (path: string) =>
  fetcher.mock.calls.filter(([input]) => String(input).endsWith(path)).length;

/** The same answer for a backup's upload, which does not go through `fetch`. */
class FakeUpload {
  status = 0;
  responseText = '';
  headers = new Headers();
  upload = {};
  onload = () => {};
  open() {}
  setRequestHeader() {}
  getResponseHeader(name: string) {
    return this.headers.get(name);
  }
  async send() {
    const response = await data('/api/admin/backups/upload');
    this.status = response.status;
    this.responseText = await response.text();
    this.headers = response.headers;
    this.onload();
  }
}

const proxys = () => new Response('<html><h1>401</h1></html>', { status: 401 });
const servers = () => Response.json({ error: 'Unauthorized' }, { status: 401, headers: mark });
const oldServers = () => Response.json({ error: 'Unauthorized' }, { status: 401 });
const standing = () => Response.json({ user: { id: 'ann' }, session: {} }, { headers: mark });
const ended = () => Response.json(null, { headers: mark });

beforeEach(() => {
  vi.resetModules();
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('XMLHttpRequest', FakeUpload);
  checked = () => Response.json(range, { headers: mark });
  session = standing;
  data = proxys;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function app() {
  const { api, ApiError } = await import('./api');
  const { compatibleFetchAsOther, compatibleShapeFetch } = await import('./compatibility');
  const { getSyncStatus } = await import('./syncStatus');
  const headers = { Authorization: 'Bearer token' };
  const requests = {
    'a synced table': () => {
      const stop = new AbortController();
      // One that waits for a sign-in does not settle by itself.
      setTimeout(() => stop.abort(new Error('Waits for a sign-in')), 200);
      return compatibleShapeFetch(SHAPE, { headers, signal: stop.signal });
    },
    'a change': () => api.deleteNote(NOTE),
    'an upload': () => api.uploadAttachment(NOTE, new Blob(['a'])),
  };
  const fails = (kind: keyof typeof requests): Promise<unknown> =>
    requests[kind]().then(
      () => expect.unreachable(),
      (error: unknown) => error,
    );
  return { fails, ApiError, compatibleFetchAsOther, compatibleShapeFetch, getSyncStatus };
}

const kinds = ['a synced table', 'a change', 'an upload'] as const;

it.each(kinds)('takes a proxy’s 401 to %s for a server out of reach', async (kind) => {
  const { fails, getSyncStatus } = await app();
  // As `fetch` fails without a connection, which every caller tries again.
  const error = await fails(kind);
  expect(error).toBeInstanceOf(TypeError);
  // Some pages show it.
  expect(error).toHaveProperty('message', 'Failed to fetch');
  expect(getSyncStatus().signedOut).toBe(false);
});

it.each(kinds)('ends the session at once over the server’s own 401 to %s', async (kind) => {
  data = servers;
  const { fails, getSyncStatus } = await app();
  await fails(kind);
  expect(getSyncStatus().signedOut).toBe(true);
  expect(asked('/get-session')).toBe(0);
});

it.each(kinds)('ends the session at once over an older server’s 401 to %s', async (kind) => {
  checked = () => Response.json(range);
  data = oldServers;
  const { fails, getSyncStatus } = await app();
  await fails(kind);
  expect(getSyncStatus().signedOut).toBe(true);
  expect(asked('/get-session')).toBe(0);
});

it.each(kinds)('finds an ended session behind a proxy’s own 401 page to %s', async (kind) => {
  session = ended;
  const { fails, getSyncStatus } = await app();
  await fails(kind);
  expect(getSyncStatus().signedOut).toBe(true);
});

it.each([
  ['the proxy too', proxys],
  ['a sign-in page', () => new Response('<html></html>')],
  ['nothing', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a server without its database', () => Response.json(null, { status: 500, headers: mark })],
])('keeps the session when asking about it is answered by %s', async (_name, answer) => {
  session = answer;
  const { fails, getSyncStatus } = await app();
  expect(await fails('a change')).toBeInstanceOf(TypeError);
  expect(getSyncStatus().signedOut).toBe(false);
});

it('stays offline while a proxy refuses the tables but lets the check through', async () => {
  const { fails, compatibleShapeFetch, getSyncStatus } = await app();
  await fails('a synced table');
  expect(getSyncStatus().offline).toBe(true);
  // The next try asks the check first, which works.
  await fails('a synced table');
  expect(getSyncStatus().offline).toBe(true);
  data = () => new Response('[]', { headers: { ...mark, 'electric-handle': '1' } });
  expect((await compatibleShapeFetch(SHAPE)).status).toBe(200);
  expect(getSyncStatus()).toMatchObject({ offline: false, signedOut: false });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('is no longer offline once the server holds a table’s request, as while nothing changes', async () => {
  const { fails, compatibleShapeFetch, getSyncStatus } = await app();
  await fails('a synced table');
  data = () => new Promise(() => {});
  const held = new AbortController();
  void compatibleShapeFetch(SHAPE, { signal: held.signal }).catch(() => {});
  await wait(1000);
  expect(getSyncStatus().offline).toBe(true);
  await vi.waitFor(() => expect(getSyncStatus().offline).toBe(false), { timeout: 3000 });
  held.abort();
});

it('stays offline while the server is slow to say whether the session stands', async () => {
  const { fails, compatibleShapeFetch, getSyncStatus } = await app();
  await fails('a synced table');
  session = () => new Promise(() => {});
  const held = new AbortController();
  const refused = compatibleShapeFetch(SHAPE, { signal: held.signal });
  await wait(2500);
  expect(getSyncStatus().offline).toBe(true);
  // Nor does a request that is called off wait for that.
  held.abort(new Error('Called off'));
  await expect(refused).rejects.toThrow('Called off');
});

describe('once some tables that a proxy refused are let through', () => {
  const OTHER = 'https://catch.example/api/shapes/tags';
  const held = () => new Promise<Response>(() => {});
  const answered = () => new Response('[]', { headers: { ...mark, 'electric-handle': '1' } });
  /** Lets the notes through, whose request the server holds, and still refuses the tags. */
  const notesHeld = (path: string) => (path.endsWith('/notes') ? held() : proxys());

  /** Both tables have been refused. */
  async function refused() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { compatibleShapeFetch, getSyncStatus } = await app();
    const { areTablesTurnedAway } = await import('./compatibility');
    const ask = (url: string, signal?: AbortSignal) => {
      const answer = compatibleShapeFetch(url, { signal });
      answer.catch(() => {});
      return answer;
    };
    const stops = { [SHAPE]: new AbortController(), [OTHER]: new AbortController() };
    for (const [url, { signal }] of Object.entries(stops))
      await expect(ask(url, signal)).rejects.toBeInstanceOf(TypeError);
    const isAway = () => {
      const { offline } = getSyncStatus();
      expect(areTablesTurnedAway()).toBe(offline);
      return offline;
    };
    expect(isAway()).toBe(true);
    return { ask, stops, isAway };
  }

  it('counts one although the server is being asked about the session for a change', async () => {
    const { ask, stops, isAway } = await refused();
    stops[OTHER]?.abort();
    data = notesHeld;
    void ask(SHAPE);
    await vi.advanceTimersByTimeAsync(1900);
    session = () => new Promise(() => {});
    const { api } = await import('./api');
    void api.deleteNote(NOTE).catch(() => {});
    await vi.advanceTimersByTimeAsync(200);
    expect(asked(`/api/notes/${NOTE}`)).toBe(1);
    expect(isAway()).toBe(false);
  });

  it('counts one although the server is being asked about the session for another', async () => {
    const { ask, isAway } = await refused();
    data = notesHeld;
    void ask(SHAPE);
    await vi.advanceTimersByTimeAsync(1900);
    let answerSession = () => {};
    session = () =>
      new Promise((resolve) => {
        answerSession = () => resolve(standing());
      });
    const other = ask(OTHER);
    await vi.advanceTimersByTimeAsync(200);
    answerSession();
    await expect(other).rejects.toBeInstanceOf(TypeError);
    expect(isAway()).toBe(true);
    // The notes are not asked for again, so only the time that has passed says that they are held.
    data = answered;
    await ask(OTHER);
    expect(isAway()).toBe(false);
  });

  it('stays offline until the last of them is', async () => {
    const { ask, isAway } = await refused();
    data = notesHeld;
    void ask(SHAPE);
    await vi.advanceTimersByTimeAsync(2100);
    expect(isAway()).toBe(true);
    await expect(ask(OTHER)).rejects.toBeInstanceOf(TypeError);
    data = held;
    void ask(OTHER);
    await vi.advanceTimersByTimeAsync(1900);
    expect(isAway()).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(isAway()).toBe(false);
  });

  it('does not wait for one that is no longer asked for', async () => {
    const { ask, stops, isAway } = await refused();
    stops[OTHER]?.abort();
    data = notesHeld;
    void ask(SHAPE);
    await vi.advanceTimersByTimeAsync(2100);
    expect(isAway()).toBe(false);
  });

  it('stays offline as a page returns from the background, until one is', async () => {
    const { ask, stops, isAway } = await refused();
    for (const stop of Object.values(stops)) stop.abort('pause-stream');
    const { checkCompatibility } = await import('./compatibility');
    await checkCompatibility(true);
    expect(isAway()).toBe(true);
    data = answered;
    await ask(SHAPE);
    expect(isAway()).toBe(false);
  });

  it('does not count the time that the check before the request takes', async () => {
    const { ask, stops, isAway } = await refused();
    stops[OTHER]?.abort();
    let answerCheck = () => {};
    checked = () =>
      new Promise((resolve) => {
        answerCheck = () => resolve(Response.json(range, { headers: mark }));
      });
    data = held;
    void ask(SHAPE);
    await vi.advanceTimersByTimeAsync(9000);
    expect(isAway()).toBe(true);
    answerCheck();
    await vi.advanceTimersByTimeAsync(1900);
    expect(isAway()).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(isAway()).toBe(false);
  });
});

it('is no longer offline once the server itself says that Electric is down', async () => {
  const { fails, compatibleShapeFetch, getSyncStatus } = await app();
  await fails('a synced table');
  data = () => Response.json({ error: 'No Electric' }, { status: 502, headers: mark });
  expect((await compatibleShapeFetch(SHAPE)).status).toBe(502);
  expect(getSyncStatus().offline).toBe(false);
});

it('leaves it to a change that waits to say that the server can be reached again', async () => {
  const { fails, compatibleShapeFetch, getSyncStatus } = await app();
  const { addPendingWrite } = await import('./syncStatus');
  const { onServerBack } = await import('./compatibility');
  const back = vi.fn();
  onServerBack(back);
  addPendingWrite('queued');
  await fails('a synced table');
  expect(back).not.toHaveBeenCalled();
  data = () => new Response('[]', { headers: { ...mark, 'electric-handle': '1' } });
  await compatibleShapeFetch(SHAPE);
  expect(getSyncStatus().offline).toBe(true);
  // Which has the outbox send it now.
  expect(back).toHaveBeenCalledOnce();
});

it('goes by the same for a backup that is uploaded', async () => {
  const { getSyncStatus } = await app();
  const { serverBackups, BackupRequestError } = await import('./serverBackups');
  const upload = () => serverBackups.upload(new Blob(['a']), () => {});
  await expect(upload()).rejects.toBeInstanceOf(TypeError);
  expect(getSyncStatus().signedOut).toBe(false);
  data = servers;
  await expect(upload()).rejects.toBeInstanceOf(BackupRequestError);
  expect(getSyncStatus().signedOut).toBe(true);
});

it('never takes a 401 to another account for one to this page’s', async () => {
  const { compatibleFetchAsOther, getSyncStatus } = await app();
  const ask = () =>
    compatibleFetchAsOther('https://catch.example/api/push/subscriptions', {
      headers: { Authorization: 'Bearer other' },
    });
  for (const answer of [proxys, servers]) {
    data = answer;
    expect((await ask()).status).toBe(401);
  }
  expect(getSyncStatus().signedOut).toBe(false);
  expect(asked('/get-session')).toBe(0);
});

it('asks once for all requests that a proxy refuses together, and each time anew', async () => {
  const { fails } = await app();
  await Promise.all([fails('a change'), fails('a change'), fails('an upload')]);
  expect(asked('/get-session')).toBe(1);
  await fails('a change');
  expect(asked('/get-session')).toBe(2);
});

it('does not ask again for a request that left before the last answer', async () => {
  const { fails, getSyncStatus } = await app();
  // The browser holds some requests back until others are answered.
  let answerLate = () => {};
  data = () =>
    new Promise((resolve) => {
      answerLate = () => resolve(proxys());
    });
  const late = fails('a change');
  await vi.waitFor(() => expect(asked(`/api/notes/${NOTE}`)).toBe(1));
  data = proxys;
  await fails('an upload');
  answerLate();
  expect(await late).toBeInstanceOf(TypeError);
  expect(asked('/get-session')).toBe(1);
  expect(getSyncStatus().signedOut).toBe(false);
});

it('checks whether the server is there before it sends more', async () => {
  const { fails } = await app();
  await fails('a change');
  checked = proxys;
  await fails('a change');
  expect(asked(`/api/notes/${NOTE}`)).toBe(1);
});

it('believes a server that was put back to an older version since the last check', async () => {
  const { fails, getSyncStatus } = await app();
  data = oldServers;
  await fails('a change');
  expect(getSyncStatus().signedOut).toBe(false);
  checked = () => Response.json(range);
  await fails('a change');
  expect(getSyncStatus().signedOut).toBe(true);
});
