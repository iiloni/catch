import { type HistoryCapture, type HistoryVersion, SUPPORTED_API_PROTOCOLS } from '@catch/shared';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const USER = 'user-1';
const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  close: () => {},
  request: vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `removed:${userId}`,
}));
vi.mock('./shapeFetch', () => ({ shapeFetch: () => new Promise<Response>(() => {}) }));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
}));
vi.mock('@tanstack/offline-transactions', async (original) => {
  const module = await original<typeof import('@tanstack/offline-transactions')>();
  const startOfflineExecutor: typeof module.startOfflineExecutor = (config) => {
    const executor = module.startOfflineExecutor(config);
    mocks.close = () => executor.dispose();
    return executor;
  };
  return { ...module, startOfflineExecutor };
});
vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  const api = Object.fromEntries(
    Object.keys(module.api).map((name) => [
      name,
      (...args: unknown[]) => mocks.request(name, ...args),
    ]),
  );
  return { ...module, api };
});

const uuid = (last: number) => `019bd4c0-0000-7000-8000-${String(last).padStart(12, '0')}`;
const [noteId, tab, otherTab] = [uuid(1), uuid(2), uuid(3)];
const capture = (last: number, text: string, changes: Partial<HistoryCapture> = {}) =>
  ({
    id: uuid(last),
    noteId,
    kind: 'note',
    epoch: noteId,
    originId: tab,
    capturedAt: new Date(last),
    reason: 'edit',
    representation: 'snapshot',
    parentId: null,
    depth: 0,
    contentKey: text.repeat(64),
    payloadKey: text.repeat(64),
    readingKey: null,
    sourceKey: null,
    format: 1,
    data: 'AAAA',
    ...changes,
  }) satisfies HistoryCapture;

/** As the server keeps versions: of one origin, nothing that is not newer than its last. */
let saved: HistoryVersion[];
let last: Map<string, string>;
let sent: string[];
/** Whether the server itself can be reached, past what is in front of it. */
let isThere = true;
const save = ({ originId, ...version }: HistoryCapture) => {
  sent.push(version.id);
  if (version.id <= (last.get(originId) ?? ''))
    return { txid: null, versionId: null, version: null };
  last.set(originId, version.id);
  if (saved[0]?.contentKey === version.contentKey)
    return { txid: null, versionId: saved[0].id, version: saved[0] };
  const kept = { ...version, sequence: saved.length + 1, receivedAt: new Date() };
  saved.unshift(kept);
  return { txid: null, versionId: kept.id, version: kept };
};
const ids = () => saved.map(({ id }) => id).reverse();

let collections: typeof import('./collections');
let storage: typeof import('./historyStorage');
beforeEach(async () => {
  saved = [];
  last = new Map();
  sent = [];
  isThere = true;
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', async () =>
    isThere
      ? new Response(JSON.stringify(SUPPORTED_API_PROTOCOLS))
      : new Response('<p>Sign in to this network</p>'),
  );
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_name: string, _options: unknown, run: (lock: object) => unknown) =>
        Promise.resolve(run({})),
      query: async () => ({ held: [] }),
    },
  });
  mocks.toast.mockReset();
  mocks.request.mockReset().mockImplementation(async (name, _noteId, body) => {
    if (name === 'captureHistory') return save(body as HistoryCapture);
    if (name === 'history')
      return {
        summary: {
          id: noteId,
          userId: USER,
          kind: 'note',
          epoch: noteId,
          contentToken: noteId,
          latestCaptureId: null,
          versionCount: saved.length,
          updatedAt: new Date(),
        },
        versions: saved,
        nextCursor: null,
      };
    if (name === 'historyVersion')
      return {
        epoch: noteId,
        versions: saved
          .filter(({ id }) => id === body)
          .map((row) => ({ ...row, format: 1, data: 'AAAA' })),
      };
    return { txid: null };
  });
  vi.resetModules();
  mocks.close();
  collections = await import('./collections');
  storage = await import('./historyStorage');
});
afterEach(() => vi.unstubAllGlobals());

