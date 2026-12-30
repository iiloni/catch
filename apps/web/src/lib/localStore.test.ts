import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { API_PROTOCOL_HEADER } from '@catch/shared';
import type { PersistedTx } from '@tanstack/db-sqlite-persistence-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOnlineDetector, deleteLocalDatabase, openLocalDatabase } from './localStore';
import { updateSyncStatus } from './syncStatus';

const mocks = vi.hoisted(() => ({ open: vi.fn(), back: () => {} }));
vi.mock('./compatibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./compatibility')>()),
  onServerBack: (listener: () => void) => {
    mocks.back = listener;
    return () => {
      mocks.back = () => {};
    };
  },
}));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

afterEach(() => vi.restoreAllMocks());

/** One database for every tab a test opens. */
function useSqlite() {
  const sqlite = new DatabaseSync(':memory:');
  mocks.open.mockImplementation(async () => ({
    execute: async <T>(sql: string, params: readonly unknown[] = []): Promise<readonly T[]> => {
      // The real one answers from a worker, so tabs take turns by statement.
      await new Promise((resolve) => setTimeout(resolve));
      try {
        return sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[];
      } catch (error) {
        // The real OPFS worker serializes SQLite errors and creates an Error in this realm.
        throw new Error(String(error));
      }
    },
    close: () => {},
  }));
  let saving: Promise<unknown> = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: unknown, callback = options as () => Promise<unknown>) => {
        // A leader holds its lock for as long as the page lives.
        if (!name.endsWith(':save')) return callback();
        saving = saving.catch(() => {}).then(callback);
        return saving;
      },
    },
  });
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => ({ keys: async function* () {} }) },
  });
  return sqlite;
}

it('resyncs an upgraded collection without resetting other collections during leadership', async () => {
  const sqlite = useSqlite();
  const local = await openLocalDatabase('schema-routing-test');
  expect(local).not.toBeNull();
  if (!local) throw new Error('Database failed to open');
  try {
    const resolve = local.persistence.resolvePersistenceForCollection;
    if (!resolve) throw new Error('Missing collection resolver');
    const notes = resolve({ collectionId: 'notes', mode: 'sync-present', schemaVersion: 1 });
    const oldShared = resolve({
      collectionId: 'shared-notes',
      mode: 'sync-present',
      schemaVersion: 1,
    });
    await oldShared.adapter.applyCommittedTx('shared-notes', {
      txId: 'old-shared-note',
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: [{ type: 'insert', key: 'shared', value: { id: 'shared' } }],
      collectionMetadataMutations: [
        { type: 'set', key: 'electric:resume', value: { handle: 'old-shape', offset: '0_inf' } },
      ],
    });
    const shared = resolve({
      collectionId: 'shared-notes',
      mode: 'sync-present',
      schemaVersion: 2,
    });
    await notes.adapter.applyCommittedTx('notes', {
      txId: 'saved-note',
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: [{ type: 'insert', key: 'note', value: { id: 'note', text: 'Keep offline' } }],
    });
    await shared.adapter.getStreamPosition?.('shared-notes');
    expect(await shared.adapter.loadCollectionMetadata?.('shared-notes')).toEqual([]);
    expect(await shared.adapter.scanRows?.('shared-notes')).toEqual([]);

    // Leadership reads the stream position through the coordinator, rather than the
    // collection's direct adapter. The previous wiring used shared-notes' version here.
    notes.coordinator?.subscribe('notes', () => {});
    shared.coordinator?.subscribe('shared-notes', () => {});
    await vi.waitFor(() => {
      expect(notes.coordinator?.isLeader('notes')).toBe(true);
      expect(shared.coordinator?.isLeader('shared-notes')).toBe(true);
    });
    expect(await notes.adapter.scanRows?.('notes')).toEqual([
      expect.objectContaining({ key: 'note', value: { id: 'note', text: 'Keep offline' } }),
    ]);
    expect(
      sqlite
        .prepare(
          'SELECT collection_id, schema_version FROM collection_registry ORDER BY collection_id',
        )
        .all(),
    ).toEqual([
      { collection_id: 'notes', schema_version: 1 },
      { collection_id: 'shared-notes', schema_version: 2 },
    ]);
  } finally {
    await local.destroy(async () => true);
  }
});

