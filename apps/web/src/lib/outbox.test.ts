import { API_PROTOCOL_VERSION } from '@catch/shared';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = 'user-1';
const spoken = { min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION };
const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  createTag: vi.fn(),
  /** The open page's own: the mocked module outlives a page load, and so would what it imports. */
  createOnlineDetector: null as typeof import('./localStore').createOnlineDetector | null,
}));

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
  createOnlineDetector: () => mocks.createOnlineDetector?.(),
}));

vi.mock('./attachmentFiles', async (original) => ({
  ...(await original<typeof import('./attachmentFiles')>()),
  getAttachmentBlob: async () => new Blob(['four']),
  markAttachmentUploaded: async () => {},
}));

vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  return { ...module, api: { ...module.api, createTag: mocks.createTag } };
});

let closePage = () => {};

/** Closes the page before, which would go on sending what it has queued, and forgets its modules. */
async function newPage() {
  closePage();
  vi.resetModules();
  // One that still holds changes for a sign-out would send them in a later test.
  const listening: EventListenerOrEventListenerObject[] = [];
  const listen = EventTarget.prototype.addEventListener.bind(window);
  window.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'storage') listening.push(listener);
    listen(type, listener, options);
  };
  const stopListening = () => {
    for (const listener of listening) window.removeEventListener('storage', listener);
  };
  closePage = stopListening;
  const store = await vi.importActual<typeof import('./localStore')>('./localStore');
  mocks.createOnlineDetector = () => {
    const detector = store.createOnlineDetector();
    closePage = () => {
      stopListening();
      detector.isOnline = () => false;
      detector.dispose();
    };
    return detector;
  };
}

beforeEach(newPage);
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
  await clearLocalData(async () => true);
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
    [
      'the server is back',
      async () => {
        const { checkCompatibility } = await import('./compatibility');
        vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
        await checkCompatibility(true).catch(() => {});
        vi.stubGlobal('fetch', async () => new Response(JSON.stringify(spoken)));
        await checkCompatibility(true);
      },
    ],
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

    // A page that opens over it.
    vi.stubGlobal('indexedDB', new IDBFactory());
    await newPage();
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
    await happen();
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    await vi.waitFor(async () => expect(await outbox.keys()).toEqual([]));
    await happen();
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

