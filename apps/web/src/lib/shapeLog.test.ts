import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { persistedCollectionOptions } from '@tanstack/db-sqlite-persistence-core';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { createCollection, type PendingMutation } from '@tanstack/react-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalDatabase } from './localStore';
import { ShapeLogs } from './shapeLog';
import { type TakenStore, TakenWrites } from './takenWrites';

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('./compatibility', () => ({
  checkCompatibility: async () => {
    if (!online) throw new Error('Offline');
  },
}));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

type Row = { id: string; text: string };
const ROWS = /^\s*SELECT key, value, metadata, row_version/;
const POSITION = /FROM collection_metadata/;

let sqlite: DatabaseSync;
/** The queries of the device's database that fail, as ones to a damaged file would. */
let broken: RegExp | null;
/** Whether the server answers when it is asked if it is there. */
let online: boolean;
/** Holds the device's rows back from a page that starts, until it is resolved. */
let reading: Promise<void>;
/** Holds back every save but the first of a page, which then never happens: the page closed. */
let savesLeft: number;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  reading = Promise.resolve();
  broken = null;
  online = true;
  savesLeft = Number.POSITIVE_INFINITY;
  mocks.open.mockImplementation(async () => ({
    execute: async (sql: string, params: readonly unknown[] = []) => {
      if (ROWS.test(sql)) await reading;
      if (broken?.test(sql)) throw new Error('database disk image is malformed');
      try {
        return sqlite.prepare(sql).all(...(params as SQLInputValue[]));
      } catch (error) {
        // The real worker passes errors on as text, for an Error of this realm.
        throw new Error(String(error));
      }
    },
    close: () => {},
  }));
  const held = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    onLine: true,
    storage: { getDirectory: async () => ({ keys: async function* () {} }) },
    locks: {
      request: (name: string, options: unknown, callback?: () => Promise<unknown>) => {
        const run = (callback ?? options) as () => Promise<unknown>;
        if (!name.endsWith(':save')) return run();
        if (savesLeft-- <= 0) return new Promise(() => {});
        const turn = (held.get(name) ?? Promise.resolve()).then(run, run);
        held.set(name, turn);
        return turn;
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (offset: string, rows: Row[], operation: 'insert' | 'update') =>
  new Response(
    JSON.stringify([
      ...rows.map((value) => ({
        key: `"public"."notes"/"${value.id}"`,
        value,
        headers: { operation, txids: [1] },
      })),
      { headers: { control: 'up-to-date' } },
    ]),
    {
      headers: {
        'content-type': 'application/json',
        'electric-handle': 'log',
        'electric-offset': offset,
        'electric-schema': '{"id":{"type":"text"},"text":{"type":"text"}}',
        'electric-cursor': offset,
        'electric-up-to-date': '',
      },
    },
  );

/** Opens a page whose stream gets these answers, one after another. */
async function openPage(
  answers: Response[],
  logs = new ShapeLogs(),
  answering: Promise<void> = Promise.resolve(),
) {
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    asked.push(new URL(String(input)).searchParams.get('offset') ?? '');
    await answering;
    return answers.shift() ?? new Promise<Response>(() => {});
  };
  const local = await openLocalDatabase('stream-test', (id) => logs.of(id).startOver());
  if (!local) throw new Error('Database failed to open');
  const options = persistedCollectionOptions<Row, string>({
    ...(logs.follow(
      electricCollectionOptions({
        id: 'notes',
        getKey: (row: Row) => row.id,
        shapeOptions: {
          url: 'https://catch.example/api/shapes/notes',
          fetchClient: logs.fetchFor('notes', fetch),
        },
      } as never),
    ) as object),
    persistence: local.persistence,
    schemaVersion: 1,
    startSync: true,
  } as never);
  const { sync } = options.sync;
  options.sync.sync = logs.startingOver('notes', sync as never) as never;
  const collection = createCollection(options);
  collection.subscribeChanges(() => {});
  return { collection, local, asked, logs };
}

/** The note's text in the device's database, and the offset it claims to be from. */
function saved() {
  const table = sqlite
    .prepare("SELECT table_name AS name FROM collection_registry WHERE collection_id = 'notes'")
    .get()?.name;
  const row = sqlite.prepare(`SELECT value FROM ${table}`).get();
  const resume = sqlite
    .prepare("SELECT value FROM collection_metadata WHERE key = 'electric:resume'")
    .get();
  return {
    text: JSON.parse(String(row?.value)).text as string,
    offset: JSON.parse(String(resume?.value)).offset as string,
  };
}

it('claims no rows it has not saved, when more streams while the device is still read', async () => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  const page = await openPage([
    answer('10_0', [], 'update'),
    answer('20_0', [{ id: 'a', text: 'new' }], 'update'),
  ]);
  await vi.waitFor(() => expect(page.asked.length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Closes after its first save.
  savesLeft = 1;
  read();
  await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(saved()).toEqual({ text: 'old', offset: '10_0' });
});

it('saves all that streamed while the device was still read', async () => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  const page = await openPage([
    answer('10_0', [], 'update'),
    answer('20_0', [{ id: 'a', text: 'new' }], 'update'),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  read();
  await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'new', offset: '20_0' }));
});