it('reads the notes and another collection of the same version that start together', async () => {
  useSqlite();
  const local = await openLocalDatabase('same-version-test');
  const options = { mode: 'sync-present', schemaVersion: 1 } as const;
  const start = async (collectionId: string) => {
    const adapter = local?.persistence.resolvePersistenceForCollection?.({
      collectionId,
      ...options,
    }).adapter;
    await adapter?.getStreamPosition?.(collectionId);
    return adapter?.loadSubset(collectionId, {});
  };
  try {
    expect(await Promise.all([start('tags'), start('notes')])).toEqual([[], []]);
  } finally {
    await local?.destroy(async () => true);
  }
});

it('says where the rows are to all who ask as a collection starts', async () => {
  useSqlite();
  const local = await openLocalDatabase('two-askers-test');
  const adapter = local?.persistence.resolvePersistenceForCollection?.({
    collectionId: 'notes',
    mode: 'sync-present',
    schemaVersion: 1,
  }).adapter;
  try {
    let hydrate = () => {};
    const hydrated = new Promise<void>((resolve) => {
      hydrate = resolve;
    });
    const asked = [1, 2].map(() => local?.rows.startingPosition('notes', hydrated));
    await adapter?.loadSubset('notes', {});
    const late = local?.rows.startingPosition('notes', hydrated);
    hydrate();
    expect(await Promise.all([...asked, late])).toEqual([null, null, null]);
  } finally {
    await local?.destroy(async () => true);
  }
});

