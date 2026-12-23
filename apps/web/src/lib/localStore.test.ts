import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalDatabase } from './localStore';

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

afterEach(() => vi.restoreAllMocks());

it('resyncs an upgraded collection without resetting other collections during leadership', async () => {
  const sqlite = new DatabaseSync(':memory:');
  mocks.open.mockResolvedValue({
    execute: async <T>(sql: string, params: readonly unknown[] = []): Promise<readonly T[]> => {
      try {
        return sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[];
      } catch (error) {
        // The real OPFS worker serializes SQLite errors and creates an Error in this realm.
        throw new Error(String(error));
      }
    },
    close: () => sqlite.close(),
  });
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_name: string, _options: unknown, callback: () => Promise<void>) => callback(),
    },
  });
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => ({ keys: async function* () {} }) },
  });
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
    await local.destroy();
  }
});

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
    await Promise.all(tabs.map((tab) => tab?.destroy()));
  });

  it('tries once more when a tab on an older build got in the way', async () => {
    mocks.open.mockRejectedValueOnce(failure);
    const tab = await openLocalDatabase('one');
    expect(tab).not.toBeNull();
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
    await tab?.destroy();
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
    await tab?.destroy();
  });

  it('opens without Web Locks', async () => {
    vi.stubGlobal('navigator', { storage: navigator.storage });
    mocks.open.mockClear();
    await openLocalDatabase('one');
    expect(mocks.open).toHaveBeenCalledOnce();
  });
});
