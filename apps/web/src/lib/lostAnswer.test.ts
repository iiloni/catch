import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

// A change that reached the server while its answer was lost, which is sent again (ADR 0007). The
// device's database and its outbox are real, and outlive the pages these tests open.

const USER = 'user-1';
const NOTE = '0199a0a0-0000-7000-8000-00000000000a';
const OTHERS = ['0199a0a0-0000-7000-8000-00000000000b', '0199a0a0-0000-7000-8000-00000000000c'];

const mocks = vi.hoisted(() => ({
  updateNote: vi.fn<(id: string, body: object) => Promise<unknown>>(),
  open: vi.fn<() => Promise<unknown>>(),
  close: () => {},
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `removed:${userId}`,
}));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  return { ...module, api: { ...module.api, updateNote: mocks.updateNote } };
});
vi.mock('@tanstack/offline-transactions', async (original) => {
  const module = await original<typeof import('@tanstack/offline-transactions')>();
  const startOfflineExecutor: typeof module.startOfflineExecutor = (config) => {
    const executor = module.startOfflineExecutor(config);
    mocks.close = () => executor.dispose();
    return executor;
  };
  return { ...module, startOfflineExecutor };
});
vi.mock('@tanstack/browser-db-sqlite-persistence', async (original) => ({
  ...(await original<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));
vi.mock('./shapeFetch', () => ({
  shapeFetch: async (input: string | URL) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith('/notes')) return new Promise<Response>(() => {});
    if (url.searchParams.get('offset') !== '-1')
      return new Promise<Response>((resolve) => {
        ask = resolve;
      });
    return answer('10_0', 'insert', 'old', [], [NOTE, ...OTHERS]);
  },
}));

let ask: ((response: Response) => void) | null = null;
let cursor = 1;

const at = (offset: string) => ({ handle: 'log', offset });
const paragraph = (text: string) => [{ type: 'paragraph', content: text }];

function answer(offset: string, operation: string, text: string, txids: number[], ids = [NOTE]) {
  const row = {
    user_id: USER,
    content: JSON.stringify(paragraph(text)),
    color: 'default',
    status: null,
    is_pinned: 'false',
    is_archived: 'false',
    position: 'a0',
    gallery_preview_url: null,
    deleted_at: null,
    hidden_links: '[]',
    created_at: '2026-01-01 00:00:00+00',
    updated_at: '2026-01-01 00:00:00+00',
  };
  const messages = [
    ...ids.map((id) => ({
      key: `"${id}"`,
      value: { id, ...row },
      headers: { operation, txids },
    })),
    { headers: { control: 'up-to-date' } },
  ];
  return new Response(JSON.stringify(messages), {
    headers: {
      'content-type': 'application/json',
      'electric-handle': 'log',
      'electric-offset': offset,
      // Electric's client takes one it has seen, also on an earlier page, for a cached answer.
      'electric-cursor': String(cursor++),
      'electric-up-to-date': '',
      'electric-schema': JSON.stringify({
        content: { type: 'jsonb' },
        hidden_links: { type: 'jsonb' },
        is_pinned: { type: 'bool' },
        is_archived: { type: 'bool' },
        created_at: { type: 'timestamptz' },
        updated_at: { type: 'timestamptz' },
      }),
    },
  });
}

/** What these transactions left of the note reaches the page. */
async function stream(offset: string, text: string, ...txids: number[]) {
  await vi.waitFor(() => expect(ask).not.toBeNull());
  const respond = ask;
  ask = null;
  respond?.(answer(offset, 'update', text, txids));
  await vi.waitFor(() => expect(streamed()).toBe(text));
}

let directory: string;
/** The test's own connection, and one for each page. */
let database: DatabaseSync;
const connections: DatabaseSync[] = [];
function connect() {
  const connection = new DatabaseSync(join(directory, 'device.sqlite'));
  connections.push(connection);
  return connection;
}
/** How far along the log the rows are that the next page starts with. */
function savedOffset() {
  const saved = database
    .prepare(`SELECT value FROM collection_metadata WHERE key = 'electric:resume'`)
    .all()
    .map(({ value }) => z.looseObject({ offset: z.string() }).parse(JSON.parse(String(value))));
  return saved[0]?.offset;
}

/** Another tab saves more of the log. This page saves nothing while a change to the notes waits. */
const saveElsewhere = (offset: string) =>
  database
    .prepare(
      `UPDATE collection_metadata SET value = json_set(value, '$.offset', ?)
       WHERE key = 'electric:resume'`,
    )
    .run(offset);

let lib: typeof import('./collections');