it('saves all that streamed while the device was read again, in a page that stayed open', async () => {
  const answers = [answer('0_0', [{ id: 'a', text: 'old' }], 'insert')];
  const page = await openPage(answers);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await page.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  answers.push(answer('10_0', [], 'update'), answer('20_0', [{ id: 'a', text: 'new' }], 'update'));
  page.collection.startSyncImmediate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  read();
  await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'new', offset: '20_0' }));
});

describe('a note the server took before the first snapshot came', () => {
  /** Electric's first answer. It has the transactions before this one. */
  const snapshot = (next: string, rows: Row[]) => {
    const end = { control: 'snapshot-end', xmin: next, xmax: next, xip_list: [] };
    const messages = [
      ...rows.map((value) => ({ key: value.id, value, headers: { operation: 'insert' } })),
      { headers: end },
      { headers: { control: 'up-to-date' } },
    ];
    const { headers } = answer('0_0', [], 'insert');
    // The client takes an answer with the cursor of an earlier one for the browser's cached copy.
    headers.set('electric-cursor', next);
    return new Response(JSON.stringify(messages), { headers });
  };

  it.each([
    ['stays until it streams when that is from before it', '7', [], 1],
    ['is left to the rows when that has it', '8', [{ id: 'a', text: 'newer' }], 0],
  ])('%s', async (_, next, rows, left) => {
    const kept = new Map<string, string>();
    const store: TakenStore = {
      take: async (id, value) => void kept.set(id, value),
      all: async () => [...kept].map(([id, value]) => ({ id, value })),
      get: async (id) => kept.get(id) ?? null,
      forget: async (id) => void kept.delete(id),
    };
    const answers: Response[] = [];
    const logs = new ShapeLogs();
    let respond = () => {};
    const first = new Promise<void>((resolve) => {
      respond = resolve;
    });
    const page = await openPage(answers, logs, first);
    const device = { store, rows: page.local.rows };
    const writes = new TakenWrites(logs, { notes: page.collection as never }, device);
    const sentAt = await writes.placeOf('notes');
    expect(sentAt).toBeNull();
    const note = { id: 'a', text: 'mine' };
    const mutation = {
      ...{ type: 'insert', key: 'a', globalKey: 'KEY::notes/a', collection: page.collection },
      ...{ modified: note, original: {}, changes: {}, optimistic: true },
    } as unknown as PendingMutation;
    await writes.take('w', [{ mutation, txid: 7, sentAt }]);
    writes.show('w');
    expect(page.collection.get('a')?.text).toBe('mine');

    answers.push(snapshot(next, rows));
    respond();
    await vi.waitFor(() => expect(page.collection.status).toBe('ready'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page.collection.get('a')?.text).toBe(rows[0]?.text ?? 'mine');
    expect(kept.size).toBe(left);
    if (left)
      expect(JSON.parse(kept.get('w') ?? '').sent[0].sentAt).toMatchObject({ handle: 'log' });
    await page.collection.cleanup();
    await page.local.destroy();
  });
});

describe('when the device’s rows cannot be read', () => {
  const news = () => [
    answer('30_0', [{ id: 'a', text: 'new' }], 'insert'),
    answer('40_0', [{ id: 'a', text: 'newest' }], 'update'),
  ];
  /** A device that has a note, at an offset of its own. */
  async function visited() {
    const page = await openPage([answer('10_0', [{ id: 'a', text: 'old' }], 'insert')]);
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '10_0' }));
    await page.collection.cleanup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  it.each([
    ['rows', ROWS],
    ['position', POSITION],
  ])('takes them from the server if its %s fail to load, and saves none', async (_, query) => {
    await visited();
    broken = query;
    const page = await openPage(
      query === ROWS ? [answer('20_0', [], 'update'), ...news()] : news(),
    );
    await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('newest'));
    expect(page.collection.status).toBe('ready');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saved()).toEqual({ text: 'old', offset: '10_0' });

    // The next page reads them and goes on from there.
    broken = null;
    await page.collection.cleanup();
    const next = await openPage([]);
    await vi.waitFor(() => expect(next.collection.get('a')?.text).toBe('old'));
    expect(next.asked[0]).toBe('10_0');
  });

  describe('for a long time', () => {
    beforeEach(async () => {
      await visited();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      reading = new Promise(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('takes them from the server, and saves none', async () => {
      const page = await openPage([answer('20_0', [], 'update'), ...news()]);
      await vi.advanceTimersByTimeAsync(9000);
      expect(page.asked).toEqual(['10_0']);
      await vi.advanceTimersByTimeAsync(5000);
      expect(page.collection.get('a')?.text).toBe('newest');
      expect(page.collection.status).toBe('ready');
      expect(saved()).toEqual({ text: 'old', offset: '10_0' });
    });

    it('waits on without a server, and shows them when they come', async () => {
      let read = () => {};
      reading = new Promise((resolve) => {
        read = resolve;
      });
      online = false;
      const page = await openPage([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.collection.size).toBe(0);
      read();
      await vi.advanceTimersByTimeAsync(100);
      expect(page.collection.get('a')?.text).toBe('old');
    });
  });
});
