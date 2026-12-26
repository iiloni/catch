import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = 'user-1';
const mocks = vi.hoisted(() => ({ toast: vi.fn(), createTag: vi.fn() }));

vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  getAccounts: () => [{ user: { id: USER } }],
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `removed:${userId}`,
}));
vi.mock('./shapeFetch', () => ({ shapeFetch: () => new Promise<Response>(() => {}) }));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
}));

vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  return { ...module, api: { ...module.api, createTag: mocks.createTag } };
});

beforeEach(() => vi.resetModules());
afterEach(() => vi.restoreAllMocks());

it('signs out although the outbox cannot be read', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  // No other tab keeps the outbox.
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: unknown, run: (lock: object) => unknown) => run({}),
    },
  });
  const { clearLocalData } = await import('./collections');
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
  await clearLocalData();
  expect(deleted).toHaveBeenCalledWith(`catch-outbox-${USER}`);
});

describe('an outbox that could not be read as the app opened', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (_name: string, _options: unknown, run: (lock: object) => unknown) =>
          run({}),
      },
    });
    mocks.createTag.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  const create = async (name: string) => {
    const { tagsCollection, write } = await import('./collections');
    const { uuidv7 } = await import('uuidv7');
    write(() => {
      const tag = { id: uuidv7(), userId: USER, name, parentId: null, icon: null, color: null };
      tagsCollection.insert(tag);
    }).isPersisted.promise.catch(() => {});
  };

  it.each([
    ['the connection returns', () => window.dispatchEvent(new Event('online'))],
    ['the app comes back', () => document.dispatchEvent(new Event('visibilitychange'))],
  ])('is read again when %s, and what it holds is sent', async (_, happen) => {
    const { createOutboxStorage } = await import('./localStore');
    mocks.createTag.mockRejectedValue(new TypeError('Failed to fetch'));
    await create('Kitchen');
    const before = createOutboxStorage(USER);
    let queued: [key: string, value: string][] = [];
    await vi.waitFor(async () => {
      const [key = ''] = await before.keys();
      const value = await before.get(key);
      if (value) queued = [[key, value]];
      expect(queued).toHaveLength(1);
    });

    // A page that opens over it. The one before still tries to send its own.
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const store = await import('./localStore');
    const outbox = store.createOutboxStorage(USER);
    for (const [key, value] of queued) await outbox.set(key, value.replaceAll('Kitchen', 'Pantry'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { IDBDatabase } = await import('fake-indexeddb');
    const unreadable = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => {
      throw new DOMException('The database connection is closing', 'InvalidStateError');
    });
    const { tagsCollection } = await import('./collections');
    const names = () => [...tagsCollection.values()].map(({ name }) => name);
    expect(names()).toEqual([]);

    unreadable.mockRestore();
    const sent = () => mocks.createTag.mock.calls.filter(([{ name }]) => name === 'Pantry');
    mocks.createTag.mockResolvedValue({ txid: null });
    happen();
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    await vi.waitFor(async () => expect(await outbox.keys()).toEqual([]));
    happen();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent()).toHaveLength(1);
  });
});

describe('a sign-out in another tab that is cut short', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (_name: string, _options: unknown, run: (lock: object) => unknown) =>
          run({}),
        query: async () => ({ held: [] }),
      },
    });
    mocks.createTag.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('leaves what this tab has queued, though it deleted the outbox', async () => {
    mocks.createTag.mockRejectedValue(new TypeError('Failed to fetch'));
    const { resumeOutbox, tagsCollection, write } = await import('./collections');
    const { deleteOutbox, queuedWriteIds } = await import('./localStore');
    const { uuidv7 } = await import('uuidv7');
    const { id } = write(() => {
      const base = { userId: USER, parentId: null, icon: null, color: null };
      tagsCollection.insert({ ...base, id: uuidv7(), name: 'Kitchen' });
    });
    await vi.waitFor(async () => expect(await queuedWriteIds(USER)).toEqual([id]));

    localStorage.setItem(`removed:${USER}`, 'true');
    deleteOutbox(USER);
    await vi.waitFor(async () => expect(await queuedWriteIds(USER)).toEqual([]));
    localStorage.removeItem(`removed:${USER}`);
    await resumeOutbox();
    expect(await queuedWriteIds(USER)).toEqual([id]);

    mocks.createTag.mockClear();
    mocks.createTag.mockResolvedValue({ txid: null });
    await resumeOutbox();
    await vi.waitFor(() => expect(mocks.createTag).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect(await queuedWriteIds(USER)).toEqual([]));
  });

  it('is dropped before a page that opens then sends what it finds', async () => {
    localStorage.setItem(`removed:${USER}`, 'true');
    await import('./collections');
    expect(localStorage.getItem(`removed:${USER}`)).toBeNull();
  });
});

describe('a change sent without the outbox, which another tab has', () => {
  const otherTab = 'Catch is open in another tab, and only that tab can save changes offline.';
  type Lock = (lock: object | null) => unknown;
  /** Whether another tab has the outbox, and how this one hears that it has gone. */
  let isTaken = true;
  let inLine: Lock[] = [];

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    mocks.toast.mockReset();
    mocks.createTag.mockReset();
    isTaken = true;
    inLine = [];
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: (name: string, options: { ifAvailable?: boolean }, run: Lock) => {
          if (!name.startsWith('catch-outbox-')) return Promise.resolve(run({}));
          if (options.ifAvailable) return Promise.resolve(run(isTaken ? null : {}));
          inLine.push(run);
          return new Promise(() => {});
        },
        query: async () => ({ held: [] }),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function open() {
    const { tagsCollection, write } = await import('./collections');
    const { getSyncStatus } = await import('./syncStatus');
    const { uuidv7 } = await import('uuidv7');
    const create = (name: string) =>
      write(() => {
        const tag = { id: uuidv7(), userId: USER, name, parentId: null, icon: null, color: null };
        tagsCollection.insert(tag);
      }).isPersisted.promise;
    /** The tab with the outbox has gone, and this one has it with its next change. */
    const takeOver = async () => {
      isTaken = false;
      inLine.shift()?.({});
      mocks.createTag.mockResolvedValueOnce({ txid: null });
      await create('Next');
      expect(getSyncStatus().sharedTab).toBe(false);
    };
    /** Makes a change whose answer never comes, until the connection is lost. */
    const sendDirectly = async () => {
      let lose = () => {};
      mocks.createTag.mockReturnValueOnce(
        new Promise((_, reject) => {
          lose = () => reject(new TypeError('Failed to fetch'));
        }),
      );
      const created = create('Garden');
      created.catch(() => {});
      await vi.waitFor(() => expect(mocks.createTag).toHaveBeenCalledOnce());
      return async () => {
        lose();
        await expect(created).rejects.toThrow('Server unreachable');
      };
    };
    expect(getSyncStatus().sharedTab).toBe(true);
    return { sendDirectly, takeOver };
  }

  it('is said to be so although this tab has it by the time that fails', async () => {
    const { sendDirectly, takeOver } = await open();
    const lose = await sendDirectly();
    await takeOver();
    await lose();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: otherTab,
    });
  });

  it('is said to be so too if it was made before that tab was back', async () => {
    const { sendDirectly, takeOver } = await open();
    inLine.shift()?.({});
    const lose = await sendDirectly();
    await vi.waitFor(() => expect(inLine).toHaveLength(1));
    await takeOver();
    await lose();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: otherTab,
    });
  });
});