/** Opens the app, as a page that loads does. */
async function load() {
  vi.resetModules();
  mocks.close();
  ask = null;
  lib = await import('./collections');
  lib.notesCollection.subscribeChanges(() => {});
  await lib.notesCollection.stateWhenReady();
  await vi.waitFor(() => expect(savedOffset()).toBeDefined());
}

const textOf = (note: unknown) =>
  z.object({ content: z.tuple([z.object({ content: z.string() })]) }).parse(note).content[0]
    .content;
const text = () => textOf(lib.notesCollection.get(NOTE));
/** The note as it has streamed, also while that waits to be shown. */
const streamed = () => {
  const { syncedData, pendingSyncedTransactions } = lib.notesCollection._state;
  const waiting = pendingSyncedTransactions.flatMap(({ operations }) =>
    operations.flatMap((each) => ('value' in each ? [each.value] : [])),
  );
  return textOf(waiting.at(-1) ?? syncedData.get(NOTE));
};
const edit = (to: string) =>
  lib.write(() =>
    lib.notesCollection.update(NOTE, (draft) => {
      Object.assign(draft, { content: paragraph(to) });
    }),
  );
const store = async () => (await import('./localStore')).createOutboxStorage(USER);
const queued = async () => {
  const outbox = await store();
  const keys = (await outbox.keys()).filter((key) => key.startsWith('tx:'));
  return Promise.all(keys.map(async (key) => ({ key, value: (await outbox.get(key)) ?? '' })));
};
const sentSchema = z.object({
  sent: z.array(z.object({ txid: z.number(), sentAt: z.unknown() })),
});
/** What the device keeps as taken. */
const kept = async () =>
  ((await (await store()).taken?.all()) ?? []).map(
    ({ value }) => sentSchema.parse(JSON.parse(value)).sent,
  );
const tries = () => mocks.updateNote.mock.calls.length;
const lose = () => Promise.reject(new TypeError('Failed to fetch'));
/** The app hears of its connection again, and does not wait for its next try. */
const retry = () => window.dispatchEvent(new Event('online'));
const isSent = () => vi.waitFor(async () => expect(await queued()).toEqual([]));
/** The first try of the only queued write has failed, and the outbox knows. */
const isLost = () =>
  vi.waitFor(async () => {
    const [write, ...others] = await queued();
    expect(others).toEqual([]);
    expect(write?.value).toContain('"retryCount":1');
  });

/** One edit whose first try is lost, and that waits for the next. */
async function loseEdit() {
  mocks.updateNote.mockImplementationOnce(lose);
  edit('mine').isPersisted.promise.catch(() => {});
  await isLost();
}
/** From here on the server says that it has the change. */
const hasIt = (more: object = { appliedTxid: 7 }) =>
  mocks.updateNote.mockResolvedValue({ txid: null, ...more });

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  directory = mkdtempSync(join(tmpdir(), 'catch-lost-'));
  database = connect();
  mocks.open.mockImplementation(async () => {
    const connection = connect();
    return {
      execute: async (statement: string, params: readonly unknown[] = []) => {
        try {
          return connection.prepare(statement).all(...(params as SQLInputValue[]));
        } catch (error) {
          // Node's own errors are not the page's `Error`, which the package looks for.
          throw new Error(String(error));
        }
      },
    };
  });
  // No other tab is open. Saves still take turns.
  const turns = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: unknown, callback?: (lock: object) => unknown) => {
        const run = () => ((callback ?? options) as (lock: object) => unknown)({});
        if (name.startsWith('catch-outbox-')) return Promise.resolve(run());
        const turn = (turns.get(name) ?? Promise.resolve()).then(run, run);
        turns.set(name, turn);
        return turn;
      },
    },
  });
  mocks.updateNote.mockReset();
  await load();
});
afterEach(() => {
  mocks.close();
  for (const connection of connections.splice(0)) connection.close();
  rmSync(directory, { recursive: true, force: true });
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
});

it('is kept and shown until its own transaction streams', async () => {
  await loseEdit();
  hasIt();
  retry();
  await isSent();
  expect(text()).toBe('mine');
  expect(await kept()).toEqual([[{ txid: 7, sentAt: at('10_0') }]]);

  await stream('12_0', 'theirs, before', 6);
  expect(text()).toBe('mine');
  await stream('13_0', 'mine', 7);
  await vi.waitFor(async () => expect(await kept()).toEqual([]));
  await stream('14_0', 'theirs, after', 8);
  expect(text()).toBe('theirs, after');
});

it('does not come back over newer text that streamed before the next try', async () => {
  await loseEdit();
  await stream('12_0', 'mine', 7);
  await stream('13_0', 'theirs', 8);
  hasIt();
  retry();
  await isSent();
  await vi.waitFor(() => expect(text()).toBe('theirs'));
  await vi.waitFor(async () => expect(await kept()).toEqual([]));
  expect(text()).toBe('theirs');
});