const stage = (each: HistoryCapture) => storage.stageFrozenHistory(each, each);
async function send(id: string) {
  const { noteHistoryCollection: history, write } = collections;
  await write(() => {
    if (history.has(noteId))
      history.update(noteId, (draft) => {
        draft.latestCaptureId = id;
      });
    else
      history.insert({
        id: noteId,
        userId: USER,
        kind: 'note',
        epoch: noteId,
        contentToken: noteId,
        latestCaptureId: id,
        versionCount: 0,
        updatedAt: new Date(),
      });
  }).isPersisted.promise;
}

it('sends the versions its tab could not send before a newer one', async () => {
  for (const each of [capture(10, 'a'), capture(11, 'b'), capture(12, 'c')]) await stage(each);
  await stage(capture(9, 'd', { originId: otherTab }));
  await send(uuid(12));
  expect(ids()).toEqual([uuid(10), uuid(11), uuid(12)]);
  // Another tab queues those too, as it takes the outbox over.
  await send(uuid(10));
  await send(uuid(11));
  expect(sent).toEqual([uuid(10), uuid(11), uuid(12)]);
  expect(await storage.getHistoryRecord(uuid(9))).toMatchObject({ pending: true });
});

it('keeps the newer version waiting while an earlier one cannot be sent', async () => {
  await stage(capture(10, 'a'));
  await stage(capture(11, 'b'));
  mocks.request.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const sending = send(uuid(11));
  await vi.waitFor(() => expect(mocks.request).toHaveBeenCalled());
  expect(ids()).toEqual([]);
  window.dispatchEvent(new Event('online'));
  await sending;
  expect(ids()).toEqual([uuid(10), uuid(11)]);
});

it('starts over with an earlier version that a sign-out held back, and is not offline for that', async () => {
  const { ChangeHeldError } = await import('./heldChanges');
  const { getSyncStatus, subscribeToSyncStatus } = await import('./syncStatus');
  await stage(capture(10, 'a'));
  await stage(capture(11, 'b'));
  const server = mocks.request.getMockImplementation()!;
  let isHeld = true;
  mocks.request.mockImplementation(async (name, ...args) => {
    if (name === 'captureHistory' && isHeld) {
      isHeld = false;
      throw new ChangeHeldError();
    }
    return server(name, ...args);
  });
  const offline: boolean[] = [];
  const stop = subscribeToSyncStatus(() => offline.push(getSyncStatus().offline));
  await send(uuid(11));
  stop();
  expect(isHeld).toBe(false);
  expect(ids()).toEqual([uuid(10), uuid(11)]);
  expect(offline).not.toContain(true);
});

it('has the server save a version that it passed over for a newer one', async () => {
  // An app before this one sent the newer one first.
  save(capture(12, 'c'));
  await stage(capture(11, 'b'));
  await send(uuid(11));
  expect(ids()).toEqual([uuid(12), uuid(11)]);
  expect(await storage.getHistoryRecord(uuid(11))).toMatchObject({
    pending: false,
    rejected: false,
    capture: { originId: tab },
    version: { id: uuid(11) },
  });
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each([
  ['its last one', []],
  ['an earlier one', [capture(12, 'c')]],
])('adds nothing for a version whose answer was lost, sent again as %s', async (_name, newer) => {
  await stage(capture(11, 'b'));
  for (const each of [capture(11, 'b'), ...newer]) save(each);
  const before = ids();
  await send(uuid(11));
  expect(ids()).toEqual(before);
  expect(await storage.getHistoryRecord(uuid(11))).toMatchObject({
    pending: false,
    version: { id: uuid(11) },
  });
});

it('adds nothing when the answer to sending it under its own origin is lost too', async () => {
  save(capture(12, 'c'));
  await stage(capture(11, 'b'));
  const answer = mocks.request.getMockImplementation()!;
  let isLost = false;
  mocks.request.mockImplementation(async (...args) => {
    const result = await answer(...args);
    if (isLost || ids().length < 2) return result;
    isLost = true;
    throw new TypeError('Failed to fetch');
  });
  const sending = send(uuid(11));
  await vi.waitFor(() => expect(isLost).toBe(true));
  window.dispatchEvent(new Event('online'));
  await sending;
  expect(ids()).toEqual([uuid(12), uuid(11)]);
});

it('adds nothing, and keeps the order, when the full device cannot note that one was sent', async () => {
  await stage(capture(10, 'a'));
  await stage(capture(11, 'b'));
  const { put } = IDBObjectStore.prototype;
  let failures = 0;
  const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    const [value] = args as [{ id?: string; pending?: boolean }];
    if (value.id === uuid(10) && value.pending === false && failures++ === 0)
      throw new DOMException('Full', 'QuotaExceededError');
    return put.apply(this, args);
  });
  const sending = send(uuid(11));
  await vi.waitFor(() => expect(failures).toBe(1));
  expect(ids()).toEqual([uuid(10)]);
  await sending;
  full.mockRestore();
  expect(ids()).toEqual([uuid(10), uuid(11)]);
  expect(await storage.getHistoryRecord(uuid(10))).toMatchObject({
    pending: false,
    version: { id: uuid(10) },
  });
});

