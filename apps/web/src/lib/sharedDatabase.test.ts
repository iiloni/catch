import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createCollection, type SyncConfig } from '@tanstack/db';
import { persistedCollectionOptions } from '@tanstack/db-sqlite-persistence-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalDatabase } from './localStore';

// Tabs of one account share a database, but each runs its own stream and numbers its own
// writes (ADR 0007). These tests run real tabs of the patched persistence package on one
// SQLite file and choose the order their streams deliver in.

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

type Row = { id: string; text?: string; pinned?: boolean };
type Sync = Parameters<SyncConfig<Row, string>['sync']>[0];
type Change = { offset: string; row: Row };

/** The server's log for the shape. Like Electric, an update carries only what it changed. */
const log: Change[] = [
  { offset: '10_0', row: { id: 'note', text: 'middle' } },
  { offset: '20_0', row: { id: 'note', text: 'newest' } },
  { offset: '30_0', row: { id: 'note', pinned: true } },
];
const snapshot: Row = { id: 'note', text: 'old', pinned: false };
const order = (offset: string) => {
  const [tx = '', op] = offset.split('_');
  return Number(tx) + (op === 'inf' ? 0.5 : 0);
};
const changesAfter = (from: string, to = '30_0') =>
  log.filter((c) => order(c.offset) > order(from) && order(c.offset) <= order(to));

let directory: string;
let clock: number;
/** The database refuses rows with this text, as a locked or full one would. */
let refused: string | null;
const openTabs: Tab[] = [];
/** Long enough for tabs to hear of each other's writes and number theirs after them. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

type Tab = Awaited<ReturnType<typeof openTab>>;

async function openTab() {
  const sqlite = new DatabaseSync(join(directory, 'shared.sqlite'));
  sqlite.exec('PRAGMA busy_timeout = 0');
  mocks.open.mockResolvedValue({
    execute: async (sql: string, params: readonly unknown[] = []) => {
      const text = refused;
      if (text && params.some((param) => String(param).includes(text))) {
        throw new Error('disk is full');
      }
      for (;;) {
        try {
          return sqlite.prepare(sql).all(...(params as SQLInputValue[]));
        } catch (error) {
          // Another tab is in the middle of a write.
          if (!String(error).includes('database is locked')) throw new Error(String(error));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      }
    },
    close: () => sqlite.close(),
  });
  const local = await openLocalDatabase('shared');
  if (!local) throw new Error('Database failed to open');
  let sync: Sync | undefined;
  const collection = createCollection(
    persistedCollectionOptions<Row, string>({
      id: 'notes',
      getKey: (row) => row.id,
      persistence: local.persistence,
      schemaVersion: 1,
      startSync: true,
      sync: {
        rowUpdateMode: 'partial',
        sync: (params) => {
          sync = params as Sync;
        },
      },
    }),
  );
  await vi.waitFor(() => expect(sync).toBeDefined());
  await new Promise((resolve) => setTimeout(resolve, 5));

  const position = () =>
    sync?.metadata?.collection.get('electric:resume') as
      | { kind: string; offset?: string }
      | undefined;
  const tab = {
    collection,
    position,
    text: () => collection.get('note')?.text,
    shown: () => {
      const { id, text, pinned } = collection.get('note') ?? {};
      return { id, text, pinned };
    },
    /** What the stream does when its response arrives. Resolves once the change is saved. */
    receive: (offset: string, rows: Row[], { truncate = false, handle = 'shape' } = {}) => {
      if (!sync) throw new Error('Not syncing');
      sync.begin();
      if (truncate) sync.truncate();
      for (const value of rows) sync.write({ type: truncate ? 'insert' : 'update', value });
      sync.metadata?.collection.set('electric:resume', {
        kind: 'resume',
        offset,
        handle,
        shapeId: 'notes',
        updatedAt: clock++,
      });
      return Promise.resolve(sync.commit());
    },
    snapshot: () => tab.receive('0_inf', [snapshot], { truncate: true }),
    close: async () => {
      openTabs.splice(openTabs.indexOf(tab), 1);
      await collection.cleanup();
      sqlite.close();
    },
  };
  openTabs.push(tab);
  return tab;
}