describe('saving rows from several tabs', () => {
  const resume = (handle: string, offset: string, requiresTagState = false) => ({
    kind: 'resume' as const,
    handle,
    offset,
    shapeId: 'shape',
    updatedAt: 0,
    requiresTagState,
  });
  type Saved = { id: string; name: string };
  const put = (...rows: Saved[]): PersistedTx['mutations'] =>
    rows.map((value) => ({ type: 'update', key: value.id, value }));

  /** What one tab streams, saved the way the library saves it. */
  async function openTab(schemaVersion = 1) {
    const local = await openLocalDatabase('tabs-test');
    const adapter = local?.persistence.resolvePersistenceForCollection?.({
      collectionId: 'notes',
      mode: 'sync-present',
      schemaVersion,
    }).adapter;
    if (!adapter) throw new Error('Database failed to open');
    const position = await adapter.getStreamPosition?.('notes');
    let seq = position?.latestSeq ?? 0;
    const save = (
      state: ReturnType<typeof resume> | { kind: 'reset'; updatedAt: number },
      mutations: PersistedTx['mutations'] = [],
      truncate = false,
    ) => {
      seq += 1;
      return adapter.applyCommittedTx('notes', {
        txId: `${Math.random()}`,
        term: position?.latestTerm || 1,
        seq,
        rowVersion: seq,
        truncate,
        mutations,
        collectionMetadataMutations: [{ type: 'set', key: 'electric:resume', value: state }],
      });
    };
    return {
      local,
      save,
      snapshot: (state: ReturnType<typeof resume>, ...rows: Saved[]) =>
        save(state, put(...rows), true),
      rows: async () =>
        Object.fromEntries(
          ((await adapter.scanRows?.('notes')) ?? []).map(({ value }) => [value.id, value.name]),
        ),
      state: async () =>
        (await adapter.loadCollectionMetadata?.('notes'))?.find(
          ({ key }) => key === 'electric:resume',
        )?.value,
    };
  }
  const a = { id: 'a', name: 'A' };
  const b = { id: 'b', name: 'B' };
  const c = { id: 'c', name: 'C' };

  it('keeps what both saved when they numbered it alike', async () => {
    useSqlite();
    const one = await openTab();
    await one.snapshot(resume('h', '0_inf'), a);
    const two = await openTab();
    // The second tab's first answer brings more than the first's. Both are save number 2.
    await Promise.all([
      one.save(resume('h', '5_0'), put(b)),
      two.save(resume('h', '6_0'), put(b, c)),
    ]);
    expect(await one.rows()).toEqual({ a: 'A', b: 'B', c: 'C' });
    expect(await one.state()).toMatchObject({ offset: '6_0' });
  });

  it('does not let a slow tab put older rows or an older offset back', async () => {
    useSqlite();
    const fast = await openTab();
    await fast.snapshot(resume('h', '0_inf'), a);
    const slow = await openTab();
    await fast.save(resume('h', '5_0'), put({ id: 'a', name: 'A1' }));
    await fast.save(resume('h', '12_0'), put({ id: 'a', name: 'A2' }));
    await slow.save(resume('h', '5_0'), put({ id: 'a', name: 'A1' }));
    expect(await fast.rows()).toEqual({ a: 'A2' });
    expect(await fast.state()).toMatchObject({ offset: '12_0' });
    // Nor a snapshot it asked for earlier.
    await slow.snapshot(resume('h', '5_0'), { id: 'a', name: 'A1' });
    expect(await fast.rows()).toEqual({ a: 'A2' });
    // Once it has caught up it saves again.
    await slow.save(resume('h', '13_2'), put(b));
    await slow.save(resume('h', '13_10'), put(c));
    expect(await fast.rows()).toEqual({ a: 'A2', b: 'B', c: 'C' });
  });

  it('claims no rows past a save that failed, until it has them all again', async () => {
    const sqlite = useSqlite();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tab = await openTab();
    await tab.snapshot(resume('h', '0_inf'), a);
    sqlite.exec('PRAGMA query_only = 1');
    await tab.save(resume('h', '5_0'), put(b));
    sqlite.exec('PRAGMA query_only = 0');
    expect(warn).toHaveBeenCalledOnce();
    await tab.save(resume('h', '6_0'), put(c));
    expect(await tab.rows()).toEqual({ a: 'A' });
    expect(await tab.state()).toMatchObject({ offset: '0_inf' });
    // Another tab that has them all carries on, and then so does this one.
    const other = await openTab();
    await other.save(resume('h', '7_0'), put(b, c));
    await tab.save(resume('h', '7_0'));
    await tab.save(resume('h', '8_0'), put({ id: 'a', name: 'A2' }));
    expect(await tab.rows()).toEqual({ a: 'A2', b: 'B', c: 'C' });
  });

  it('keeps a tab that streams an old log from adding to a new one', async () => {
    useSqlite();
    const old = await openTab();
    await old.snapshot(resume('old', '0_inf'), a);
    const tab = await openTab();
    await tab.save({ kind: 'reset', updatedAt: 0 });
    // Neither while the new rows are on their way nor once they are there.
    await old.save(resume('old', '5_0'), put(b));
    expect(await tab.state()).toMatchObject({ kind: 'reset' });
    await tab.snapshot(resume('new', '0_inf'), c);
    await old.save(resume('old', '9_0'), put(a));
    expect(await tab.rows()).toEqual({ c: 'C' });
    expect(await tab.state()).toMatchObject({ handle: 'new', offset: '0_inf' });
  });

  it('goes on saving in one tab after another closed before it had its snapshot', async () => {
    useSqlite();
    const tab = await openTab();
    await tab.snapshot(resume('h', '0_inf', true), a);
    // Every page starts such rows over, and this one gets no further.
    const closed = await openTab();
    await closed.save({ kind: 'reset', updatedAt: 0 });
    await tab.save(resume('h', '5_0', true), put(b));
    expect(await tab.rows()).toEqual({ a: 'A', b: 'B' });
    expect(await tab.state()).toMatchObject({ offset: '5_0' });
    // One that does get its snapshot neither puts rows back nor keeps the first from saving.
    const second = await openTab();
    await second.save({ kind: 'reset', updatedAt: 0 });
    await second.snapshot(resume('h', '4_0', true), a);
    await tab.save(resume('h', '6_0', true), put(c));
    await second.save(resume('h', '7_0', true), put({ id: 'a', name: 'A2' }));
    expect(await tab.rows()).toEqual({ a: 'A2', b: 'B', c: 'C' });
  });

  it('starts over where rows could have been resumed and turned out wrong', async () => {
    useSqlite();
    const tab = await openTab();
    await tab.snapshot(resume('h', '0_inf', false), a);
    await tab.save({ kind: 'reset', updatedAt: 0 });
    expect(await tab.state()).toMatchObject({ kind: 'reset' });
    // Nor is a reset left out that brings rows, which would be lost with it.
    for (const truncate of [false, true]) {
      await tab.snapshot(resume('h', '9_0', true), a);
      await tab.save({ kind: 'reset', updatedAt: 0 }, truncate ? [] : put(b), truncate);
      expect(await tab.state()).toMatchObject({ kind: 'reset' });
      expect(await tab.rows()).toEqual(truncate ? {} : { a: 'A', b: 'B' });
    }
  });

  it('keeps a tab of the previous version out of an upgraded collection', async () => {
    useSqlite();
    const previous = await openTab(1);
    await previous.snapshot(resume('v1', '0_inf'), a);
    const upgraded = await openTab(2);
    expect(await upgraded.rows()).toEqual({});
    await previous.save(resume('v1', '5_0'), put(b));
    expect(await upgraded.rows()).toEqual({});
    await upgraded.snapshot(resume('v2', '0_inf'), c);
    expect(await upgraded.rows()).toEqual({ c: 'C' });
  });

  it('does not tell other tabs what this one saved', async () => {
    useSqlite();
    const post = vi.spyOn(BroadcastChannel.prototype, 'postMessage');
    const { local } = await openTab();
    const coordinator = local?.persistence.coordinator;
    coordinator?.publish('notes', {
      v: 1,
      dbName: 'tabs-test',
      collectionId: 'notes',
      senderId: 'tab',
      ts: 0,
      payload: { type: 'tx:committed' },
    });
    // Only this database's messages. Test files share a worker, and the outbox of one that is over
    // still answers when another file's outbox elects a leader (`BroadcastChannelLeader`).
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ dbName: 'tabs-test' }));
  });
});

