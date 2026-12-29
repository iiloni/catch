import { API_PROTOCOL_VERSION, type Note, type Tag, type VaultNote } from '@catch/shared';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RELOAD_MS } from './outboxLeader';

// A device that is full, or whose storage fails, while the server takes its changes (ADR 0007). The
// outbox is the real one, in IndexedDB, and outlives the pages these tests open.

const USER = 'user-1';
const OUTBOX = `catch-outbox-${USER}`;
const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  /** Every request, by the name of the API's function. */
  request: vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>(),
  /** Ends the page that is open: one that closed sends nothing more. */
  close: () => {},
  /** Answers the requests for more of the tags, by their offset. */
  tags: null as null | ((offset: string) => Promise<Response>),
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
vi.mock('./shapeFetch', () => ({
  shapeFetch: (input: string | URL) => {
    const { pathname, searchParams } = new URL(String(input));
    const answer = pathname.endsWith('/tags') ? mocks.tags : null;
    return answer?.(searchParams.get('offset') ?? '') ?? new Promise<Response>(() => {});
  },
}));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  // Has no rows, but lets the outbox keep what the server has taken.
  openLocalDatabase: async () => ({
    persistence: {
      adapter: {
        loadSubset: async () => [],
        applyCommittedTx: async () => {},
        ensureIndex: async () => {},
      },
    },
    rows: { savedPosition: async () => null, isBehind: () => false },
    destroy: async () => {},
  }),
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

type Lock = (lock: object | null) => unknown;
/** Whether another tab has the outbox, and how this one hears that it has gone. */
let isTaken = false;
let inLine: Lock[] = [];
/** The other locks that the open page holds. The browser lets go of them with it. */
let held = new Set<string>();

let collections: typeof import('./collections');
let status: typeof import('./syncStatus');

