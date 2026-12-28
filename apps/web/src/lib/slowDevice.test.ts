import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { API_PROTOCOL_VERSION } from '@catch/shared';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// How the app opens on a device whose database is slow (ADR 0007). The app's own start, its database
// and its outbox are real. Only the time each statement takes is made up, and passes by itself.

const USER = 'user-1';
const NOTE = '0199a0a0-0000-7000-8000-00000000000a';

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
    const { pathname, searchParams } = new URL(String(input));
    if (!online) throw new TypeError('Failed to fetch');
    const isWhole = searchParams.get('offset') === '-1';
    if (isWhole) downloads++;
    if (isWhole) return answer(pathname, serverHasEdit ? '20_0' : '10_0', 'insert');
    // The edit streams once, to a page that has the rows from before it.
    if (serverHasEdit && pathname.endsWith('/notes') && searchParams.get('offset') === '10_0')
      return answer(pathname, '20_0', 'update');
    return new Promise<Response>(() => {});
  },
}));

/** Whether the server can be reached, and whether it has the edit that the device sent. */
let online: boolean;
let serverHasEdit: boolean;
/** How many collections were read from the server from their start. */
let downloads: number;
let cursor = 1;

const paragraph = (text: string) => [{ type: 'paragraph', content: text }];

function answer(pathname: string, offset: string, operation: string) {
  const note = {
    content: JSON.stringify(paragraph(serverHasEdit ? 'mine' : 'old')),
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
  // The other collections' rows are only counted.
  const keys = { id: NOTE, user_id: USER, note_id: NOTE, url: 'https://example.com/' };
  const messages = [
    {
      key: `"${NOTE}"`,
      value: { ...keys, ...(pathname.endsWith('/notes') && note) },
      headers: { operation, txids: [serverHasEdit ? 7 : 1] },
    },
    { headers: { control: 'up-to-date' } },
  ];
  return new Response(JSON.stringify(messages), {
    headers: {
      'content-type': 'application/json',
      'electric-handle': 'log',
      'electric-offset': offset,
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

let database: DatabaseSync;
/** How long the database takes for its nth statement since the page began. */
let takes: (nth: number) => number;
let statements: number;
let lib: typeof import('./collections');

/** The collections a page reads, most of them only once it has opened. */
const COLLECTIONS = [
  'noteHistoryCollection',
  'notesCollection',
  'boardColumnsCollection',
  'linkPreviewsCollection',
  'attachmentsCollection',
  'tagsCollection',
  'noteTagsCollection',
  'remindersCollection',
  'noteSharesCollection',
  'sharedNotesCollection',
  'vaultCollection',
  'vaultNotesCollection',
] as const;

const textOf = (note: unknown) =>
  z.object({ content: z.tuple([z.object({ content: z.string() })]) }).parse(note).content[0]
    .content;
const text = () => {
  const note = lib.notesCollection.get(NOTE);
  return note && textOf(note);
};
const edit = (to: string) =>
  lib.write(() =>
    lib.notesCollection.update(NOTE, (draft) => {
      Object.assign(draft, { content: paragraph(to) });
    }),
  );
const taken = async () =>
  (await (await import('./localStore')).createOutboxStorage(USER).taken?.all())?.length;

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', async (input: string) => {
    if (!online) throw new TypeError('Failed to fetch');
    // A page asks for a table by itself only once the device's database is silent.
    if (input.includes('/api/shapes/'))
      return new Response('[]', { headers: { 'electric-handle': '1' } });
    return Response.json({ min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION });
  });
  database = new DatabaseSync(':memory:');
  let line: Promise<unknown> = Promise.resolve();
  takes = () => 0;
  mocks.open.mockImplementation(async () => {
    statements = 0;
    return {
      // One at a time, as the worker and Android's plugin do.
      execute: (statement: string, params: readonly unknown[] = []) => {
        const turn = line.then(async () => {
          const ms = takes(statements++);
          if (ms === Number.POSITIVE_INFINITY) await new Promise(() => {});
          if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
          try {
            return database.prepare(statement).all(...(params as SQLInputValue[]));
          } catch (error) {
            // Node's own errors are not the page's `Error`, which the package looks for.
            throw new Error(String(error));
          }
        });
        line = turn.catch(() => {});
        return turn;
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
        if (!name.endsWith(':save')) return Promise.resolve(run());
        // The browser takes a moment to grant one.
        const granted = async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return run();
        };
        const turn = (turns.get(name) ?? Promise.resolve()).then(granted, granted);
        turns.set(name, turn);
        return turn;
      },
    },
  });
  mocks.updateNote.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  // A visit whose rows are saved.
  online = true;
  serverHasEdit = false;
  await load();
  for (const name of COLLECTIONS) lib[name].subscribeChanges(() => {});
  await vi.waitFor(() =>
    expect(
      database
        .prepare(`SELECT count(*) AS n FROM collection_metadata WHERE key = 'electric:resume'`)
        .get()?.n,
    ).toBe(COLLECTIONS.length),
  );
});
afterEach(() => {
  vi.useRealTimers();
  mocks.close();
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function load() {
  vi.resetModules();
  mocks.close();
  lib = await import('./collections');
}

/** The server takes an edit, and the page closes before that streams back. */
async function leaveTaken() {
  mocks.updateNote.mockResolvedValueOnce({ txid: 7 });
  void edit('mine');
  await vi.waitFor(async () => expect(await taken()).toBe(1));
  serverHasEdit = true;
}

type Times = {
  /** When the page opens, its notes have rows, and the last collection has, or -1. */
  opens: number;
  notes: number;
  last: number;
  /** Every text of the note that the open page showed. */
  texts: (string | undefined)[];
};

/** Opens the app on a database that is slow from now on, and says when what came, in ms. */
async function openSlowly(slow: typeof takes, until: number, step = 100): Promise<Times> {
  takes = slow;
  downloads = 0;
  let isOpen = false;
  // Loading the app's code takes time of its own, which does not count.
  const real = mocks.open.getMockImplementation();
  let started = () => {};
  const start = new Promise<void>((resolve) => {
    started = resolve;
  });
  mocks.open.mockImplementationOnce(async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    started();
    return real?.();
  });
  const loading = load().then(() => {
    isOpen = true;
    for (const name of COLLECTIONS) lib[name].subscribeChanges(() => {});
  });
  await start;
  const times: Times = { opens: -1, notes: -1, last: -1, texts: [] };
  const shown = new Set<string>();
  const from = performance.now();
  for (let now = 0; now < until; now = performance.now() - from) {
    if (isOpen) {
      if (times.opens < 0) times.opens = now;
      if (times.notes < 0 && lib.notesCollection.size) times.notes = now;
      if (times.last < 0 && COLLECTIONS.every((name) => lib[name].size)) times.last = now;
      const shows = text();
      if (shows) shown.add(shows);
    }
    await pass(step);
  }
  if (isOpen) await loading;
  return { ...times, texts: [...shown] };
}

async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  // IndexedDB has a clock of its own, and what waits for it may then wait for a task.
  for (let turn = 0; turn < 10; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1);
  }
}