it.each([
  ['closes', undefined],
  // As SQLite says when a statement still runs. The package has ended its worker all the same.
  ['fails to close', new Error('unable to close')],
])(
  'lets other tabs read a collection once it %s, though its own read never ends',
  async (_, error) => {
    let end = () => {};
    useSqlite();
    const database = await mocks.open();
    mocks.open.mockResolvedValueOnce({
      ...database,
      // The worker is ended as the database closes, and answers nothing that it was asked before.
      execute: (sql: string, params: readonly unknown[]) =>
        sql.includes('FROM collection_metadata')
          ? new Promise(() => {})
          : database.execute(sql, params),
      close: () =>
        new Promise<void>((resolve, reject) => {
          end = () => (error ? reject(error) : resolve());
        }),
    });
    const openNotes = async () => {
      const local = await openLocalDatabase('cut-off-test');
      const adapter = local?.persistence.resolvePersistenceForCollection?.({
        collectionId: 'notes',
        mode: 'sync-present',
        schemaVersion: 1,
      }).adapter;
      if (!local || !adapter) throw new Error('Database failed to open');
      // Makes the tables.
      await adapter.getStreamPosition?.('notes');
      return { local, adapter };
    };
    const stuck = await openNotes();
    const cutOff = vi.fn();
    void stuck.adapter.loadCollectionMetadata?.('notes').then(cutOff, cutOff);
    const other = await openNotes();
    const read = vi.fn();
    void other.adapter.loadCollectionMetadata?.('notes').then(read);
    const gone = stuck.local.destroy(async () => true).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Until then it could still save.
    expect(read).not.toHaveBeenCalled();
    end();
    await gone;
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith([]));
    // Told that the device has nothing, the page that closed it would ask the server for everything.
    expect(cutOff).not.toHaveBeenCalled();
  },
);

