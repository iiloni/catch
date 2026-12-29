import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { persistedCollectionOptions } from '@tanstack/db-sqlite-persistence-core';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { createCollection, type PendingMutation } from '@tanstack/react-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCatchUp } from './catchUp';
import { openLocalDatabase } from './localStore';
import { shapeFetch } from './shapeFetch';
import { ShapeLogs } from './shapeLog';
import { retryingShape, tryAgainSoon } from './shapeRetry';
import { type TakenStore, TakenWrites } from './takenWrites';

const mocks = vi.hoisted(() => ({ open: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock('./compatibility', () => ({
  serverGivesRows: async () => online,
  compatibleShapeFetch: mocks.fetch,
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
/** Whether the server would give the rows. */
let online: boolean;
/** Holds the device's rows back from a page that starts, until it is resolved. */
let reading: Promise<void>;
/** Holds back every save but the first of a page, which then never happens: the page closed. */
let savesLeft: number;
/** Of each test its own: Electric's client remembers by it which logs the server no longer has. */
let shapeUrl: string;
let tests = 0;

beforeEach(() => {
  tests += 1;
  shapeUrl = `https://catch.example/${tests}/api/shapes/notes`;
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const answer = (
  offset: string,
  rows: Row[],
  operation: 'insert' | 'update',
  { handle = 'log', txid = 1 } = {},
) =>
  new Response(
    JSON.stringify([
      ...rows.map((value) => ({
        key: `"public"."notes"/"${value.id}"`,
        value,
        headers: { operation, txids: [txid] },
      })),
      { headers: { control: 'up-to-date' } },
    ]),
    {
      headers: {
        'content-type': 'application/json',
        'electric-handle': handle,
        'electric-offset': offset,
        'electric-schema': '{"id":{"type":"text"},"text":{"type":"text"}}',
        // A cursor seen in the last minute has the client take the answer for one from a cache.
        'electric-cursor': crypto.randomUUID(),
        'electric-up-to-date': '',
      },
    },
  );

/** Opens a page whose stream gets these answers, one after another. */
async function openPage(
  answers: Array<Response | Promise<Response>>,
  logs = new ShapeLogs(),
  isDevelopment = false,
) {
  const asked: string[] = [];
  /** Which of these had a mark that no cache knows. */
  const marked: boolean[] = [];
  const catchUp = createCatchUp();
  catchUp.watch('notes', logs.of('notes'), true);
  const fetch = catchUp.follow(async (input) => {
    const { searchParams } = new URL(String(input));
    asked.push(searchParams.get('offset') ?? '');
    marked.push(searchParams.has('cache-buster'));
    return answers.shift() ?? new Promise<Response>(() => {});
  });
  mocks.fetch.mockImplementation(fetch);
  const local = await openLocalDatabase('stream-test', (id) => logs.of(id).startOver());
  if (!local) throw new Error('Database failed to open');
  const options = persistedCollectionOptions<Row, string>({
    ...(logs.follow(
      electricCollectionOptions({
        id: 'notes',
        getKey: (row: Row) => row.id,
        shapeOptions: {
          url: shapeUrl,
          fetchClient: logs.fetchFor('notes', isDevelopment ? shapeFetch : fetch),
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
  return { collection, local, asked, marked, logs, catchUp };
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

it('says when rows are on screen, without waiting for them to be saved', async () => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  const logs = new ShapeLogs();
  const seen: (string | undefined)[] = [];
  let page: Awaited<ReturnType<typeof openPage>> | undefined;
  logs.of('notes').onCaughtUp(async () => {
    await logs.of('notes').shown();
    seen.push(page?.collection.get('a')?.text);
  });
  page = await openPage(
    [answer('10_0', [], 'update'), answer('20_0', [{ id: 'a', text: 'new' }], 'update')],
    logs,
  );
  await vi.waitFor(() => expect(page?.asked.length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(seen).toEqual([]);
  // The second save never ends.
  savesLeft = 1;
  read();
  await vi.waitFor(() => expect(seen.at(-1)).toBe('new'));
  expect(saved()).toEqual({ text: 'old', offset: '10_0' });
});

it.each([
  ['nothing has changed', [], 'old'],
  ['a row has changed', [{ id: 'a', text: 'new' }], 'new'],
])('is behind until the answer is on screen when %s', async (_, changed, text) => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();
  const held = Promise.withResolvers<Response>();
  const page = await openPage([held.promise]);
  await vi.waitFor(() => expect(page.catchUp.isShown()).toBe(true), { timeout: 3000 });
  held.resolve(answer('10_0', changed, 'update'));
  await vi.waitFor(() => expect(page.catchUp.getMissing()).toBe('nothing'), { interval: 5 });
  expect(page.collection.get('a')?.text).toBe(text);
});

it('is not waited for once its collection is cleaned up, until that starts again', async () => {
  const held = Promise.withResolvers<Response>();
  const answers = [held.promise];
  const page = await openPage(answers);
  await vi.waitFor(() => expect(page.asked).toHaveLength(1));
  expect(page.catchUp.getMissing()).toBe('arriving');
  await page.collection.cleanup();
  expect(page.catchUp.getMissing()).toBe('nothing');
  page.collection.startSyncImmediate();
  await vi.waitFor(() => expect(page.catchUp.getMissing()).toBe('arriving'));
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

it('has the device’s rows anew once a collection that was cleaned up starts again', async () => {
  const page = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await page.collection.cleanup();
  const read = Promise.withResolvers<void>();
  reading = read.promise;
  page.collection.startSyncImmediate();
  const hydrated = vi.fn();
  void page.logs.of('notes').hydrated.then(hydrated);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(hydrated).not.toHaveBeenCalled();
  read.resolve();
  await vi.waitFor(() => expect(hydrated).toHaveBeenCalled());
  expect(page.collection.get('a')?.text).toBe('old');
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

/** The taken writes of this device, which outlive its pages. */
function keptWrites() {
  const kept = new Map<string, string>();
  const store: TakenStore = {
    take: async (id, value) => void kept.set(id, value),
    all: async () => [...kept].map(([id, value]) => ({ id, value })),
    get: async (id) => kept.get(id) ?? null,
    revise: async (id, revise) => {
      const value = kept.get(id);
      const next = value === undefined ? null : revise(value);
      if (next === null) kept.delete(id);
      else kept.set(id, next);
    },
    forget: async (id, value) => {
      if (value === undefined || kept.get(id) === value) kept.delete(id);
    },
  };
  const on = ({ logs, collection, local }: Awaited<ReturnType<typeof openPage>>) => {
    const writes = new TakenWrites(
      logs,
      { notes: collection as never },
      { store, rows: local.rows },
    );
    /** The server takes a change to the note as this transaction. */
    const take = async (text: string, txid: number, type = 'update') => {
      const mutation = {
        type,
        key: 'a',
        globalKey: 'KEY::notes/a',
        modified: { id: 'a', text },
        original: { id: 'a', text: 'old' },
        changes: { text },
        collection,
        optimistic: true,
        mutationId: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as PendingMutation;
      const sentAt = await writes.placeOf('notes');
      await writes.take('w', [{ mutation, txid, sentAt }]);
      writes.show('w');
    };
    return { writes, take };
  };
  return { kept, on };
}
/** An answer that arrives when it is let. */
function later(response: Response) {
  let arrive = () => {};
  const waiting = new Promise<Response>((resolve) => {
    arrive = () => resolve(response);
  });
  return { waiting: waiting as unknown as Response, arrive };
}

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
    const { kept, on } = keptWrites();
    const first = later(snapshot(next, rows));
    const page = await openPage([first.waiting]);
    await on(page).take('mine', 7, 'insert');
    expect(JSON.parse(kept.get('w') ?? '').sent[0].sentAt).toBeNull();
    expect(page.collection.get('a')?.text).toBe('mine');
    first.arrive();
    await vi.waitFor(() => expect(page.collection.status).toBe('ready'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page.collection.get('a')?.text).toBe(rows[0]?.text ?? 'mine');
    expect(kept.size).toBe(left);
    if (left)
      expect(JSON.parse(kept.get('w') ?? '').sent[0].sentAt).toMatchObject({ handle: 'log' });
  });
});

describe('rows an older build saved', () => {
  /** A device with a note, whose offset says nothing of what may be missing before it. */
  async function visited() {
    const page = await openPage([answer('10_0', [{ id: 'a', text: 'old' }], 'insert')]);
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '10_0' }));
    await page.collection.cleanup();
    sqlite.exec(`UPDATE collection_metadata SET value = json_remove(value, '$.gapless')`);
  }
  const mark = () =>
    sqlite.prepare(`SELECT json_extract(value, '$.gapless') AS mark FROM collection_metadata`).get()
      ?.mark;
  const text = (page: Awaited<ReturnType<typeof openPage>>) => page.collection.get('a')?.text;

  /** Every text of the note that the page shows from here on. */
  function watchText(page: Awaited<ReturnType<typeof openPage>>) {
    const shown = new Set([text(page)]);
    page.collection.subscribeChanges(() => shown.add(text(page)));
    return shown;
  }
  it('stay on screen until a snapshot replaces them, from which the next page goes on', async () => {
    await visited();
    const snapshot = later(answer('10_0', [{ id: 'a', text: 'newer' }], 'insert'));
    const page = await openPage([snapshot.waiting]);
    await vi.waitFor(() => expect(text(page)).toBe('old'));
    expect(page.asked).toEqual(['-1']);
    // Nothing that a page which closes here leaves behind may pass for a repair.
    expect(saved()).toEqual({ text: 'old', offset: '10_0' });
    expect(mark()).toBeNull();
    snapshot.arrive();
    await vi.waitFor(() => expect(text(page)).toBe('newer'));
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'newer', offset: '10_0' }));
    await page.collection.cleanup();
    const next = await openPage([]);
    await vi.waitFor(() => expect(text(next)).toBe('newer'));
    expect(next.asked).toEqual(['10_0']);
  });

  it('go when the server no longer has them', async () => {
    await visited();
    const page = await openPage([answer('10_0', [{ id: 'b', text: 'other' }], 'insert')]);
    await vi.waitFor(() => expect(page.collection.has('b')).toBe(true));
    expect(page.collection.has('a')).toBe(false);
  });

  it.each([
    ['of the same log', 'log'],
    ['of a new log', 'new'],
  ])('leave a change the server took before on screen through a snapshot %s', async (_, handle) => {
    await visited();
    const { kept, on } = keptWrites();
    // The app closes before the change streams back.
    const closed = await openPage([]);
    await vi.waitFor(() => expect(text(closed)).toBe('old'));
    await on(closed).take('mine', 7);
    await closed.collection.cleanup();
    expect(kept.size).toBe(1);

    // Offline it shows over the rows the device has.
    const offline = await openPage([]);
    await on(offline).writes.restore();
    expect(text(offline)).toBe('mine');
    await offline.collection.cleanup();

    const mine = { handle, txid: 7 };
    const snapshot = later(answer('12_0', [{ id: 'a', text: 'mine' }], 'insert', mine));
    const page = await openPage([snapshot.waiting]);
    await on(page).writes.restore();
    const shown = watchText(page);
    snapshot.arrive();
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'mine', offset: '12_0' }));
    await vi.waitFor(() => expect(kept.size).toBe(0));
    expect([...shown]).toEqual(['mine']);
  });

  it('leave a change made while the snapshot is on its way on screen until it streams', async () => {
    await visited();
    const { kept, on } = keptWrites();
    const snapshot = later(answer('12_0', [{ id: 'a', text: 'theirs, before' }], 'insert'));
    const change = later(answer('13_0', [{ id: 'a', text: 'mine' }], 'update', { txid: 7 }));
    const page = await openPage([snapshot.waiting, change.waiting]);
    await vi.waitFor(() => expect(text(page)).toBe('old'));
    await on(page).take('mine', 7);
    const shown = watchText(page);
    snapshot.arrive();
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'theirs, before', offset: '12_0' }));
    expect(kept.size).toBe(1);
    change.arrive();
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'mine', offset: '13_0' }));
    await vi.waitFor(() => expect(kept.size).toBe(0));
    expect([...shown]).toEqual(['mine']);
  });
});

describe('a log that Electric’s client reads from its start again by itself', () => {
  /** An answer that says neither that anything has changed nor that this is all there is. */
  const stuck = (offset = '10_0') => {
    const { headers } = answer(offset, [], 'update');
    headers.delete('electric-up-to-date');
    return new Response('[]', { headers });
  };
  const LOOP = 4;
  const loop = () => Array.from({ length: LOOP }, () => stuck());
  const rows = (page: Awaited<ReturnType<typeof openPage>>) =>
    [...page.collection.values()].map(({ id, text }) => `${id} ${text}`).sort();

  /** A device with two notes, one of which the server then deletes for good. */
  async function visited() {
    const both = [
      { id: 'a', text: 'deleted since' },
      { id: 'b', text: 'old' },
    ];
    const page = await openPage([answer('10_0', both, 'insert')]);
    await vi.waitFor(() => expect(saved().offset).toBe('10_0'));
    await page.collection.cleanup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }
  const left = (handle: string) => answer('20_0', [{ id: 'b', text: 'new' }], 'insert', { handle });

  it.each(['log', 'next'])(
    'leaves no rows that the server has deleted (log “%s”)',
    async (handle) => {
      await visited();
      const page = await openPage([...loop(), left(handle)]);
      await vi.waitFor(() => expect(page.collection.get('b')?.text).toBe('new'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rows(page)).toEqual(['b new']);
      expect(page.asked.filter((offset) => offset === '-1')).toHaveLength(1);
      await vi.waitFor(() => expect(saved().offset).toBe('20_0'));
      await page.collection.cleanup();

      // Nor on the device, for the next page.
      const next = await openPage([]);
      await vi.waitFor(() => expect(rows(next)).toEqual(['b new']));
      expect(next.asked[0]).toBe('20_0');
    },
  );

  it('shows the device’s rows until all of the server’s are there', async () => {
    await visited();
    const all = later(left('log'));
    const page = await openPage([...loop(), all.waiting]);
    await vi.waitFor(() => expect(page.asked).toContain('-1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(page)).toEqual(['a deleted since', 'b old']);
    // A page that closes here leaves the device as it was, or to take a new snapshot.
    expect(saved().text).toBe('deleted since');
    all.arrive();
    await vi.waitFor(() => expect(rows(page)).toEqual(['b new']));
  });

  it('keeps a change the server took on screen meanwhile', async () => {
    await visited();
    const { kept, on } = keptWrites();
    const closed = await openPage([]);
    await vi.waitFor(() => expect(closed.collection.has('a')).toBe(true));
    await on(closed).take('mine', 7);
    await closed.collection.cleanup();

    const all = later(answer('20_0', [{ id: 'a', text: 'mine' }], 'insert', { txid: 7 }));
    const page = await openPage([...loop(), all.waiting]);
    await on(page).writes.restore();
    const shown = new Set([page.collection.get('a')?.text]);
    page.collection.subscribeChanges(() => shown.add(page.collection.get('a')?.text));
    await vi.waitFor(() => expect(page.asked).toContain('-1'));
    all.arrive();
    await vi.waitFor(() => expect(rows(page)).toEqual(['a mine']));
    await vi.waitFor(() => expect(kept.size).toBe(0));
    expect([...shown]).toEqual(['mine']);
  });

  it('leaves none either while the device is still reading its rows', async () => {
    await visited();
    const read = Promise.withResolvers<void>();
    reading = read.promise;
    const page = await openPage([...loop(), left('log')]);
    await vi.waitFor(() => expect(page.asked).toHaveLength(LOOP));
    await new Promise((resolve) => setTimeout(resolve, 50));
    read.resolve();
    await vi.waitFor(() => expect(rows(page)).toEqual(['b new']));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(page)).toEqual(['b new']);
    expect(page.collection.status).toBe('ready');
    await vi.waitFor(() => expect(saved().offset).toBe('20_0'));
  });

  it('leaves nothing of an answer that it had only a part of', async () => {
    await visited();
    const { headers } = stuck();
    const change = { operation: 'insert', txids: [2] };
    const part = new Response(
      JSON.stringify([
        { key: '"public"."notes"/"c"', value: { id: 'c', text: 'part' }, headers: change },
      ]),
      { headers },
    );
    const page = await openPage([part, ...loop(), left('log')]);
    await vi.waitFor(() => expect(rows(page)).toEqual(['b new']));
    // One that stays would have its rows count as syncing for good.
    expect(page.collection._state.pendingSyncedTransactions).toEqual([]);
    await vi.waitFor(() => expect(saved().offset).toBe('20_0'));
  });

  const gone = () => new Response('[]', { status: 409, headers: { 'electric-handle': 'next' } });

  it('is read as before when the server says that the log is gone', async () => {
    await visited();
    const page = await openPage([gone(), left('next')]);
    await vi.waitFor(() => expect(rows(page)).toEqual(['b new']));
    await vi.waitFor(() => expect(page.asked).toEqual(['10_0', '-1', '20_0']));
    // It did not start over: Electric's client marks the request that follows a 409, and only that.
    expect(page.marked).toEqual([false, true, false]);
    expect(page.logs.of('notes').starts).toBe(1);
  });

  it('is read once too when that is said while the device is still reading its rows', async () => {
    await visited();
    const read = Promise.withResolvers<void>();
    reading = read.promise;
    const page = await openPage([gone(), left('next')]);
    await vi.waitFor(() => expect(page.asked).toEqual(['10_0', '-1']));
    await new Promise((resolve) => setTimeout(resolve, 50));
    read.resolve();
    await vi.waitFor(() => expect(rows(page)).toEqual(['b new']));
    await vi.waitFor(() => expect(saved().offset).toBe('20_0'));
    expect(page.asked.filter((offset) => offset === '-1')).toHaveLength(1);
    expect(page.logs.of('notes').starts).toBe(1);
  });

  it('leaves none when Electric had asked ahead, and passes over the answer that it is gone', async () => {
    await visited();
    // The last of these is asked for ahead of time, and is still unused as the client gives up.
    const answers = [...Array.from({ length: 5 }, () => stuck('11_0')), gone()];
    const page = await openPage([...answers, left('next'), left('next')]);
    await vi.waitFor(() => expect(page.collection.get('b')?.text).toBe('new'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(page)).toEqual(['b new']);
    expect(page.asked.slice(0, 7)).toEqual(['10_0', ...Array(5).fill('11_0'), '-1']);
    await vi.waitFor(() => expect(saved().offset).toBe('20_0'));
  });

  it('leaves none when Electric gives up on answers of a log that it knows is gone', async () => {
    await visited();
    // This page hears that the log is gone, and closes before it has saved that.
    const hears = later(gone());
    const before = await openPage([hears.waiting]);
    await vi.waitFor(() => expect(before.asked).toEqual(['10_0']));
    savesLeft = 0;
    hears.arrive();
    await vi.waitFor(() => expect(before.asked).toEqual(['10_0', '-1']));
    await before.collection.cleanup();
    savesLeft = Number.POSITIVE_INFINITY;
    // A proxy still answers from the old log. Electric marks what it asks after such an answer too.
    const page = await openPage([...loop(), left('next'), left('next')]);
    await vi.waitFor(() => expect(page.collection.get('b')?.text).toBe('new'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(page)).toEqual(['b new']);
    expect(page.asked.slice(0, 5)).toEqual([...Array(LOOP).fill('10_0'), '-1']);
    expect(page.marked.slice(0, 5)).toEqual([false, true, true, true, false]);
  });

  it('leaves none in development either, where live requests over HTTP have a mark of ours', async () => {
    vi.stubEnv('DEV', true);
    shapeUrl = shapeUrl.replace('https:', 'http:');
    await visited();
    const answers = [answer('10_0', [], 'update')];
    const page = await openPage(answers, new ShapeLogs(), true);
    await vi.waitFor(() => expect(page.marked).toEqual([false, true]), { timeout: 3000 });
    await page.collection.cleanup();
    answers.push(...loop(), left('log'));
    page.collection.startSyncImmediate();
    await vi.waitFor(() => expect(page.collection.get('b')?.text).toBe('new'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(page)).toEqual(['b new']);
    expect(page.marked[page.asked.indexOf('-1')]).toBe(false);
  });

  it('is read once when the server has moved, so that the saved place is not used', async () => {
    await visited();
    shapeUrl = shapeUrl.replace('catch.example', 'moved.example');
    const page = await openPage([left('log')]);
    await vi.waitFor(() => expect(rows(page)).toEqual(['b new']));
    await vi.waitFor(() => expect(saved().offset).toBe('20_0'));
    expect(page.asked.filter((offset) => offset === '-1')).toHaveLength(1);
    expect(page.logs.of('notes').starts).toBe(1);
  });

  it('is looked at only once the request is made that is not called off', async () => {
    const logs = new ShapeLogs();
    const stream = logs.of('notes');
    const place = { kind: 'resume', handle: 'log', offset: '10_0' };
    stream.watch({
      commit: () => true,
      metadata: { row: {}, collection: { get: () => place, set: () => {} } },
    });
    stream.startOver = vi.fn();
    const fetchShape = logs.fetchFor('notes', async (_, init) => {
      init?.signal?.throwIfAborted();
      return stuck();
    });
    await fetchShape(`${shapeUrl}?offset=10_0`);
    // As when the tab is hidden just then. It is made again once the tab is back.
    const off = fetchShape(`${shapeUrl}?offset=-1`, { signal: AbortSignal.abort() });
    await expect(off).rejects.toThrow('aborted');
    expect(stream.startOver).not.toHaveBeenCalled();
    expect(stream.resumed).toBe(true);
    await expect(fetchShape(`${shapeUrl}?offset=-1`)).rejects.toThrow('its start');
    expect(stream.startOver).toHaveBeenCalledOnce();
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
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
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

it('holds a stream that has caught up until its rows are loaded, also while it is retried', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  try {
    const logs = new ShapeLogs();
    let loaded = () => {};
    logs.of('notes').hydrated = new Promise((resolve) => {
      loaded = resolve;
    });
    let reachable = false;
    const fetcher = vi.fn<typeof fetch>(async () => {
      if (!reachable) throw new TypeError('Failed to fetch');
      return new Response('[]', { headers: { 'electric-up-to-date': '' } });
    });
    const fetchShape = logs.fetchFor('notes', retryingShape(fetcher));
    const url = 'https://catch.example/api/shapes/notes';
    // Its first request is retried although the rows are not loaded yet.
    const first = fetchShape(url);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    reachable = true;
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await first).status).toBe(200);
    // It has caught up, so nothing makes the next one go before they are.
    fetcher.mockClear();
    const next = fetchShape(url);
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(60_000);
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).not.toHaveBeenCalled();
    loaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await next).status).toBe(200);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
