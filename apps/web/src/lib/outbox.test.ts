import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const USER = 'user-1';
const mocks = vi.hoisted(() => ({ createColumn: vi.fn(), createNote: vi.fn() }));

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
}));
// A stream that never brings anything back, as while the connection is poor.
vi.mock('./shapeFetch', () => ({ shapeFetch: () => new Promise<Response>(() => {}) }));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
}));
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  api: {
    createBoardColumn: ({ name }: { name: string }) => mocks.createColumn(name),
    createNote: mocks.createNote,
  },
}));

let collections: typeof import('./collections');
let status: typeof import('./syncStatus');
let localStore: typeof import('./localStore');

/** Loads the page. The outbox in IndexedDB is all that is left of the one before. */
async function load() {
  // The tab before has closed, so its lock is free.
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: unknown, run: (lock: object) => unknown) => run({}),
    },
  });
  vi.resetModules();
  status = await import('./syncStatus');
  localStore = await import('./localStore');
  collections = await import('./collections');
}

function addColumn(name: string) {
  const { boardColumnsCollection, write } = collections;
  const transaction = write(() =>
    boardColumnsCollection.insert({ id: name, userId: USER, name, color: 'gray', position: 'a0' }),
  );
  // Its failure is the outbox's to handle.
  transaction.isPersisted.promise.catch(() => {});
  return transaction;
}

const stored = () => localStore.queuedWriteIds(USER);
const sent = () => mocks.createColumn.mock.calls.map(([name]) => name);

afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  mocks.createColumn.mockReset().mockResolvedValue({ txid: 7 });
  mocks.createNote.mockReset().mockResolvedValue({ txid: 8 });
  await load();
});

it('is done with a write once the server has it, not once it streams back', async () => {
  addColumn('Later');
  await vi.waitFor(() => expect(sent()).toEqual(['Later']));
  await vi.waitFor(async () => expect(await stored()).toEqual([]));
  expect(status.getSyncStatus().pending).toBe(0);
  // Still shown here until the stream takes over.
  expect(collections.boardColumnsCollection.has('Later')).toBe(true);
  // The tab closes meanwhile. The next must not send it over somebody's newer change.
  await load();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(sent()).toEqual(['Later']);
});

it('keeps a write the server has not confirmed', async () => {
  mocks.createColumn.mockRejectedValue(new TypeError('Failed to fetch'));
  const { id } = addColumn('Later');
  await vi.waitFor(() => expect(sent()).toEqual(['Later']));
  expect(await stored()).toEqual([id]);
  mocks.createColumn.mockResolvedValue({ txid: 7 });
  await load();
  await vi.waitFor(() => expect(sent()).toEqual(['Later', 'Later']));
  await vi.waitFor(async () => expect(await stored()).toEqual([]));
});

it('counts a write as stored that the server had before the outbox was looked at', async () => {
  const transaction = addColumn('Later');
  await vi.waitFor(async () => expect(await stored()).toEqual([]));
  // Its stream may take far longer than the caller, such as a closing editor, should wait.
  const waited = collections.waitForWriteStored(transaction).then(() => 'stored');
  const late = new Promise((resolve) => setTimeout(() => resolve('waiting'), 500));
  expect(await Promise.race([waited, late])).toBe('stored');
});

it('restores a version only once the note’s own changes have streamed back', async () => {
  const id = '019bd4c0-0000-7000-8000-000000000001';
  let stream = (_: boolean) => {};
  vi.spyOn(collections.notesCollection.utils, 'awaitTxId').mockReturnValue(
    new Promise((resolve) => {
      stream = resolve;
    }),
  );
  collections.write(() =>
    collections.notesCollection.insert({
      id,
      userId: USER,
      content: [],
      color: 'default',
      status: null,
      isPinned: false,
      isArchived: false,
      position: 'a0',
      hiddenLinks: [],
      galleryPreviewUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }),
  );
  await vi.waitFor(async () => expect(await stored()).toEqual([]));
  const synced = vi.fn();
  const waiting = collections.waitForNoteWritesSynced(id).then(synced);
  await collections.waitForNoteWritesSynced('another-note');
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(synced).not.toHaveBeenCalled();
  stream(true);
  await waiting;
});

it('signs out although the outbox cannot be read', async () => {
  const { IDBDatabase } = await import('fake-indexeddb');
  const { transaction } = IDBDatabase.prototype;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    if (this.name.startsWith('catch-outbox-'))
      throw new DOMException('The database connection is closing', 'InvalidStateError');
    return transaction.apply(this, args);
  });
  const deleted = vi.spyOn(indexedDB, 'deleteDatabase');
  await collections.clearLocalData();
  expect(deleted).toHaveBeenCalledWith(`catch-outbox-${USER}`);
});