it('leaves it to the rows of a page that starts further along, which may have it', async () => {
  await loseEdit();
  saveElsewhere('15_0');
  hasIt();
  await load();
  await isSent();
  await vi.waitFor(async () => expect(await kept()).toEqual([]));
  expect(text()).toBe('old');
});

it.each([
  ['after the first try failed', lose, isLost],
  // The page never hears how it went, so nothing of it is stored after.
  [
    'during the first try',
    () => new Promise(() => {}),
    () => vi.waitFor(() => expect(tries()).toBe(1)),
  ],
])('is kept by the next page when the app closes %s', async (_, first, until) => {
  mocks.updateNote.mockImplementationOnce(first);
  edit('mine').isPersisted.promise.catch(() => {});
  await until();
  hasIt();
  await load();
  await isSent();
  expect(text()).toBe('mine');
  expect(await kept()).toEqual([[{ txid: 7, sentAt: at('10_0') }]]);
});

it('counts from its own first try when it waited for an edit before it', async () => {
  mocks.updateNote.mockResolvedValueOnce({ txid: 5 }).mockImplementationOnce(lose);
  edit('mine').isPersisted.promise.catch(() => {});
  await vi.waitFor(() => expect(tries()).toBe(1));
  edit('mine, more').isPersisted.promise.catch(() => {});
  await stream('12_0', 'mine', 5);
  await isLost();
  // The next page starts with the first edit, which the second is newer than.
  saveElsewhere('12_0');
  hasIt();
  await load();
  await isSent();
  expect(text()).toBe('mine, more');
  await vi.waitFor(async () => expect(await kept()).toEqual([[{ txid: 7, sentAt: at('12_0') }]]));
});

it('keeps every part of a write that one transaction changed again since', async () => {
  const applied = { txid: null, appliedTxid: 7 };
  mocks.updateNote.mockResolvedValueOnce(applied).mockImplementationOnce(lose);
  const write = lib.write(() => {
    for (const id of [NOTE, ...OTHERS])
      lib.notesCollection.update(id, (draft) => {
        Object.assign(draft, { content: paragraph('mine') });
      });
  });
  write.isPersisted.promise.catch(() => {});
  await vi.waitFor(async () => expect(await kept()).toHaveLength(1));
  await isLost();
  mocks.updateNote.mockResolvedValueOnce(applied).mockImplementation(lose);
  retry();
  await vi.waitFor(() => expect(tries()).toBe(4));
  await vi.waitFor(async () => expect(await kept()).toHaveLength(2));
  await load();
  for (const id of [NOTE, ...OTHERS]) expect(textOf(lib.notesCollection.get(id))).toBe('mine');
});

it.each([
  ['an older server that does not name its transaction', {}],
  ['a transaction that is no number', { appliedTxid: '7' }],
])('is left to the rows after an answer of %s', async (_, more) => {
  await loseEdit();
  hasIt(more);
  retry();
  await isSent();
  expect(await kept()).toEqual([]);
  await vi.waitFor(() => expect(text()).toBe('old'));
});

it('is sent by a newer app as an older one queued it, and left to the rows', async () => {
  await loseEdit();
  const [write] = await queued();
  if (!write) throw new Error('Nothing is queued');
  const stored = JSON.parse(write.value);
  delete stored.metadata.places;
  await (await store()).set(write.key, JSON.stringify(stored));
  hasIt();
  await load();
  await isSent();
  // The same operation, so that the server knows it again.
  const [first, second] = mocks.updateNote.mock.calls;
  expect(second?.slice(0, 2)).toEqual(first?.slice(0, 2));
  await vi.waitFor(async () => expect(await kept()).toEqual([]));
  expect(text()).toBe('old');
});

it('is queued so that an older app sends it as the same operation', async () => {
  await loseEdit();
  const [write] = await queued();
  const { metadata, idempotencyKey } = z
    .object({ metadata: z.unknown(), idempotencyKey: z.string() })
    .parse(JSON.parse(write?.value ?? ''));
  // As v0.8.8 reads it, in `send`.
  const read = z
    .object({
      originId: z.string(),
      contentKeys: z.record(z.string(), z.string()).optional(),
      readingKeys: z.record(z.string(), z.string()).optional(),
    })
    .parse(metadata);
  expect(mocks.updateNote.mock.calls[0]?.[1]).toMatchObject({
    history: { operationId: idempotencyKey, originId: read.originId },
  });
  // Only places in a log are new in it.
  expect(metadata).toEqual({ ...read, places: { notes: at('10_0') } });
});