// Each loads the app anew, which takes long on a busy machine.
describe('a server that comes back while the device keeps its connection', {
  timeout: 20_000,
}, () => {
  type Lock = (lock: object | null) => unknown;
  let collections: typeof import('./collections');
  let compatibility: typeof import('./compatibility');
  let status: typeof import('./syncStatus');
  /** Whether another tab has the outbox, and how this one hears that it has gone. */
  let isTaken = false;
  let inLine: Lock[] = [];
  /** What gets no answer: tables by name, `tags` the changes, and `compatibility` the check. */
  const failing = new Set<string>();

  const lost = () => Promise.reject(new TypeError('Failed to fetch'));
  const check = () => compatibility.checkCompatibility(true).catch(() => {});
  /** Sends a change as the app does, after the check. */
  const request = async () => {
    await compatibility.compatibleFetch('https://catch.example/api/tags', { method: 'POST' });
    return { txid: null };
  };
  /** Has a table ask once, without the tries that follow. */
  const ask = (table: string) =>
    compatibility.compatibleShapeFetch(`https://catch.example/api/shapes/${table}`).catch(() => {});
  const sent = () => mocks.createTag.mock.calls.map(([{ name }]) => name);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const stored = async () => (await import('./localStore')).queuedWriteIds(USER);

  async function open() {
    await newPage();
    status = await import('./syncStatus');
    compatibility = await import('./compatibility');
    collections = await import('./collections');
  }

  async function create(name: string) {
    const { uuidv7 } = await import('uuidv7');
    const base = { userId: USER, parentId: null, icon: null, color: null };
    collections
      .write(() => {
        collections.tagsCollection.insert({ ...base, id: uuidv7(), name });
      })
      .isPersisted.promise.catch(() => {});
    // They are sent by when they were made.
    await pass(1);
  }

  /** Two changes that wait for half a minute or more, since the first has failed so often. */
  async function waitLong() {
    mocks.createTag.mockImplementation(lost);
    await create('Kitchen');
    await create('Garden');
    await pass(20_000);
    expect(await stored()).toHaveLength(2);
    // Right after a try, so that the next is far off.
    const tries = sent().length;
    while (sent().length === tries) await pass(1000);
    mocks.createTag.mockClear();
  }

  /** As another tab marks the account, or takes the mark off. */
  const mark = (value: string | null) => {
    if (value === null) localStorage.removeItem(`removed:${USER}`);
    else localStorage.setItem(`removed:${USER}`, value);
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
  };
  /** From now on the server takes each change. */
  const takes = () => mocks.createTag.mockReset().mockResolvedValue({ txid: null });

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    failing.clear();
    isTaken = false;
    inLine = [];
    mocks.toast.mockReset();
    takes();
    vi.stubGlobal('fetch', async (url: string) => {
      const name = url.split('/').at(-1) ?? '';
      if (failing.has(name)) return lost();
      return name === 'compatibility'
        ? new Response(JSON.stringify(spoken))
        : new Response('[]', { headers: { 'electric-handle': 'log' } });
    });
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
    await open();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('gets the waiting changes at once, in order, and none before', async () => {
    failing.add('compatibility');
    await waitLong();
    for (let second = 0; second < 30; second += 1) {
      await check();
      await pass(1000);
    }
    expect(sent()).toEqual([]);

    takes();
    failing.clear();
    await check();
    await pass(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    expect(await stored()).toEqual([]);
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false });
  });

  it('is not taken for a connection: the device is offline until a change gets through', async () => {
    failing.add('notes');
    await waitLong();
    await ask('notes');
    const { retryingShape } = await import('./shapeRetry');
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const waiting = vi.fn<typeof fetch>().mockImplementation(lost);
    const controller = new AbortController();
    const stopped = retryingShape(waiting)('https://catch.example/api/shapes/reminders', {
      signal: controller.signal,
    }).catch(() => {});
    await pass(8000);
    waiting.mockClear();

    let answer = () => {};
    takes().mockReturnValueOnce(
      new Promise((resolve) => {
        answer = () => resolve({ txid: null });
      }),
    );
    failing.clear();
    await ask('notes');
    await pass(100);
    expect(sent()).toEqual(['Kitchen']);
    expect(status.getSyncStatus()).toMatchObject({ pending: 2, offline: true });
    // A table that gets through must not hurry one that keeps failing.
    expect(waiting).not.toHaveBeenCalled();
    answer();
    await pass(100);
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false });
    controller.abort();
    await stopped;
  });

  /** Has the next try sent on one return, and leaves the server away again until `returns`. */
  async function losesTry(end: Promise<never>) {
    failing.add('compatibility');
    await waitLong();
    await check();
    takes().mockImplementationOnce(async () => {
      await request();
      return end;
    });
    failing.clear();
    await check();
    await pass(100);
    expect(sent()).toEqual(['Kitchen']);
    failing.add('compatibility');
    await check();
    await pass(30_000);
    failing.clear();
    await check();
  }

  it('tries once more when it comes back during a try that then fails', async () => {
    let lose = () => {};
    const end = new Promise<never>((_, reject) => {
      lose = () => reject(new DOMException('Timed out', 'TimeoutError'));
    });
    await losesTry(end);
    lose();
    await pass(100);
    expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
  });

  it('tries once more also when the device cannot store that the try failed', async () => {
    let lose = () => {};
    const end = new Promise<never>((_, reject) => {
      lose = () => reject(new DOMException('Timed out', 'TimeoutError'));
    });
    await losesTry(end);
    const { IDBObjectStore } = await import('fake-indexeddb');
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    lose();
    await pass(100);
    expect(full).toHaveBeenCalled();
    expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
  });

  it('sends the next change once when the try under way got through, also if that fails', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    let answer = () => {};
    mocks.createTag.mockReset().mockImplementation(lost);
    mocks.createTag.mockImplementationOnce(async () => {
      await request();
      return new Promise((resolve) => {
        answer = () => resolve({ txid: null });
      });
    });
    await check();
    await pass(100);
    failing.add('compatibility');
    await check();
    await pass(30_000);
    failing.clear();
    await check();
    answer();
    await pass(500);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it('tries no more once the account is signing out by the time the try fails', async () => {
    let lose = () => {};
    const end = new Promise<never>((_, reject) => {
      lose = () => reject(new DOMException('Timed out', 'TimeoutError'));
    });
    await losesTry(end);
    localStorage.setItem(`removed:${USER}`, 'true');
    lose();
    await pass(100);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('tries once when it comes back while the outbox waits, also if that fails', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    await check();
    await pass(5000);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets one try of a change whose own check finds it back, also if that fails', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    failing.add('tags');
    mocks.createTag.mockReset().mockImplementation(request);
    // The outbox's next try is the first to ask.
    while (sent().length === 0) await pass(1000);
    await pass(5000);
    expect(sent()).toEqual(['Kitchen']);
  });

  it.each(['notes', 'compatibility'])(
    'gets the waiting changes at once although %s had failed and returned before them',
    async (name) => {
      const answered = () => (name === 'compatibility' ? check() : ask(name));
      failing.add(name);
      await answered();
      failing.delete(name);
      await answered();
      mocks.createTag.mockImplementation(lost);
      failing.add(name);
      await create('Kitchen');
      // After tries at 0, 1, 3 and 7 seconds or a little later, the next is at 15.
      await pass(11_000);
      await answered();
      takes();
      failing.delete(name);
      await answered();
      await pass(100);
      expect(sent()).toEqual(['Kitchen']);
    },
  );

  /** Sends the next change, whose answer never comes, until `lose` ends it. */
  function hangs() {
    let lose = () => {};
    mocks.createTag.mockReset().mockImplementation(lost);
    mocks.createTag.mockImplementationOnce(async () => {
      await request();
      return new Promise((_, reject) => {
        lose = () => reject(new TypeError('Failed to fetch'));
      });
    });
    return () => lose();
  }
  /** Has the check, or a table, fail once and then get through. */
  async function comesBack(name: string) {
    const answered = () => (name === 'compatibility' ? check() : ask(name));
    failing.add(name);
    await answered();
    failing.delete(name);
    await answered();
  }
  /** Has the device fail to store what the outbox changes next, and only that. */
  async function failToStoreOnce() {
    const { IDBObjectStore } = await import('fake-indexeddb');
    return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
  }

  it.each(['notes', 'compatibility'])(
    'gets a change at once although %s returned just before, once what waited then got through',
    async (name) => {
      const answered = () => (name === 'compatibility' ? check() : ask(name));
      for (const change of ['Kitchen', 'Garden']) {
        mocks.createTag.mockReset().mockImplementation(lost);
        failing.add(name);
        await create(change);
        // After tries at 0, 1, 3 and 7 seconds or a little later, the next is at 15.
        await pass(11_000);
        await answered();
        takes();
        failing.delete(name);
        await answered();
        await pass(100);
        expect(sent()).toEqual([change]);
      }
    },
  );

  it('gets a change at once although a return before it was held back until just then', async () => {
    mocks.createTag.mockImplementation(lost);
    await create('Kitchen');
    await comesBack('compatibility');
    await comesBack('compatibility');
    takes();
    window.dispatchEvent(new Event('online'));
    await pass(100);
    expect(sent()).toEqual(['Kitchen']);
    await pass(10_000);
    // Made while its requests alone fail, and still waiting as the 30 seconds are over.
    mocks.createTag.mockReset().mockImplementation(lost);
    await create('Garden');
    await pass(25_000);
    failing.add('compatibility');
    await check();
    takes();
    failing.clear();
    await check();
    await pass(100);
    expect(sent()).toEqual(['Garden']);
  });

  it('gets the next change at once although it returned while the one before streamed', async () => {
    mocks.createTag.mockImplementation(lost);
    await create('Kitchen');
    await create('Garden');
    // The stream never brings it, so the next waits for 30 seconds.
    mocks.createTag.mockReset().mockImplementation(lost);
    mocks.createTag.mockResolvedValueOnce({ txid: 7 });
    window.dispatchEvent(new Event('online'));
    await pass(20_000);
    expect(sent()).toEqual(['Kitchen']);
    await comesBack('compatibility');
    // The next is tried after 10 more, and at 1, 3 and 7 seconds after that.
    await pass(21_000);
    expect(sent().length).toBeGreaterThan(2);
    failing.add('compatibility');
    await check();
    takes();
    failing.clear();
    await check();
    await pass(100);
    expect(sent()).toEqual(['Garden']);
  });

  it.each([403, 500])(
    'gets a change that it answers with %i again although the device could not store that',
    async (code) => {
      const { ApiError } = await import('./api');
      mocks.createTag.mockImplementationOnce(async () => {
        await failToStoreOnce();
        throw new ApiError(code, 'No');
      });
      await create('Kitchen');
      await pass(5000);
      expect(sent()).toEqual(['Kitchen', 'Kitchen']);
      expect(await stored()).toEqual([]);
    },
  );

  it.each([
    ['got through', false, false],
    ['got through', false, true],
    ['was refused', true, false],
    ['was refused', true, true],
  ])(
    'gets the next change although the device cannot remove the one that %s (refused: %s, with a return held back: %s)',
    async (_, isRefused, isHeldBack) => {
      await waitLong();
      if (isHeldBack) {
        await comesBack('compatibility');
        await pass(100);
        await comesBack('compatibility');
      }
      const { ApiError } = await import('./api');
      const { IDBObjectStore } = await import('fake-indexeddb');
      const remove = IDBObjectStore.prototype.delete;
      // What got through has left the outbox by the time the library removes it once more.
      let works = isRefused ? 0 : 1;
      const removed = vi.spyOn(IDBObjectStore.prototype, 'delete');
      removed.mockImplementation(function (this: IDBObjectStore, key) {
        works -= 1;
        if (works === -1) throw new DOMException('Could not write', 'UnknownError');
        return remove.call(this, key);
      });
      takes();
      if (isRefused) mocks.createTag.mockRejectedValueOnce(new ApiError(400, 'No', true));
      // By the outbox's own timer, which leaves none behind.
      while (sent().length === 0) await pass(1000);
      await pass(1000);
      expect(removed).toHaveBeenCalled();
      expect(sent()).toEqual(['Kitchen', 'Garden']);
      expect(status.getSyncStatus().pending).toBe(0);
    },
  );

  it('gets a change no more once another tab has deleted the outbox', async () => {
    await waitLong();
    (await import('./localStore')).deleteOutbox(USER);
    // The next try finds it gone.
    await pass(180_000);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets no second try of a change that left after a return which is told of later', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    await check();
    await pass(100);
    await comesBack('compatibility');
    // The outbox's own try, still on its way when the held back return is told of.
    const lose = hangs();
    window.dispatchEvent(new Event('online'));
    await pass(31_000);
    expect(sent()).toEqual(['Kitchen']);
    lose();
    await pass(500);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets no second try of a change that left after a table was back, told of later', async () => {
    await waitLong();
    await comesBack('notes');
    await pass(100);
    await comesBack('notes');
    const lose = hangs();
    window.dispatchEvent(new Event('online'));
    await pass(31_000);
    await ask('notes');
    expect(sent()).toEqual(['Kitchen']);
    lose();
    await pass(500);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets no second try of a write whose first change was through before it was back', async () => {
    mocks.createTag.mockImplementation(lost);
    const { uuidv7 } = await import('uuidv7');
    const base = { userId: USER, parentId: null, icon: null, color: null };
    collections
      .write(() => {
        for (const name of ['Kitchen', 'Garden'])
          collections.tagsCollection.insert({ ...base, id: uuidv7(), name });
      })
      .isPersisted.promise.catch(() => {});
    await pass(20_000);
    mocks.createTag
      .mockReset()
      .mockImplementation(request)
      .mockImplementationOnce(async () => {
        await request();
        // The server goes away, and is back by the check before the next change, which then fails.
        failing.add('compatibility');
        await check();
        failing.clear();
        failing.add('tags');
        return { txid: null };
      });
    while (sent().length === 0) await pass(1000);
    await pass(500);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it('gets a change that it fails on a few times a minute at most while tables fail', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    await waitLong();
    const tables = ['notes', 'reminders', 'attachments'];
    for (let second = 0; second < 120; second += 1) {
      for (const [index, table] of tables.entries())
        if ((second + index) % 2 === 0) failing.add(table);
        else failing.delete(table);
      await Promise.all(tables.map(ask));
      await pass(1000);
    }
    expect(sent().length).toBeLessThanOrEqual(6);
  });

  it.each([403, 500])(
    'gets a change that it answers with %i a few times a minute at most while it comes and goes',
    async (code) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const { ApiError } = await import('./api');
      mocks.createTag.mockRejectedValue(new ApiError(code, 'No'));
      await create('Kitchen');
      await pass(60_000);
      mocks.createTag.mockClear();
      for (let second = 0; second < 120; second += 1) {
        if (second % 2 === 0) failing.add('compatibility');
        else failing.delete('compatibility');
        await check();
        await pass(1000);
      }
      expect(sent().length).toBeLessThanOrEqual(6);
    },
  );

  it('gets nothing of an account that is signing out, and all of it if that is cut short', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    localStorage.setItem(`removed:${USER}`, 'true');
    takes();
    failing.clear();
    await check();
    await pass(1000);
    expect(sent()).toEqual([]);

    mark(null);
    void collections.resumeOutbox();
    await pass(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    expect(await stored()).toEqual([]);
  });

  describe('while its account signs out', () => {
    /** Has the server take changes, each once `answer` is called. */
    const holdAnswers = () => {
      const answers: (() => void)[] = [];
      mocks.createTag
        .mockReset()
        .mockImplementation(
          () => new Promise((resolve) => answers.push(() => resolve({ txid: null }))),
        );
      return () => answers.shift()?.();
    };

    it('does not get the next change once the one on its way is through', async () => {
      const answer = holdAnswers();
      await create('Kitchen');
      await create('Garden');
      await pass(100);
      expect(sent()).toEqual(['Kitchen']);
      mark('true');
      answer();
      await pass(60_000);
      expect(sent()).toEqual(['Kitchen']);

      // The account stays: at once, and no page has to load for it.
      takes();
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Garden']);
      expect(await stored()).toEqual([]);
    });

    it('does not get a second try that was due, and gets all in order if it stays', async () => {
      await waitLong();
      takes();
      mark('true');
      await pass(180_000);
      expect(sent()).toEqual([]);
      expect(await stored()).toHaveLength(2);
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Kitchen', 'Garden']);
      expect(await stored()).toEqual([]);
    });

    it('does not get one that waited for the compatibility check', async () => {
      const posted: string[] = [];
      let answerCheck = () => {};
      vi.stubGlobal('fetch', async (url: string) => {
        if (!url.endsWith('/compatibility')) {
          posted.push(url);
          return new Response('[]');
        }
        await new Promise<void>((resolve) => {
          answerCheck = resolve;
        });
        return new Response(JSON.stringify(spoken));
      });
      mocks.createTag.mockReset().mockImplementation(request);
      await create('Kitchen');
      await pass(100);
      expect(sent()).toEqual(['Kitchen']);
      mark('true');
      answerCheck();
      await pass(1000);
      expect(posted).toEqual([]);
      expect(await stored()).toHaveLength(1);
      mark(null);
      await pass(100);
      expect(posted).toEqual(['https://catch.example/api/tags']);
      expect(await stored()).toEqual([]);
    });

    it('does not get a file whose row it has taken', async () => {
      const asked: string[] = [];
      const row = Promise.withResolvers<void>();
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (url.endsWith('/compatibility')) return new Response(JSON.stringify(spoken));
        asked.push(`${init?.method} ${url.split('/').at(-1)}`);
        if (asked.length === 1) await row.promise;
        return new Response(JSON.stringify({ txid: null }));
      });
      const { uuidv7 } = await import('uuidv7');
      collections.write(() =>
        collections.attachmentsCollection.insert({
          id: uuidv7(),
          noteId: uuidv7(),
          userId: USER,
          name: 'receipt.pdf',
          mimeType: 'application/pdf',
          size: 4,
          kind: 'file',
          status: 'pending',
          sourceId: null,
          createdAt: new Date(),
          deletedAt: null,
        }),
      );
      await pass(100);
      expect(asked).toEqual(['POST attachments']);
      mark('true');
      row.resolve();
      await pass(60_000);
      expect(asked).toEqual(['POST attachments']);
      expect(await stored()).toHaveLength(1);
      // The server knows the row it has by its id, so that is asked for once more.
      mark(null);
      await pass(100);
      expect(asked).toEqual(['POST attachments', 'POST attachments', 'PUT content']);
      expect(await stored()).toEqual([]);
    });

    it('does not count what was held as tried', async () => {
      const answer = holdAnswers();
      await create('Kitchen');
      await create('Garden');
      await pass(100);
      mark('true');
      answer();
      await pass(60_000);
      const { createOutboxStorage } = await import('./localStore');
      const [key = ''] = await createOutboxStorage(USER).keys();
      expect(await createOutboxStorage(USER).get(key)).toContain('"retryCount":0');
      expect(status.getSyncStatus().offline).toBe(false);
      takes();
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Garden']);
    });

    it('gets nothing from a tab that takes the outbox over', async () => {
      await waitLong();
      vi.clearAllTimers();
      isTaken = true;
      await open();
      takes();
      mark('true');
      isTaken = false;
      inLine.shift()?.({});
      await pass(90_000);
      expect(sent()).toEqual([]);
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Kitchen', 'Garden']);
    });

    it('leaves no empty outbox in a tab that takes it over once the account has left', async () => {
      isTaken = true;
      await open();
      mark('true');
      indexedDB.deleteDatabase(`catch-outbox-${USER}`);
      isTaken = false;
      inLine.shift()?.({});
      await pass(20_000);
      const left = (await indexedDB.databases()).map(({ name }) => name);
      expect(left).not.toContain(`catch-outbox-${USER}`);
      mark(null);
    });

    it('gets nothing while the changes are counted, and all of them if it stays', async () => {
      await waitLong();
      takes();
      mark('counting 1');
      const { checkCompatibility } = await import('./compatibility');
      await checkCompatibility(true);
      await pass(90_000);
      expect(sent()).toEqual([]);
      // One made since is on the screen, but not among those that are counted.
      await create('Attic');
      await pass(100);
      expect(await stored()).toHaveLength(2);
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Kitchen', 'Garden', 'Attic']);
      expect(await stored()).toEqual([]);
    });

    it('gets what a tab without the outbox sends while they are counted', async () => {
      isTaken = true;
      await open();
      takes();
      mark('counting 1');
      await create('Kitchen');
      await pass(100);
      expect(sent()).toEqual(['Kitchen']);
      mark(null);
    });

    it('gets nothing more of a change that a tab without the outbox sends', async () => {
      isTaken = true;
      await open();
      const answer = holdAnswers();
      const { uuidv7 } = await import('uuidv7');
      const base = { userId: USER, parentId: null, icon: null, color: null };
      collections.write(() => {
        collections.tagsCollection.insert({ ...base, id: uuidv7(), name: 'Kitchen' });
        collections.tagsCollection.insert({ ...base, id: uuidv7(), name: 'Garden' });
      });
      await pass(100);
      mark('true');
      answer();
      await pass(1000);
      expect(sent()).toEqual(['Kitchen']);
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Kitchen', 'Garden']);
    });
  });

  describe('and the connection or the app comes back during a try', () => {
    const online = () => window.dispatchEvent(new Event('online'));
    const shown = () => document.dispatchEvent(new Event('visibilitychange'));
    const refused = async () => {
      const { ApiError } = await import('./api');
      throw new ApiError(403, 'Forbidden');
    };
    /** How often a change has left, and how often the server was asked whether it is there. */
    let left = 0;
    let checks = 0;
    /** What the check waits for. */
    let checking: Promise<unknown>;

    beforeEach(async () => {
      checking = Promise.resolve();
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/tags')) left += 1;
        if (!url.endsWith('/compatibility'))
          return failing.has(url.split('/').at(-1) ?? '')
            ? lost()
            : new Response('[]', { headers: { 'electric-handle': 'log' } });
        checks += 1;
        await checking;
        return new Response(JSON.stringify(spoken));
      });
      await waitLong();
      left = 0;
      checks = 0;
    });

    /** Has the next try end only when it is told to, and every later change get through. */
    function holdTry(end: () => Promise<unknown>) {
      const held = Promise.withResolvers<void>();
      takes()
        .mockImplementation(request)
        .mockImplementationOnce(async () => {
          await request();
          await held.promise;
          return end();
        });
      return held.resolve;
    }
    /** Holds the next check, until it is told how to end. */
    function holdCheck() {
      const held = Promise.withResolvers<void>();
      checking = held.promise;
      checking.catch(() => {});
      return held;
    }
    const until = async (happens: () => boolean) => {
      while (!happens()) await pass(1000);
    };

    it.each([
      ['is refused', 'the connection', refused, online],
      ['is refused', 'the app', refused, shown],
      ['is lost', 'the connection', lost, online],
      ['is lost', 'the app', lost, shown],
    ])('gets the change at once if that try %s (%s)', async (_, __, end, comesBack) => {
      const finish = holdTry(end);
      await until(() => left === 1);
      comesBack();
      await pass(100);
      expect(left).toBe(1);
      finish();
      await pass(200);
      expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
      expect(await stored()).toEqual([]);
      expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false, blocked: null });
    });

    it('gets it at once if that try asks whether the server is there, after a refusal', async () => {
      const finish = holdTry(refused);
      await until(() => left === 1);
      const check = holdCheck();
      finish();
      await pass(100);
      online();
      await pass(100);
      expect(left).toBe(1);
      check.resolve();
      await pass(200);
      expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
    });

    it('gets it at once if that try finds no server before it can send it', async () => {
      takes().mockImplementation(request);
      const check = holdCheck();
      await until(() => checks === 1);
      online();
      online();
      checking = Promise.resolve();
      check.reject(new TypeError('Failed to fetch'));
      await pass(200);
      expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
      expect(left).toBe(2);
    });

    it.each([
      ['refused', refused],
      ['lost', lost],
    ])('gets it once more at most, however often they do so (%s)', async (_, end) => {
      const finish = holdTry(end);
      await until(() => left === 1);
      for (let count = 0; count < 5; count += 1) {
        online();
        shown();
        await pass(100);
      }
      mocks.createTag.mockImplementation(async () => {
        await request();
        return end();
      });
      finish();
      await pass(20_000);
      expect(left).toBe(2);
    });

    it.each([
      ['is refused', () => Promise.resolve(), 1],
      ['finds no server', lost, 0],
    ])(
      'gets only the try that this starts if none is under way, and that %s',
      async (_, check, count) => {
        mocks.createTag.mockReset().mockImplementation(async () => {
          await request();
          return refused();
        });
        checking = check();
        checking.catch(() => {});
        online();
        await pass(20_000);
        expect(sent()).toEqual(['Kitchen']);
        expect(left).toBe(count);
      },
    );

    it('gets no second try of a change that had yet to leave', async () => {
      // The longest wait, after which the server is asked again whether it is there.
      vi.spyOn(Math, 'random').mockReturnValue(1);
      mocks.createTag.mockReset().mockImplementation(async () => {
        await request();
        return lost();
      });
      await until(() => left === 1);
      const check = holdCheck();
      const asked = checks;
      await until(() => checks > asked);
      online();
      await pass(100);
      expect(left).toBe(1);
      check.resolve();
      await pass(20_000);
      expect(left).toBe(2);
    });

    it('gets no second try of a write whose first change left before that, and got through', async () => {
      takes();
      online();
      await pass(200);
      expect(await stored()).toEqual([]);
      const first = Promise.withResolvers<void>();
      left = 0;
      mocks.createTag.mockReset().mockImplementation(async () => {
        await request();
        if (left > 1) return lost();
        await first.promise;
        return { txid: null };
      });
      const { uuidv7 } = await import('uuidv7');
      const base = { userId: USER, parentId: null, icon: null, color: null };
      vi.spyOn(Math, 'random').mockReturnValue(1);
      collections
        .write(() => {
          for (const name of ['Attic', 'Cellar'])
            collections.tagsCollection.insert({ ...base, id: uuidv7(), name });
        })
        .isPersisted.promise.catch(() => {});
      await vi.waitFor(() => expect(left).toBe(1));
      online();
      first.resolve();
      // The outbox itself tries again after a second or more.
      await pass(700);
      expect(sent()).toEqual(['Attic', 'Cellar']);
    });

    it('gets no second try when the connection is only lost', async () => {
      const finish = holdTry(lost);
      await until(() => left === 1);
      const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      // The Android app tells of either.
      online();
      connected.mockReturnValue(true);
      finish();
      await pass(20_000);
      expect(left).toBe(1);
    });

    it('gets no second try of a blocked change when only a table comes back', async () => {
      holdTry(refused)();
      mocks.createTag.mockImplementation(refused);
      await until(() => status.getSyncStatus().blocked !== null);
      left = 0;
      const finish = holdTry(refused);
      await until(() => left === 1);
      await comesBack('notes');
      await comesBack('notes');
      finish();
      await pass(20_000);
      expect(left).toBe(1);
    });

    it('gets nothing more once the account is signing out by the time the try fails', async () => {
      const finish = holdTry(lost);
      await until(() => left === 1);
      online();
      mark('true');
      finish();
      await pass(60_000);
      expect(left).toBe(1);
      expect(await stored()).toHaveLength(2);
      mark(null);
      await pass(100);
      expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
    });

    it.each([
      ['is stored', true],
      ['is being stored', false],
    ])('does not get a change whose discard %s by then, but the next', async (_, isStored) => {
      const finish = holdTry(refused);
      await until(() => left === 1);
      const { createOutboxStorage } = await import('./localStore');
      const outbox = createOutboxStorage(USER);
      const ids = await stored();
      const writes = await Promise.all(ids.map((each) => outbox.get(`tx:${each}`)));
      const id = ids[writes.findIndex((write) => write?.includes('Kitchen'))] ?? '';
      online();
      const discarding = collections.discardBlockedWrite(id);
      if (isStored) await vi.waitFor(() => expect(collections.isDiscardedWrite(id)).toBe(true));
      online();
      finish();
      await expect(discarding).resolves.toBe('discarded');
      await pass(200);
      expect(sent()).toEqual(['Kitchen', 'Garden']);
      expect(await stored()).toEqual([]);
    });
  });

  it.each([
    ['always', () => true],
    ['now and then', (second: number) => second % 2 === 0],
  ])('does not hurry a blocked change while a table fails %s', async (_, fails) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { ApiError } = await import('./api');
    mocks.createTag.mockRejectedValue(new ApiError(403, 'Forbidden'));
    await create('Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).not.toBeNull());
    for (let second = 0; second < 60; second += 1) {
      if (fails(second)) failing.add('reminders');
      else failing.delete('reminders');
      await Promise.all([ask('notes'), ask('reminders')]);
      await pass(1000);
    }
    // After 0, 1, 3, 7, 15 and 31 seconds, as the outbox does by itself.
    expect(sent()).toHaveLength(6);
  });

  it('gets a change that the server itself refuses once, and then the next', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    const { ApiError } = await import('./api');
    takes().mockRejectedValueOnce(new ApiError(400, '{"error":"No"}', true));
    failing.clear();
    await check();
    for (let second = 0; second < 5; second += 1) {
      await ask('notes');
      await pass(1000);
    }
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    expect(await stored()).toEqual([]);
  });

  /**
   * Has this tab send a write of two changes without the outbox, and take the outbox over while the
   * first of them is on its way.
   */
  async function takesOverWhileSending() {
    isTaken = true;
    await open();
    let answer = () => {};
    takes().mockImplementationOnce(async () => {
      await request();
      return new Promise((resolve) => {
        answer = () => resolve({ txid: null });
      });
    });
    const { uuidv7 } = await import('uuidv7');
    const base = { userId: USER, parentId: null, icon: null, color: null };
    collections
      .write(() => {
        for (const name of ['Direct', 'Also direct'])
          collections.tagsCollection.insert({ ...base, id: uuidv7(), name });
      })
      .isPersisted.promise.catch(() => {});
    await pass(100);
    expect(sent()).toEqual(['Direct']);
    isTaken = false;
    inLine.shift()?.({});
    await pass(11_000);
    expect(status.getSyncStatus().sharedTab).toBe(false);
    return () => answer();
  }

  it('tries once more although a write sent without the outbox goes on meanwhile', async () => {
    const answer = await takesOverWhileSending();
    let lose = () => {};
    mocks.createTag.mockImplementationOnce(async () => {
      await request();
      return new Promise((_, reject) => {
        lose = () => reject(new TypeError('Failed to fetch'));
      });
    });
    await create('Kitchen');
    await pass(100);
    failing.add('compatibility');
    await check();
    mocks.createTag.mockImplementationOnce(lost);
    answer();
    await pass(100);
    expect(sent()).toEqual(['Direct', 'Kitchen', 'Also direct']);
    failing.clear();
    await check();
    lose();
    await pass(100);
    expect(sent()).toEqual(['Direct', 'Kitchen', 'Also direct', 'Kitchen']);
  });

  it('still has its change blocked once a write sent without the outbox is through', async () => {
    const answer = await takesOverWhileSending();
    const { ApiError } = await import('./api');
    mocks.createTag.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    await create('Kitchen');
    await pass(100);
    expect(status.getSyncStatus().blocked).not.toBeNull();
    answer();
    await pass(100);
    expect(sent()).toEqual(['Direct', 'Kitchen', 'Also direct']);
    expect(status.getSyncStatus().blocked).not.toBeNull();
  });

  it('gets nothing from a tab without the outbox, and all of it once that tab has it', async () => {
    await waitLong();
    vi.clearAllTimers();
    isTaken = true;
    await open();
    takes();
    failing.add('compatibility');
    await check();
    failing.clear();
    await check();
    await pass(1000);
    expect(sent()).toEqual([]);
    expect(await stored()).toHaveLength(2);

    mocks.createTag.mockImplementation(lost);
    isTaken = false;
    inLine.shift()?.({});
    await pass(90_000);
    failing.add('compatibility');
    await check();
    takes();
    failing.clear();
    await check();
    await pass(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    expect(await stored()).toEqual([]);
  });

  it('gets nothing of an account that signed out while it was away', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    void collections.clearLocalData(async () => true);
    await pass(1000);
    takes();
    failing.clear();
    await check();
    await pass(90_000);
    expect(sent()).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it('gets nothing while it speaks another protocol, and all of it once it does not', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    takes();
    const range = { min: API_PROTOCOL_VERSION + 1, max: API_PROTOCOL_VERSION + 1 };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(range)));
    await check();
    await pass(5000);
    expect(status.getSyncStatus().incompatibility).toBe('client-too-old');
    expect(sent()).toEqual([]);
    Object.assign(range, spoken);
    await check();
    await pass(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });
});