/** What of the note the server gets from the next edit, once it is back. */
async function editAndSend() {
  edit(`${text()} and more`).isPersisted.promise.catch(() => {});
  await pass(100);
  online = true;
  takes = () => 0;
  mocks.updateNote.mockReset();
  mocks.updateNote.mockResolvedValue({ txid: 9 });
  window.dispatchEvent(new Event('online'));
  for (let turn = 0; turn < 100 && !mocks.updateNote.mock.calls.length; turn++) await pass(100);
  return mocks.updateNote.mock.calls.map(([, body]) => textOf(body));
}

const SLOW = 200;
/** Answers nothing from its nth statement on. */
const silentFrom = (first: number) => (nth: number) => (nth < first ? 1 : Number.POSITIVE_INFINITY);

it('opens offline with an edit the server has, which the next one builds on', async () => {
  await leaveTaken();
  online = false;
  const { opens, notes, texts } = await openSlowly(() => SLOW, 60_000);
  expect(texts).toEqual(['mine']);
  expect(notes).toBe(opens);
  // Nobody sees anything until then. Each statement counts, so a new one has to be worth it.
  expect(opens / SLOW).toBeLessThanOrEqual(35);
  expect(await editAndSend()).toEqual(['mine and more']);
});

it.each([
  ['with an edit that has not streamed back', true],
  ['with nothing left over', false],
])('takes the rows from a slow device and not from the server, %s', async (_, left) => {
  if (left) await leaveTaken();
  const { notes, last, texts } = await openSlowly(() => SLOW, 60_000);
  // Before the other collections, a dozen in all.
  expect(notes / SLOW).toBeLessThanOrEqual(35);
  expect(last).toBeGreaterThan(10_000);
  expect(downloads).toBe(0);
  expect(texts).toEqual([left ? 'mine' : 'old']);
});