it('does not add an earlier version whose text the server has by now', async () => {
  // Another device went on from the text that this tab's first version has.
  save(capture(5, 'a', { originId: otherTab }));
  save(capture(6, 'd', { originId: otherTab }));
  for (const each of [capture(10, 'a'), capture(11, 'b'), capture(12, 'c')]) await stage(each);
  await send(uuid(12));
  expect(ids()).toEqual([uuid(5), uuid(6), uuid(11), uuid(12)]);
});

it('does not bring back a version that expired after its answer was lost', async () => {
  await stage(capture(11, 'b'));
  save(capture(11, 'b'));
  save(capture(12, 'c'));
  saved.pop();
  await send(uuid(11));
  expect(ids()).toEqual([uuid(12)]);
  expect(await storage.getHistoryRecord(uuid(11))).toMatchObject({ pending: false, version: null });
});

it.each([
  ['the server', 400, true],
  ['something in front of it', 403, false],
])('sends the others past one that %s turns down', async (_name, code, refused) => {
  const { ApiError } = await import('./api');
  const answer = mocks.request.getMockImplementation()!;
  let isTurnedDown = true;
  mocks.request.mockImplementation(async (name, ...args) => {
    if (isTurnedDown && name === 'captureHistory' && (args[1] as HistoryCapture).id === uuid(10))
      throw new ApiError(code, '{"error":"Refused"}', refused);
    return answer(name, ...args);
  });
  await stage(capture(10, 'a'));
  await stage(capture(11, 'b'));
  await send(uuid(11));
  expect(ids()).toEqual([uuid(11)]);
  expect(await storage.getHistoryRecord(uuid(10))).toMatchObject({ pending: true });
  isTurnedDown = false;
  await send(uuid(10));
  expect(ids()).toEqual([uuid(11), uuid(10)]);
});

it('keeps the order past a sign-in page that is gone a moment later', async () => {
  const { ApiError } = await import('./api');
  await stage(capture(10, 'a'));
  await stage(capture(11, 'b'));
  isThere = false;
  mocks.request.mockRejectedValueOnce(new ApiError(403, 'Sign in to this network', false));
  const sending = send(uuid(11));
  await vi.waitFor(() => expect(mocks.request).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(sent).toEqual([]);
  isThere = true;
  window.dispatchEvent(new Event('online'));
  await sending;
  expect(ids()).toEqual([uuid(10), uuid(11)]);
});

it('does not send a version that the user discarded with a newer one', async () => {
  const { ApiError } = await import('./api');
  const { getSyncStatus } = await import('./syncStatus');
  const answer = mocks.request.getMockImplementation()!;
  let isBlocked = true;
  mocks.request.mockImplementation(async (name, ...args) => {
    if (isBlocked && name === 'captureHistory') throw new ApiError(403, 'Not allowed', false);
    return answer(name, ...args);
  });
  await stage(capture(10, 'a'));
  const discarding = expect(send(uuid(10))).rejects.toThrow();
  await vi.waitFor(() => expect(getSyncStatus().blocked).not.toBeNull());
  await stage(capture(11, 'b'));
  const sending = send(uuid(11));
  isBlocked = false;
  expect(await collections.discardBlockedWrite(getSyncStatus().blocked!.id)).toBe('discarded');
  await discarding;
  await sending;
  expect(sent).toEqual([uuid(11)]);
  expect(await storage.getHistoryRecord(uuid(10))).toMatchObject({ rejected: true });
});