/** Loads the page again: rows from the database, then what the server has after its position. */
async function reload() {
  const tab = await openTab();
  await vi.waitFor(() => expect(tab.collection.size).toBe(1));
  const saved = tab.shown();
  const position = tab.position();
  if (position?.kind === 'resume' && position.offset) {
    await tab.receive(
      '30_0',
      changesAfter(position.offset).map((change) => change.row),
    );
  } else {
    await tab.snapshot();
    await tab.receive(
      '30_0',
      changesAfter('0_inf').map((change) => change.row),
    );
  }
  const shown = tab.shown();
  await tab.close();
  return { saved, position, shown };
}

const newest = { id: 'note', text: 'newest', pinned: true };
const edit = (offset: string) => log.filter((c) => c.offset === offset).map((c) => c.row);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'catch-tabs-'));
  clock = 1;
  refused = null;
  const held = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => ({ keys: async function* () {} }) },
    locks: {
      request: (name: string, options: unknown, callback?: () => Promise<unknown>) => {
        const run = (callback ?? options) as () => Promise<unknown>;
        const turn = (held.get(name) ?? Promise.resolve()).then(run, run);
        held.set(name, turn);
        return turn;
      },
    },
  });
});

afterEach(async () => {
  for (const tab of [...openTabs]) await tab.close();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function twoTabs() {
  const a = await openTab();
  await a.snapshot();
  const b = await openTab();
  expect(b.text()).toBe('old');
  return { a, b };
}

describe('two tabs saving to one database', () => {
  it('keeps an edit when another tab saves under the same number', async () => {
    const { a, b } = await twoTabs();
    // Both number their write before hearing of the other's.
    await Promise.all([
      a.receive('0_inf', []),
      b.receive('20_0', [...edit('10_0'), ...edit('20_0')]),
    ]);
    await b.receive('20_0', []);
    const { saved, shown } = await reload();
    expect(saved.text).toBe('newest');
    expect(shown).toEqual(newest);
  });

  it('keeps an edit that both tabs save under numbers already taken', async () => {
    const { a, b } = await twoTabs();
    const both = [...edit('10_0'), ...edit('20_0')];
    await Promise.all([b.receive('0_inf', []), a.receive('20_0', both)]);
    await Promise.all([a.receive('20_0', []), b.receive('20_0', both)]);
    await b.receive('20_0', []);
    expect((await reload()).shown).toEqual(newest);
  });

  it('does not put back an older edit that a slow tab saves last', async () => {
    const { a, b } = await twoTabs();
    await b.receive('10_0', edit('10_0'));
    await b.receive('20_0', edit('20_0'));
    await settle();
    await a.receive('10_0', edit('10_0'));
    await a.close();
    await b.receive('20_0', []);
    const { saved, shown } = await reload();
    expect(saved.text).toBe('newest');
    expect(shown).toEqual(newest);
  });

  it('does not move past an edit that another tab’s snapshot took out', async () => {
    const a = await openTab();
    const b = await openTab();
    await a.snapshot();
    await a.receive('20_0', [...edit('10_0'), ...edit('20_0')]);
    await settle();
    // Another copy of the shape, from before the edit.
    await b.receive('0_inf', [snapshot], { truncate: true, handle: 'other' });
    await settle();
    await a.receive('30_0', edit('30_0'));
    await b.close();
    await a.close();
    expect((await reload()).shown).toEqual(newest);
  });

  it('never shows an older edit in a tab that already has a newer one', async () => {
    const { a, b } = await twoTabs();
    await b.receive('20_0', [...edit('10_0'), ...edit('20_0')]);
    await settle();
    await a.receive('10_0', edit('10_0'));
    await settle();
    expect(b.text()).toBe('newest');
  });

  it('shows another tab’s edit when it follows from what the tab has', async () => {
    const { a, b } = await twoTabs();
    await a.receive('10_0', edit('10_0'));
    await vi.waitFor(() => expect(b.text()).toBe('middle'));
    await a.receive('20_0', edit('20_0'));
    await vi.waitFor(() => expect(b.text()).toBe('newest'));
  });
});

describe('a write the database refuses', () => {
  it('holds the saved position back', async () => {
    const { a, b } = await twoTabs();
    await b.close();
    refused = 'middle';
    await expect(a.receive('10_0', edit('10_0'))).rejects.toThrow('disk is full');
    await expect(a.receive('30_0', edit('30_0'))).rejects.toThrow('disk is full');
    await a.close();
    refused = null;
    const { position, shown } = await reload();
    expect(position?.offset).toBe('0_inf');
    expect(shown).toEqual(newest);
  });

  it('is saved with the next change', async () => {
    const { a, b } = await twoTabs();
    await b.close();
    refused = 'middle';
    await expect(a.receive('10_0', edit('10_0'))).rejects.toThrow('disk is full');
    refused = null;
    await a.receive('30_0', edit('30_0'));
    const { saved, position } = await reload();
    expect(saved).toEqual({ id: 'note', text: 'middle', pinned: true });
    expect(position?.offset).toBe('30_0');
  });
});

it('applies a transaction that arrives twice once', async () => {
  const { a } = await twoTabs();
  const local = await openLocalDatabase('shared');
  const adapter = local?.persistence.resolvePersistenceForCollection?.({
    collectionId: 'notes',
    mode: 'sync-present',
    schemaVersion: 1,
  }).adapter;
  const write = (txId: string, text: string) =>
    adapter?.applyCommittedTx('notes', {
      txId,
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: [{ type: 'update', key: 'note', value: { text } }],
    });
  await write('first', 'first');
  await write('second', 'second');
  await write('first', 'first');
  expect(await adapter?.loadSubset('notes', {})).toMatchObject([{ value: { text: 'second' } }]);
  await a.close();
});

describe('a database an older build wrote to', () => {
  const change = (sql: string, ...params: SQLInputValue[]) => {
    const sqlite = new DatabaseSync(join(directory, 'shared.sqlite'));
    const changed = sqlite.prepare(sql).run(...params).changes;
    sqlite.close();
    return changed;
  };
  /** An older build saves positions without checking what is missing before them. */
  const saveUncheckedPosition = (offset: string) =>
    expect(
      change(
        `UPDATE collection_metadata SET value = ? WHERE key = 'electric:resume'`,
        JSON.stringify({ kind: 'resume', offset, handle: 'shape', shapeId: 'notes', updatedAt: 9 }),
      ),
    ).toBe(1);

  it('shows the saved rows, and replaces them once the server answers', async () => {
    const { a, b } = await twoTabs();
    await a.close();
    await b.close();
    saveUncheckedPosition('20_0');
    const tab = await openTab();
    await vi.waitFor(() => expect(tab.text()).toBe('old'));
    expect(tab.position()).toBeUndefined();
    // Closing before the server answers leaves the repair to the next visit.
    await tab.close();
    const { saved, position, shown } = await reload();
    expect({ saved: saved.text, position }).toEqual({ saved: 'old', position: undefined });
    expect(shown).toEqual(newest);
    // Only once: from here the tab resumes as usual.
    expect((await reload()).position?.offset).toBe('30_0');
  });

  it('is repaired again after a tab still on that build wrote to it', async () => {
    const { a, b } = await twoTabs();
    saveUncheckedPosition('10_0');
    await a.receive('20_0', edit('20_0'));
    await a.close();
    await b.close();
    const { saved, position, shown } = await reload();
    expect({ saved: saved.text, position }).toEqual({ saved: 'newest', position: undefined });
    expect(shown).toEqual(newest);
  });
});