it('sets the tables up once, however many collections start together', async () => {
  const statements: string[] = [];
  const { prepare } = database;
  database.prepare = (statement: string) => {
    statements.push(statement);
    return prepare.call(database, statement);
  };
  await openSlowly(() => 1, 1000, 10);
  // One for each schema version in use, which have an adapter each.
  expect(statements.filter((each) => each.includes('EXISTS leader_term'))).toHaveLength(3);
});

it('shows an edit the server has once a sign-out in another tab is cut short, without the outbox', async () => {
  await leaveTaken();
  online = false;
  const { request } = navigator.locks as unknown as {
    request: (name: string, options: object, run?: (lock: object | null) => unknown) => unknown;
  };
  Object.assign(navigator.locks, {
    // Another tab has the outbox, and one is signing the account out.
    request: (name: string, options: { ifAvailable?: boolean }, run?: (lock: null) => unknown) => {
      if (!name.startsWith('catch-outbox-')) return request(name, options, run as () => unknown);
      return options.ifAvailable ? Promise.resolve(run?.(null)) : new Promise(() => {});
    },
    query: async () => ({ held: [{ name: `catch-signing-out:${USER}`, mode: 'shared' }] }),
  });
  localStorage.setItem(`removed:${USER}`, 'true');
  try {
    await load();
    lib.notesCollection.subscribeChanges(() => {});
    await vi.waitFor(() => expect(text()).toBe('old'));
  } finally {
    localStorage.removeItem(`removed:${USER}`);
  }
  window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
  await vi.waitFor(() => expect(text()).toBe('mine'));
});

describe('a database that stops answering', () => {
  it.each([
    ['at once', 0],
    ['halfway', 15],
  ])('%s does not keep the page closed, and online the server gives the rows', async (_, first) => {
    await leaveTaken();
    const { opens, texts } = await openSlowly(silentFrom(first), 30_000);
    expect(opens).toBeGreaterThanOrEqual(10_000);
    expect(opens).toBeLessThan(12_000);
    expect(texts).toEqual(['mine']);
  });

  it.each([
    ['at once', 0],
    ['halfway', 15],
    // It has given the rows by then, and not said how old they are.
    ['just after the rows', 29],
  ])('%s does not keep the page closed offline either, nor shows old text', async (_, first) => {
    await leaveTaken();
    online = false;
    const { opens, texts } = await openSlowly(silentFrom(first), 30_000);
    expect(opens).toBeGreaterThanOrEqual(10_000);
    expect(opens).toBeLessThan(12_000);
    expect(texts).toEqual([]);
  });

  it.each([5, 28, 29])(
    'for a while, at statement %i, shows the edit as soon as it gives the rows',
    async (nth) => {
      await leaveTaken();
      online = false;
      const { opens, texts } = await openSlowly((each) => (each === nth ? 25_000 : 50), 60_000, 50);
      expect(opens).toBeLessThan(15_000);
      expect(texts).toEqual(['mine']);
    },
  );
});