describe('opening the database while other tabs do', () => {
  const failure = Object.assign(new Error('Directory not found'), { code: 'INTERNAL' });
  const opened = () => ({ execute: async () => [], close: async () => {} });

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.open.mockReset().mockImplementation(async () => opened());
    const line = new Map<string, Promise<unknown>>();
    vi.stubGlobal('navigator', {
      storage: { getDirectory: async () => ({ keys: async function* () {} }) },
      locks: {
        request: (name: string, _options: unknown, run: () => Promise<unknown>) => {
          const turn = (line.get(name) ?? Promise.resolve()).then(run, run);
          line.set(name, turn);
          return turn;
        },
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts one worker at a time, whichever accounts the tabs show', async () => {
    let finish = () => {};
    mocks.open.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(opened());
      }),
    );
    const request = vi.spyOn(navigator.locks, 'request');
    const first = openLocalDatabase('one');
    const second = openLocalDatabase('two');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.open).toHaveBeenCalledOnce();
    finish();
    const tabs = await Promise.all([first, second]);
    expect(tabs.every(Boolean)).toBe(true);
    expect(mocks.open).toHaveBeenCalledTimes(2);
    await Promise.all(tabs.map((tab) => tab?.destroy(async () => true)));
  });

  it('tries once more when a tab on an older build got in the way', async () => {
    mocks.open.mockRejectedValueOnce(failure);
    const tab = await openLocalDatabase('one');
    expect(tab).not.toBeNull();
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
    await tab?.destroy(async () => true);
  });

  it('works from memory when it cannot open at all', async () => {
    mocks.open.mockRejectedValue(failure);
    expect(await openLocalDatabase('one')).toBeNull();
    expect(mocks.open).toHaveBeenCalledTimes(2);
    mocks.open.mockClear().mockRejectedValue(new Error('No OPFS'));
    expect(await openLocalDatabase('one')).toBeNull();
    expect(mocks.open).toHaveBeenCalledOnce();
  });

  it('does not wait for a tab that is stuck', async () => {
    const waited = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(waited.signal);
    vi.spyOn(navigator.locks, 'request').mockImplementationOnce(async () => {
      waited.abort();
      throw waited.signal.reason;
    });
    const tab = await openLocalDatabase('one');
    expect(tab).not.toBeNull();
    expect(mocks.open).toHaveBeenCalledOnce();
    await tab?.destroy(async () => true);
  });

  it('stops waiting for a database that never closes', async () => {
    vi.useFakeTimers();
    try {
      const removed: string[] = [];
      mocks.open.mockResolvedValueOnce({
        execute: async () => [],
        close: () => new Promise(() => {}),
      });
      vi.stubGlobal('navigator', {
        ...navigator,
        locks: navigator.locks,
        storage: {
          getDirectory: async () => ({
            keys: async function* () {
              yield 'catch-one.sqlite';
              yield 'catch-two.sqlite';
            },
            removeEntry: async (name: string) => void removed.push(name),
          }),
        },
      });
      const tab = await openLocalDatabase('one');
      const done = vi.fn();
      void tab?.destroy(async () => true).then(done, done);
      await vi.advanceTimersByTimeAsync(4000);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(done).toHaveBeenCalledOnce();
      expect(removed).toEqual(['catch-one.sqlite']);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('deletes files of which one is in use', () => {
    const inUse = new DOMException('In use', 'NoModificationAllowedError');
    function storeFiles(names: string[], held: string) {
      const files = new Set(names);
      vi.stubGlobal('navigator', {
        ...navigator,
        locks: navigator.locks,
        storage: {
          getDirectory: async () => ({
            keys: async function* () {
              yield* [...files];
            },
            removeEntry: async (name: string) => {
              if (name === held) throw inUse;
              files.delete(name);
            },
          }),
        },
      });
      return files;
    }

    it.each(['of another account', 'of this page'])(
      'all but that one, and says that it is left (%s)',
      async (whose) => {
        const files = storeFiles(
          ['catch-ada.sqlite-journal', 'catch-ada.sqlite-wal', 'catch-ada.sqlite'],
          'catch-ada.sqlite-journal',
        );
        const deleting =
          whose === 'of this page'
            ? (await openLocalDatabase('ada'))?.destroy(async () => true)
            : deleteLocalDatabase('ada');
        await expect(deleting).rejects.toBe(inUse);
        expect([...files]).toEqual(['catch-ada.sqlite-journal']);
      },
    );

    it('but not the journals of a database that stays, which may need them', async () => {
      const names = ['catch-ada.sqlite-journal', 'catch-ada.sqlite'];
      const files = storeFiles(names, 'catch-ada.sqlite');
      await expect(deleteLocalDatabase('ada')).rejects.toBe(inUse);
      expect([...files]).toEqual(names);
    });

    it('and none of an account whose id starts with this one’s', async () => {
      const files = storeFiles(['catch-ada2.sqlite', 'catch-ada.sqlite'], '');
      await deleteLocalDatabase('ada');
      expect([...files]).toEqual(['catch-ada2.sqlite']);
    });
  });

  it('has nothing to delete where the browser has no file system', async () => {
    vi.stubGlobal('navigator', { locks: navigator.locks });
    await expect(deleteLocalDatabase('one')).resolves.toBeUndefined();
  });

  it('opens without Web Locks', async () => {
    vi.stubGlobal('navigator', { storage: navigator.storage });
    mocks.open.mockClear();
    await openLocalDatabase('one');
    expect(mocks.open).toHaveBeenCalledOnce();
  });
});

describe('a database that does not answer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    useSqlite();
    mocks.open.mockImplementation(async () => ({ execute: () => new Promise(() => {}) }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    updateSyncStatus({ incompatibility: null, signedOut: false });
  });

  /** Reads the device's rows, which are not coming. What it returns is called once that is given up. */
  async function read() {
    const local = await openLocalDatabase('silent');
    const adapter = local?.persistence.resolvePersistenceForCollection?.({
      collectionId: 'notes',
      mode: 'sync-present',
      schemaVersion: 1,
    }).adapter;
    const done = vi.fn();
    void adapter?.getStreamPosition?.('notes').then(done);
    return done;
  }
  /** Whether a page gives up on them within a minute. */
  async function givesUp() {
    const done = await read();
    await vi.advanceTimersByTimeAsync(60_000);
    return done.mock.calls.length > 0;
  }
  const mark = { [API_PROTOCOL_HEADER]: '1' };
  const rows = () => new Response('[]', { headers: { ...mark, 'electric-handle': '1' } });
  /** Has the server answer the check with this range, and for each table with what `table` gives. */
  const serve = (range = { min: 1, max: 1000 }, table: (path: string) => unknown = rows) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const { pathname } = new URL(input, 'https://catch.example');
      if (pathname.startsWith('/api/shapes/')) {
        asked.push(pathname);
        return table(pathname);
      }
      const isCheck = pathname === '/api/compatibility';
      return Response.json(isCheck ? range : { user: {} }, { headers: mark });
    });
    return asked;
  };

  it('is given up for the server’s rows', async () => {
    const asked = serve();
    expect(await givesUp()).toBe(true);
    expect(asked).toEqual(['/api/shapes/notes']);
  });

  it('is waited for while sync is paused, when the server gives no rows either', async () => {
    serve({ min: 999, max: 1000 });
    expect(await givesUp()).toBe(false);
  });

  it('is waited for while the session has ended', async () => {
    serve();
    updateSyncStatus({ signedOut: true });
    expect(await givesUp()).toBe(false);
  });

  // As a page starts it has asked for no table yet: that waits for the device too.
  it.each<[string, () => unknown]>([
    ['a proxy refuses the tables', () => new Response(null, { status: 401 })],
    ['a sign-in page answers for the tables', () => new Response('<html>Sign in</html>')],
    ['Electric is down', () => new Response(null, { status: 502, headers: mark })],
    ['the server does not answer for the tables', () => new Promise(() => {})],
  ])('is waited for while %s, though the check works', async (_, table) => {
    const asked = serve(undefined, table);
    expect(await givesUp()).toBe(false);
    // Once for each ten seconds without an answer, and never while the last is still open.
    expect(asked.length).toBeGreaterThanOrEqual(1);
    expect(asked.length).toBeLessThanOrEqual(6);
    serve();
    expect(await givesUp()).toBe(true);
  });

  it('is given up although a proxy refuses another table', async () => {
    const { compatibleShapeFetch } = await import('./compatibility');
    serve(undefined, (path) =>
      path.endsWith('/notes') ? rows() : new Response(null, { status: 401 }),
    );
    const tags = compatibleShapeFetch('https://catch.example/api/shapes/tags');
    await expect(tags).rejects.toBeInstanceOf(TypeError);
    expect(await givesUp()).toBe(true);
  });

  it('is not given up if it answers before the server says that it has the rows', async () => {
    let answerTable = () => {};
    const asked = serve(
      undefined,
      () =>
        new Promise((resolve) => {
          answerTable = () => resolve(rows());
        }),
    );
    let answerFirst: (() => void) | undefined;
    mocks.open.mockImplementation(async () => ({
      execute: () =>
        new Promise((resolve) => {
          answerFirst ??= () => resolve([]);
        }),
    }));
    const gaveUp = await read();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(asked).toHaveLength(1);
    answerFirst?.();
    await vi.advanceTimersByTimeAsync(100);
    answerTable();
    await vi.advanceTimersByTimeAsync(5000);
    expect(gaveUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toHaveLength(2);
    answerTable();
    await vi.advanceTimersByTimeAsync(100);
    expect(gaveUp).toHaveBeenCalledOnce();
  });
});

describe('once the server is back', () => {
  it('has the outbox try again, but is no news of the connection', () => {
    const detector = createOnlineDetector();
    const changed = vi.fn();
    const connected = vi.fn();
    detector.subscribe(changed);
    const stop = detector.onConnection(connected);
    mocks.back();
    expect(changed).toHaveBeenCalledOnce();
    expect(connected).not.toHaveBeenCalled();
    // As when an account stays after all.
    detector.wakeOutbox();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(connected).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    expect(changed).toHaveBeenCalledTimes(3);
    expect(connected).toHaveBeenCalledOnce();
    stop();
    window.dispatchEvent(new Event('online'));
    expect(connected).toHaveBeenCalledOnce();
    // As signing out does.
    detector.dispose();
    mocks.back();
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it('goes on after a listener that fails, in the middle of an answer', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const detector = createOnlineDetector();
    detector.subscribe(() => {
      throw new Error('Not now');
    });
    const changed = vi.fn();
    detector.subscribe(changed);
    expect(() => mocks.back()).not.toThrow();
    expect(changed).toHaveBeenCalledOnce();
    detector.dispose();
  });
});