/** Opens the app, as a page that loads does. */
async function load() {
  mocks.close();
  vi.clearAllTimers();
  held = new Set();
  vi.resetModules();
  status = await import('./syncStatus');
  collections = await import('./collections');
  await pass(1);
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const lost = () => Promise.reject(new TypeError('Failed to fetch'));
const done = { txid: null };
/** The queued writes that the device has. */
async function stored() {
  const { createOutboxStorage } =
    await vi.importActual<typeof import('./localStore')>('./localStore');
  return (await createOutboxStorage(USER).keys()).filter((key) => key.startsWith('tx:'));
}
/** What another tab would count as unsent. */
const unsent = async () => (await import('./localStore')).queuedWriteIds(USER);
const pending = () => status.getSyncStatus().pending;
const sent = () => mocks.request.mock.calls.map(([name]) => name);

const uuid = (last: string) => `019bd4c0-0000-7000-8000-${last.padStart(12, '0')}`;
const id = uuid('1');
const tag = (name: string, key = id): Tag => ({
  id: key,
  userId: USER,
  name,
  parentId: null,
  icon: null,
  color: null,
});
const text = (value: string) => [
  { id: 'a', type: 'paragraph', props: {}, content: [{ type: 'text', text: value, styles: {} }] },
];
const note = (value: string): Note => ({
  id,
  userId: USER,
  content: text(value) as Note['content'],
  color: 'default',
  status: null,
  isPinned: false,
  isArchived: false,
  position: 'a0',
  hiddenLinks: [],
  galleryPreviewUrl: null,
  createdAt: new Date('2026-12-01T08:00:00.000Z'),
  updatedAt: new Date('2026-12-01T08:00:00.000Z'),
  deletedAt: null,
});

/** Puts a row in a collection as if the server had it. */
const sync = (collection: object, row: { id: string }) => {
  const { _state } = collection as {
    _state: { syncedData: Map<string, object>; recomputeOptimisticState(all: boolean): void };
  };
  _state.syncedData.set(row.id, row);
  _state.recomputeOptimisticState(true);
};

async function write(mutate: () => void) {
  const transaction = collections.write(mutate);
  transaction.isPersisted.promise.catch(() => {});
  // They are sent by when they were made.
  await pass(1);
  return transaction;
}
const create = (name: string, key = id) =>
  write(() => collections.tagsCollection.insert(tag(name, key)));
const rename = (name: string) =>
  write(() =>
    collections.tagsCollection.update(id, (draft) => {
      draft.name = name;
    }),
  );
const remove = () => write(() => collections.tagsCollection.delete(id));

/**
 * The device takes nothing out of the outbox from now on, and stores nothing either unless `alone`.
 * Returns what ends that.
 */
function fill(alone = false) {
  const fail = function (this: IDBObjectStore) {
    this.transaction.abort();
    throw new DOMException('Full', 'QuotaExceededError');
  };
  const spies = [vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(fail as never)];
  if (!alone)
    spies.push(vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(fail) as never);
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('indexedDB', new IDBFactory());
  // The server is there when the device asks.
  const range = { min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION };
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(range)));
  localStorage.clear();
  isTaken = false;
  inLine = [];
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (name: string, options: { ifAvailable?: boolean } | Lock, then?: Lock) => {
        const run = typeof options === 'function' ? options : then;
        if (!run) throw new TypeError('Nothing to run');
        if (name === OUTBOX && typeof options !== 'function') {
          if (options.ifAvailable) return run(isTaken ? null : {});
          inLine.push(run);
          return new Promise(() => {});
        }
        const mine = held;
        mine.add(name);
        try {
          return await run({});
        } finally {
          mine.delete(name);
        }
      },
      query: async () => ({ held: [...held].map((name) => ({ name, mode: 'exclusive' })) }),
    },
  });
  mocks.toast.mockReset();
  mocks.request.mockReset().mockResolvedValue(done);
  await load();
});
afterEach(() => {
  mocks.close();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Each loads the app several times, which takes long on a busy machine.
describe('what the server has after the next start', { timeout: 20_000 }, () => {
  /** The server's rows by last write wins. It knows the edits of a note's text that it has. */
  const rows = new Map<string, unknown>();
  const operations = new Map<string, string>();
  const editSchema = z.object({
    name: z.string().optional(),
    isPinned: z.boolean().optional(),
    content: z.unknown().optional(),
    data: z.string().optional(),
    history: z.object({ operationId: z.string(), originId: z.string() }).optional(),
  });
  /** The answer to a change it takes: with a transaction the device keeps it as taken. */
  let taken: object = done;
  async function server(name: string, first: unknown, second?: unknown) {
    const { ApiError } = await import('./api');
    if (name.startsWith('create')) {
      const row = z.looseObject({ id: z.string() }).parse(first);
      // One it has stays as it is.
      if (!rows.has(row.id)) rows.set(row.id, row.name ?? row.content ?? row.data);
      return taken;
    }
    const key = String(first);
    if (name.startsWith('delete')) {
      rows.delete(key);
      return taken;
    }
    if (!rows.has(key)) throw new ApiError(404, '{"error":"Not found"}', true);
    const edit = editSchema.parse(second);
    const value = edit.content ?? edit.data;
    if (value !== undefined && edit.history) {
      const { operationId, originId } = edit.history;
      if (operationId <= (operations.get(originId) ?? '')) return done;
      operations.set(originId, operationId);
    }
    rows.set(key, value ?? edit.name ?? edit.isPinned);
    return taken;
  }

  type Case = {
    /** What was there before, put on the device too. */
    exists?: unknown;
    show?: () => void;
    first: () => Promise<unknown>;
    second?: () => Promise<unknown>;
    theirs?: () => void;
  };
  /**
   * The device is full as the first change gets through, and has room again as the second is sent,
   * when something wakes the outbox, by itself later, or only once the page has closed.
   */
  async function run(when: string, { exists, show = () => {}, first, second, theirs }: Case) {
    rows.clear();
    operations.clear();
    if (exists !== undefined) rows.set(id, exists);
    show();
    let go = () => {};
    const going = new Promise<void>((resolve) => {
      go = resolve;
    });
    mocks.request.mockReset().mockImplementation(server);
    mocks.request.mockImplementationOnce(async (...asked) => {
      await going;
      return server(...(asked as [string, unknown]));
    });
    await first();
    await second?.();
    await pass(10);
    expect(await stored()).toHaveLength(second ? 2 : 1);
    const empty = fill();
    if (when === 'as the second is sent')
      mocks.request.mockImplementationOnce(async (...asked) => {
        empty();
        return server(...(asked as [string, unknown]));
      });
    go();
    await pass(1000);
    theirs?.();
    if (when === 'before something wakes the outbox') {
      empty();
      window.dispatchEvent(new Event('online'));
    }
    if (when === 'later') empty();
    await pass(when === 'later' ? 60_000 : 5000);
    empty();
    await load();
    show();
    await pass(1000);
    expect(await stored()).toEqual([]);
    return Object.fromEntries(rows);
  }
  const showTag = () => sync(collections.tagsCollection, tag('Old'));

  describe.each([
    ['', done],
    [', keeping them as taken', { txid: null, appliedTxid: 7 }],
  ])('that took the changes%s', (_, answer) => {
    beforeEach(() => {
      taken = answer;
    });

    describe.each([
      'as the second is sent',
      'before something wakes the outbox',
      'later',
      'only for the next page',
    ])('with room again %s', (when) => {
      it('is the newer of two names of a tag', async () => {
        const after = await run(when, {
          exists: 'Old',
          show: showTag,
          first: () => rename('First'),
          second: () => rename('Second'),
        });
        expect(after).toEqual({ [id]: 'Second' });
      });

      it('is nothing of a tag that was made and then deleted', async () => {
        const after = await run(when, { first: () => create('New'), second: remove });
        expect(after).toEqual({});
      });

      it('is the tag that was made anew after it was deleted', async () => {
        const after = await run(when, {
          exists: 'Old',
          show: showTag,
          first: remove,
          second: () => create('Again'),
        });
        expect(after).toEqual({ [id]: 'Again' });
      });

      it('is a note as it was pinned last', async () => {
        const pin = (isPinned: boolean) => () =>
          write(() =>
            collections.notesCollection.update(id, (draft) => {
              draft.isPinned = isPinned;
            }),
          );
        const after = await run(when, {
          exists: false,
          show: () => sync(collections.notesCollection, note('Milk')),
          first: pin(true),
          second: pin(false),
        });
        expect(after).toEqual({ [id]: false });
      });

      it('is the newer text of a note, and of a vault note', async () => {
        const type = (value: string) => () =>
          write(() =>
            collections.notesCollection.update(id, (draft) => {
              Object.assign(draft, { content: text(value) });
            }),
          );
        const typed = await run(when, {
          exists: text('Old'),
          show: () => sync(collections.notesCollection, note('Old')),
          first: type('First'),
          second: type('Second'),
        });
        expect(typed).toEqual({ [id]: text('Second') });

        await load();
        const seal = (data: string) => () =>
          write(() =>
            collections.vaultNotesCollection.update(id, (draft) => {
              draft.data = data;
            }),
          );
        const sealed = await run(when, {
          exists: 'b2xk',
          show: () =>
            sync(collections.vaultNotesCollection, {
              id,
              userId: USER,
              data: 'b2xk',
              createdAt: new Date('2026-12-01T08:00:00.000Z'),
              updatedAt: new Date('2026-12-01T08:00:00.000Z'),
            } as VaultNote),
          first: seal('Zmlyc3Q'),
          second: seal('c2Vjb25k'),
        });
        expect(sealed).toEqual({ [id]: 'c2Vjb25k' });
      });
    });

    describe.each(['before something wakes the outbox', 'later'])('with room again %s', (when) => {
      it('is a newer name from another device', async () => {
        const after = await run(when, {
          exists: 'Old',
          show: showTag,
          first: () => rename('First'),
          theirs: () => rows.set(id, 'Theirs'),
        });
        expect(after).toEqual({ [id]: 'Theirs' });
      });

      it('is nothing of a tag that another device deleted', async () => {
        const after = await run(when, {
          first: () => create('New'),
          theirs: () => rows.delete(id),
        });
        expect(after).toEqual({});
      });
    });
  });

  it('is the older name over another device’s if there was no room until then: a known limit', async () => {
    taken = done;
    const after = await run('only for the next page', {
      exists: 'Old',
      show: showTag,
      first: () => rename('First'),
      theirs: () => rows.set(id, 'Theirs'),
    });
    expect(after).toEqual({ [id]: 'First' });
  });

  it('is the last text of a note whose older save, never sent, could not be removed at first', async () => {
    taken = done;
    const show = () => sync(collections.notesCollection, note('Old'));
    const type = (value: string) =>
      write(() =>
        collections.notesCollection.update(id, (draft) => {
          Object.assign(draft, { content: text(value) });
        }),
      );
    rows.set(id, text('Old'));
    operations.clear();
    mocks.request.mockImplementation(lost);
    show();
    await type('First');
    // Saves from two pages: the server cannot tell the first by its number.
    await load();
    show();
    await type('Second');
    expect(await stored()).toHaveLength(2);

    mocks.request.mockReset().mockImplementation(server);
    const deleting = vi.spyOn(IDBObjectStore.prototype, 'delete');
    deleting.mockImplementationOnce(function (this: IDBObjectStore) {
      this.transaction.abort();
      throw new DOMException('Lost', 'UnknownError');
    });
    await load();
    show();
    await pass(10_000);
    expect(deleting).toHaveBeenCalled();
    await load();
    await pass(1000);
    expect(Object.fromEntries(rows)).toEqual({ [id]: text('Second') });
    expect(sent()).toEqual(['updateNote']);
  });

  it('is the newer name when another tab takes the outbox over', async () => {
    taken = done;
    rows.clear();
    rows.set(id, 'Old');
    showTag();
    mocks.request.mockReset().mockImplementation(server);
    const empty = fill(true);
    await rename('First');
    await rename('Second');
    await pass(100);
    expect(rows.get(id)).toBe('Second');
    expect(await stored()).toHaveLength(2);
    isTaken = true;
    await load();
    showTag();
    empty();
    mocks.request.mockClear();
    isTaken = false;
    inLine.shift()?.({});
    await pass(RELOAD_MS + 1000);
    expect(mocks.request.mock.calls.map(([, , body]) => body)).toEqual([
      { name: 'First' },
      { name: 'Second' },
    ]);
    expect(Object.fromEntries(rows)).toEqual({ [id]: 'Second' });
    expect(await stored()).toEqual([]);
  });
});

describe('a device that cannot store how a try went', { timeout: 20_000 }, () => {
  const [second, third] = [uuid('2'), uuid('3')];
  const names = () => [...collections.tagsCollection.values()].map(({ name }) => name).sort();
  const sentNames = () =>
    mocks.request.mock.calls.map(([, first, body]) => {
      const { name } = z
        .looseObject({ name: z.string().optional() })
        .parse(typeof first === 'string' ? body : first);
      return name;
    });
  const refusal = async () => {
    const { ApiError } = await import('./api');
    return new ApiError(400, '{"error":"No"}', true);
  };
  const blocked = () => status.getSyncStatus().blocked;
  const taken = async () => {
    const { createOutboxStorage } =
      await vi.importActual<typeof import('./localStore')>('./localStore');
    return (await createOutboxStorage(USER).taken?.all()) ?? [];
  };
  const databases = async () => (await indexedDB.databases()).map(({ name }) => name);
  const online = () => window.dispatchEvent(new Event('online'));
  /** Two changes: the first gets through, and the server is away for the second. Returns their ids. */
  async function keepFirst() {
    mocks.request.mockReset().mockImplementation(lost).mockResolvedValueOnce(done);
    const ids = [(await create('Kitchen')).id, (await create('Garden', second)).id];
    await pass(100);
    expect(await stored()).toHaveLength(2);
    return ids;
  }

  it('does not count what is done as unsent, here or for another tab', async () => {
    fill(true);
    const [, waiting] = await keepFirst();
    expect(pending()).toBe(1);
    expect(await unsent()).toEqual([waiting]);
    // The next page sends it again, so there it waits.
    mocks.request.mockReset().mockReturnValue(new Promise(() => {}));
    await load();
    expect(await unsent()).toHaveLength(2);
    expect(pending()).toBe(2);
  });

  it('sends a few times a minute at most for as long as it is full, and warns once', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.request.mockReset().mockImplementation(lost);
    await create('Kitchen');
    await create('Garden', second);
    fill();
    vi.mocked(console.warn).mockClear();
    mocks.request.mockClear();
    await pass(600_000);
    expect(sent().length).toBeGreaterThan(5);
    expect(sent().length).toBeLessThanOrEqual(14);
    const warnings = vi.mocked(console.warn).mock.calls.map(([problem]) => String(problem));
    expect(warnings.filter((problem) => problem.startsWith('The device'))).toHaveLength(1);
  });

  it('leaves its storage alone while the account is signing out, and goes on if it stays', async () => {
    const empty = fill(true);
    await keepFirst();
    localStorage.setItem(`removed:${USER}`, 'true');
    empty();
    const removing = vi.spyOn(IDBObjectStore.prototype, 'delete');
    window.dispatchEvent(new Event('offline'));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await pass(300_000);
    expect(removing).not.toHaveBeenCalled();
    localStorage.removeItem(`removed:${USER}`);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    mocks.request.mockReset().mockResolvedValue(done);
    await collections.resumeOutbox();
    await pass(100);
    expect(sentNames()).toEqual(['Garden']);
    expect(await stored()).toEqual([]);
  });

  it('never brings back what a sign-out has deleted', async () => {
    const empty = fill(true);
    await keepFirst();
    localStorage.setItem(`removed:${USER}`, 'true');
    (await import('./localStore')).deleteOutbox(USER);
    await pass(1000);
    empty();
    await pass(300_000);
    expect(await databases()).not.toContain(OUTBOX);
  });

  it('stores only what still waits when a sign-out that deleted the outbox is cut short', async () => {
    const empty = fill(true);
    const [, waiting] = await keepFirst();
    localStorage.setItem(`removed:${USER}`, 'true');
    (await import('./localStore')).deleteOutbox(USER);
    await pass(1000);
    empty();
    localStorage.removeItem(`removed:${USER}`);
    mocks.request.mockReset().mockReturnValue(new Promise(() => {}));
    await collections.resumeOutbox();
    expect(await stored()).toEqual([`tx:${waiting}`]);
    expect(await unsent()).toEqual([waiting]);
  });

  it('removes all of it when the account signs out', async () => {
    fill(true);
    await keepFirst();
    localStorage.setItem(`removed:${USER}`, 'true');
    await collections.clearLocalData(async () => true);
    await pass(300_000);
    expect(await databases()).not.toContain(OUTBOX);
  });

  /** One write of two tags, of which the server takes the first. */
  const createTwo = () =>
    write(() => {
      collections.tagsCollection.insert(tag('Garden', second));
      collections.tagsCollection.insert(tag('Attic', third));
    });

  it('keeps a write whole that the server has a part of, behind one that is still stored', async () => {
    const empty = fill(true);
    mocks.request
      .mockReset()
      .mockImplementation(lost)
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce({ txid: null, appliedTxid: 8 });
    await create('Kitchen');
    await createTwo();
    await pass(5000);
    expect(sentNames().slice(0, 3)).toEqual(['Kitchen', 'Garden', 'Attic']);
    expect(names()).toEqual(expect.arrayContaining(['Attic', 'Garden']));
    empty();
    mocks.request.mockReset().mockResolvedValue(done);
    await load();
    await pass(1000);
    expect(sentNames()).toEqual(['Kitchen', 'Garden', 'Attic']);
    expect(await stored()).toEqual([]);
  });

  it.each([
    ['behind one that is still stored', true],
    ['by itself', false],
  ])('stores what is left of a half sent write once it can, %s', async (_, isBehind) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let answer = () => {};
    mocks.request.mockReset().mockImplementation(lost);
    if (isBehind) mocks.request.mockResolvedValueOnce(done);
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ txid: null, appliedTxid: 7 });
        }),
    );
    let empty = isBehind ? fill(true) : () => {};
    if (isBehind) await create('Kitchen');
    await createTwo();
    await pass(100);
    expect(sentNames().at(-1)).toBe('Garden');
    if (!isBehind) empty = fill();
    answer();
    await pass(100);
    expect(sentNames().at(-1)).toBe('Attic');
    empty();
    // Without a connection there is no next try.
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await pass(10_000);
    // The part that the server has is kept too, for a page that opens offline.
    expect((await taken()).map(({ value }) => value.includes('Garden'))).toEqual([true]);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    mocks.request.mockReset().mockResolvedValue(done);
    await load();
    await pass(1000);
    expect(sentNames()).toEqual(['Attic']);
    expect(await stored()).toEqual([]);
  });

  it('shows no refused value in a later change once it can store that', async () => {
    sync(collections.tagsCollection, tag('Old'));
    let refuse = () => {};
    const no = await refusal();
    mocks.request
      .mockReset()
      .mockImplementation(lost)
      .mockResolvedValueOnce(done)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            refuse = () => reject(no);
          }),
      );
    const empty = fill(true);
    await create('Garden', second);
    await rename('Refused');
    await write(() =>
      collections.tagsCollection.update(id, (draft) => {
        draft.icon = 'tag';
      }),
    );
    await pass(100);
    expect(await stored()).toHaveLength(3);
    refuse();
    await pass(100);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    empty();
    await pass(10_000);
    expect(await stored()).toHaveLength(1);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    mocks.request.mockReset().mockReturnValue(new Promise(() => {}));
    await load();
    expect(collections.tagsCollection.get(id)).toMatchObject({ name: 'Old', icon: 'tag' });
  });

  it('keeps a newer change stored behind one whose store could not be opened to remove it', async () => {
    const { IDBDatabase } = await import('fake-indexeddb');
    const { transaction } = IDBDatabase.prototype;
    sync(collections.tagsCollection, tag('Old'));
    mocks.request.mockReset().mockResolvedValue(done);
    await pass(100);
    let answer = () => {};
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(done);
        }),
    );
    await rename('First');
    await rename('Second');
    const failing = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args
    ) {
      if (args[1] === 'readwrite')
        throw new DOMException('The database connection is closing', 'InvalidStateError');
      return transaction.apply(this, args);
    });
    answer();
    await pass(100);
    expect(sentNames()).toEqual(['First', 'Second']);
    expect(await stored()).toHaveLength(2);
    failing.mockRestore();
    await pass(10_000);
    expect(await stored()).toEqual([]);
  });

  it('keeps what the server has as taken once it can, for a page that opens offline', async () => {
    const empty = fill();
    empty();
    mocks.request.mockReset().mockImplementation(async () => {
      fill();
      return { txid: null, appliedTxid: 7 };
    });
    const { id: write } = await create('Kitchen');
    await pass(100);
    expect(await stored()).toHaveLength(1);
    expect(await taken()).toEqual([]);
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await pass(10_000);
    expect(await stored()).toEqual([]);
    expect((await taken()).map((each) => each.id)).toEqual([write]);
  });

  describe('and streams what the server has meanwhile', () => {
    /** Brings what a transaction did to the tags, once the page asks for more. */
    let stream: (txid: number, ...rows: Tag[]) => Promise<void>;
    /** The server makes its log anew, and gives the tags from the start. */
    let startLogAnew: () => Promise<void>;
    /** Electric's client remembers the logs that ended, so no two tests have the same. */
    let logs = 0;

    beforeEach(async () => {
      let log = `log-${++logs}`;
      let answer: ((response: Response) => void) | undefined;
      mocks.tags = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      stream = async (txid, ...rows) => {
        await vi.waitFor(() => expect(answer).toBeDefined());
        const messages = rows.map(({ id, userId: user_id, name }) => ({
          key: id,
          value: { id, user_id, name, parent_id: null, icon: null, color: null },
          headers: { operation: 'insert', txids: [txid] },
        }));
        const respond = answer;
        answer = undefined;
        respond?.(
          new Response(JSON.stringify([...messages, { headers: { control: 'up-to-date' } }]), {
            headers: {
              'content-type': 'application/json',
              'electric-handle': log,
              'electric-offset': `${txid}_0`,
              'electric-cursor': String(txid),
              'electric-up-to-date': '',
              'electric-schema': '{}',
            },
          }),
        );
        await pass(100);
      };
      startLogAnew = async () => {
        await vi.waitFor(() => expect(answer).toBeDefined());
        const respond = answer;
        answer = undefined;
        log = `log-${++logs}`;
        respond?.(
          new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }]), {
            status: 409,
            headers: { 'content-type': 'application/json', 'electric-handle': log },
          }),
        );
        await pass(100);
      };
      await load();
      collections.tagsCollection.startSyncImmediate();
      await stream(5);
    });
    afterEach(() => {
      mocks.tags = null;
    });

    /**
     * The server takes a change, or the first part of one, as 7, and the device is full by then. The
     * rest gets through as 8, once there is a connection.
     */
    async function takeWhileFull(change: () => Promise<unknown>) {
      let empty = () => {};
      mocks.request
        .mockReset()
        .mockResolvedValue({ txid: 8 })
        .mockImplementationOnce(async () => {
          empty = fill();
          return { txid: 7 };
        })
        .mockImplementationOnce(lost);
      const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      await change();
      await pass(100);
      expect(await stored()).toHaveLength(1);
      expect(await taken()).toEqual([]);
      connected.mockReturnValue(false);
      return {
        empty: () => empty(),
        connect: async () => {
          connected.mockReturnValue(true);
          online();
          await pass(100);
        },
      };
    }

    describe.each([
      ['a change', () => create('Garden', second), false],
      ['the part it has of a change', () => createTwo(), true],
    ])('of %s', (_, change, isPart) => {
      /** Its rows wait for the rest of the change. */
      async function streamAll(connect: () => Promise<void>) {
        await connect();
        await stream(7, tag('Garden', second));
        if (isPart) await stream(8, tag('Attic', third));
      }

      it('keeps nothing that has its rows saved before there is room', async () => {
        const { empty, connect } = await takeWhileFull(change);
        await streamAll(connect);
        empty();
        await pass(60_000);
        expect(await stored()).toEqual([]);
        expect(await taken()).toEqual([]);
      });

      it('keeps it as far along as the log is by then', async () => {
        const { empty, connect } = await takeWhileFull(change);
        await stream(6, tag('Theirs'));
        empty();
        await pass(10_000);
        expect(await stored()).toHaveLength(isPart ? 1 : 0);
        const [kept, ...others] = await taken();
        expect(others).toEqual([]);
        expect(kept?.value).toContain('"6_0"');
        await streamAll(connect);
        expect(await stored()).toEqual([]);
        expect(await taken()).toEqual([]);
      });
    });

    it('keeps nothing that is given up in another log before there is room', async () => {
      const { empty } = await takeWhileFull(() => create('Garden', second));
      // Until nothing waits for its rows any more, which would hold back those of the other log.
      await pass(40_000);
      await startLogAnew();
      await stream(3);
      await pass(40_000);
      await stream(4);
      empty();
      await pass(60_000);
      expect(await stored()).toEqual([]);
      expect(await taken()).toEqual([]);
    });

    it('keeps nothing of what the device stored although it said that it could not', async () => {
      const { put } = IDBObjectStore.prototype;
      let empty = () => {};
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        const { transaction } = this;
        if (String(key).startsWith('taken:'))
          transaction.oncomplete = (event) => {
            empty = fill();
            transaction.onabort?.(event);
          };
        return put.call(this, value, key);
      });
      mocks.request.mockReset().mockResolvedValue({ txid: 7 });
      await create('Garden', second);
      await pass(100);
      expect(await taken()).toHaveLength(1);
      // Until nothing waits for its rows any more, or their arrival would have it tried again.
      await pass(40_000);
      empty();
      await stream(7, tag('Garden', second));
      await pass(60_000);
      expect(await stored()).toEqual([]);
      expect(await taken()).toEqual([]);
    });

    it('keeps nothing that has its rows saved just as it is stored', async () => {
      const { empty } = await takeWhileFull(() => create('Garden', second));
      // Until nothing waits for its rows any more, which would hold them back.
      await pass(40_000);
      empty();
      const { put } = IDBObjectStore.prototype;
      const heard = vi.fn();
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        const { transaction } = this;
        const { oncomplete } = transaction;
        // A busy page hears late that it is stored.
        if (String(key).startsWith('taken:'))
          transaction.oncomplete = (event) => {
            void stream(7, tag('Garden', second)).then(() => {
              heard();
              oncomplete?.call(transaction, event);
            });
          };
        return put.call(this, value, key);
      });
      await pass(60_000);
      expect(heard).toHaveBeenCalledTimes(1);
      expect(await stored()).toEqual([]);
      expect(await taken()).toEqual([]);
    });
  });

  describe('and has a blocked change to discard', () => {
    /** The first of two changes is refused on its way. */
    async function block() {
      const { ApiError } = await import('./api');
      mocks.request.mockReset().mockRejectedValue(new ApiError(403, 'No'));
      const { id: kitchen } = await create('Kitchen');
      await create('Garden', second);
      await pass(100);
      expect(blocked()?.id).toBe(kitchen);
      return kitchen;
    }

    it('keeps it blocked, and discards it once it can', async () => {
      const kitchen = await block();
      const empty = fill(true);
      const discarding = collections.discardBlockedWrite(kitchen);
      await expect(discarding).rejects.toThrow('Full');
      expect(blocked()?.id).toBe(kitchen);
      expect(names()).toEqual(['Garden', 'Kitchen']);
      expect(pending()).toBe(2);
      empty();
      // Nothing takes it out later either: its user was told that it stays.
      await pass(120_000);
      expect(new Set(sentNames())).toEqual(new Set(['Kitchen']));
      expect(await stored()).toHaveLength(2);

      await collections.discardBlockedWrite(kitchen);
      await pass(100);
      expect(names()).toEqual(['Garden']);
      expect(await stored()).not.toContain(`tx:${kitchen}`);
      mocks.request.mockReset().mockResolvedValue(done);
      await load();
      await pass(100);
      expect(sentNames()).toEqual(['Garden']);
      expect(await stored()).toEqual([]);
    });

    it('still stores it as it is after it could not be discarded', async () => {
      const kitchen = await block();
      const empty = fill(true);
      await collections.discardBlockedWrite(kitchen).catch(() => {});
      empty();
      (await import('./localStore')).deleteOutbox(USER);
      await pass(100);
      // As after a sign-out that was cut short.
      await collections.resumeOutbox();
      expect(await stored()).toContain(`tx:${kitchen}`);
    });

    it('does not discard it ahead of an older one that is done and still stored', async () => {
      const { ApiError } = await import('./api');
      const empty = fill(true);
      mocks.request
        .mockReset()
        .mockRejectedValue(new ApiError(403, 'No'))
        .mockResolvedValueOnce(done);
      await create('Attic', third);
      const { id: kitchen } = await create('Kitchen');
      await pass(100);
      expect(blocked()?.id).toBe(kitchen);
      await expect(collections.discardBlockedWrite(kitchen)).rejects.toThrow('older');
      expect(await stored()).toHaveLength(2);
      empty();
      await collections.discardBlockedWrite(kitchen);
      await pass(100);
      expect(await stored()).toEqual([]);
      expect(blocked()).toBeNull();
    });

    it('has corrected what follows by the time it leaves, in case the page closes then', async () => {
      const { ApiError } = await import('./api');
      mocks.request.mockReset().mockRejectedValue(new ApiError(403, 'No'));
      const { id: kitchen } = await create('Kitchen');
      const { id: later } = await rename('Pantry');
      await pass(100);
      const asked: string[] = [];
      const { put, delete: remove } = IDBObjectStore.prototype;
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        asked.push(`put ${key}`);
        return put.call(this, value, key);
      });
      vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
        this: IDBObjectStore,
        key,
      ) {
        asked.push(`delete ${key}`);
        return remove.call(this, key);
      });
      await collections.discardBlockedWrite(kitchen);
      await pass(100);
      const corrected = asked.indexOf(`put tx:${later}`);
      expect(corrected).toBeGreaterThan(-1);
      // Before that it was only tried, and put back at once. Then it was noted as discarded.
      const before = asked.slice(0, corrected);
      const again = `put tx:${kitchen}`;
      expect(before).toEqual([`delete tx:${kitchen}`, again, again]);
      expect(asked.slice(corrected)).toContain(`delete tx:${kitchen}`);
      expect(await stored()).toEqual([]);
    });

    it('needs no connection, and says at once if the device cannot', async () => {
      const kitchen = await block();
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const empty = fill(true);
      await expect(collections.discardBlockedWrite(kitchen)).rejects.toThrow('Full');
      await pass(120_000);
      expect(names()).toEqual(['Garden', 'Kitchen']);
      expect(await stored()).toHaveLength(2);
      empty();
      await collections.discardBlockedWrite(kitchen);
      await pass(100);
      expect(names()).toEqual(['Garden']);
      expect(await stored()).toHaveLength(1);
      mocks.request.mockReset().mockResolvedValue(done);
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      online();
      await pass(100);
      expect(sentNames()).toEqual(['Garden']);
      expect(await stored()).toEqual([]);
    });

    it('stays when the device cannot note that, also on the next page', async () => {
      const kitchen = await block();
      const { put } = IDBObjectStore.prototype;
      // As one that fills up in between: what is there can be put back, but nothing longer.
      const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        if (!String(value).includes('"discarded"')) return put.call(this, value, key);
        this.transaction.abort();
        throw new DOMException('Full', 'QuotaExceededError');
      });
      await expect(collections.discardBlockedWrite(kitchen)).rejects.toThrow('Full');
      expect(blocked()?.id).toBe(kitchen);
      await pass(120_000);
      full.mockRestore();
      expect(names()).toEqual(['Garden', 'Kitchen']);
      mocks.request.mockReset().mockResolvedValue(done);
      await load();
      await pass(100);
      expect(sentNames()).toEqual(['Kitchen', 'Garden']);
    });
  });
});
