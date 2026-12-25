import { IDBFactory } from 'fake-indexeddb';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const USER = 'user-1';
const id = (last: string) => `0199a0a0-0000-7000-8000-00000000000${last}`;
const [PLAIN, OTHER, KEPT, RED] = [id('a'), id('b'), id('c'), id('d')] as const;
const [FIRST, SECOND] = [id('e'), id('f')] as const;
const [WORK, IDEAS] = [id('1'), id('2')] as const;

/** The changes sent to the server, in order. */
const sent = vi.hoisted(() => [] as [path: string, body: object][]);
/** What the server names its transactions, and none while it is null. */
const server = vi.hoisted(() => ({ txid: null as number | null }));

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `removed:${userId}`,
}));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
}));
vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  const take = (path: string) => async (key: string, body: object) => {
    const { history: _, ...change } = body as { history?: unknown };
    sent.push([`${path}/${key}`, change]);
    return { txid: server.txid === null ? null : server.txid++ };
  };
  const api = { ...module.api, updateNote: take('notes'), updateNoteTags: take('note-tags') };
  return { ...module, api };
});
vi.mock('./shapeFetch', () => ({
  // Every shape is there, and brings nothing more until a test streams it.
  shapeFetch: async (input: string | URL) => {
    const url = new URL(String(input));
    const shape = url.pathname.split('/').at(-1) ?? '';
    if (url.searchParams.get('offset') !== '-1')
      return new Promise<Response>((resolve) => asking.set(shape, resolve));
    return answer(1, 'insert', rows[shape] ?? []);
  },
}));

/** The requests for more of a shape that wait. */
const asking = new Map<string, (response: Response) => void>();

function answer(offset: number, operation: string, values: { id: string }[], txid = 1) {
  const messages = values.map((value) => ({
    key: `"${value.id}"`,
    value,
    headers: { operation, txids: [txid] },
  }));
  return new Response(JSON.stringify([...messages, { headers: { control: 'up-to-date' } }]), {
    headers: {
      'content-type': 'application/json',
      'electric-handle': 'log',
      'electric-offset': `${offset}_0`,
      'electric-cursor': String(offset),
      'electric-up-to-date': '',
      'electric-schema': JSON.stringify({
        secondary_tag_ids: { type: 'jsonb' },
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

/** What a transaction changed in a shape reaches this device. */
async function stream(
  shape: string,
  txid: number,
  value: { id: string; [column: string]: unknown },
) {
  await vi.waitFor(() => expect(asking.has(shape)).toBe(true));
  const respond = asking.get(shape);
  asking.delete(shape);
  respond?.(answer(txid, 'update', [value], txid));
}

const note = (noteId: string, color: string) => ({
  id: noteId,
  user_id: USER,
  content: '[]',
  color,
  status: null,
  is_pinned: 'false',
  is_archived: 'false',
  position: 'a0',
  gallery_preview_url: null,
  deleted_at: null,
  hidden_links: '[]',
  created_at: '2026-01-01 00:00:00+00',
  updated_at: '2026-01-01 00:00:00+00',
});
const tags = (noteId: string, primary: string | null) => ({
  id: noteId,
  user_id: USER,
  primary_tag_id: primary,
  secondary_tag_ids: JSON.stringify([IDEAS]),
});
/** The device's rows. Each test has notes of its own. */
const rows: Record<string, { id: string }[]> = {
  notes: [
    note(PLAIN, 'default'),
    note(OTHER, 'default'),
    note(KEPT, 'default'),
    note(RED, 'red'),
    note(FIRST, 'default'),
    note(SECOND, 'default'),
  ],
  'note-tags': [
    tags(PLAIN, WORK),
    tags(OTHER, WORK),
    tags(KEPT, WORK),
    tags(RED, null),
    tags(FIRST, WORK),
    tags(SECOND, WORK),
  ],
  tags: [WORK, IDEAS].map((tagId) => ({ id: tagId, user_id: USER, name: tagId })),
};

async function load() {
  vi.stubGlobal('indexedDB', new IDBFactory());
  // No other tab keeps the outbox.
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: unknown, run: (lock: object) => unknown) => run({}),
    },
  });
  const collections = await import('./collections');
  const { notesCollection, noteTagsCollection, tagsCollection } = collections;
  for (const collection of [notesCollection, noteTagsCollection, tagsCollection]) {
    collection.subscribeChanges(() => {});
    await collection.stateWhenReady();
  }
  return { ...collections, ...(await import('./tags')), ...(await import('./notes')) };
}
let lib: Awaited<ReturnType<typeof load>>;

beforeAll(async () => {
  lib = await load();
});
beforeEach(() => {
  sent.length = 0;
  server.txid = null;
});
const mainTag = (noteId: string) => lib.noteTagsCollection.get(noteId)?.primaryTagId;

it('leaves taking the main tag off to the request that sets a plain color', async () => {
  expect(mainTag(PLAIN)).toBe(WORK);
  const transaction = lib.setNoteColor(PLAIN, 'red');
  expect(mainTag(PLAIN)).toBeNull();
  await transaction.isPersisted.promise;
  expect(sent).toEqual([[`notes/${PLAIN}`, { color: 'red' }]]);
});

it('does so for each of several notes', async () => {
  await lib.setNotesColor([PLAIN, OTHER], 'green').isPersisted.promise;
  expect(sent).toEqual([
    [`notes/${PLAIN}`, { color: 'green' }],
    [`notes/${OTHER}`, { color: 'green' }],
  ]);
});

it('keeps it off every one of several notes until each has streamed', async () => {
  server.txid = 100;
  const transaction = lib.setNotesColor([FIRST, SECOND], 'red');
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  await stream('notes', 100, { id: FIRST, color: 'red' });
  await stream('notes', 101, { id: SECOND, color: 'red' });
  await transaction.isPersisted.promise;
  await stream('note-tags', 100, { id: FIRST, primary_tag_id: null });
  await vi.waitFor(() =>
    expect(lib.noteTagsCollection._state.syncedData.get(FIRST)?.primaryTagId).toBeNull(),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([mainTag(FIRST), mainTag(SECOND)]).toEqual([null, null]);
  // Once they have, what the server has shows.
  await stream('note-tags', 101, { id: SECOND, primary_tag_id: IDEAS });
  await vi.waitFor(() => expect(mainTag(SECOND)).toBe(IDEAS));
});

it('takes it off itself where the color stays, as “No color” does', async () => {
  await lib.setNoteColor(KEPT, 'default').isPersisted.promise;
  expect(sent).toEqual([[`note-tags/${KEPT}`, { primaryTagId: null }]]);
});

it('takes it off itself for a note other than the one that gets a color', async () => {
  const transaction = lib.write(() => {
    lib.notesCollection.update(PLAIN, (draft) => {
      draft.color = 'yellow';
    });
    lib.assignPrimaryTag(KEPT, null);
  });
  await transaction.isPersisted.promise;
  expect(sent).toEqual([
    [`notes/${PLAIN}`, { color: 'yellow' }],
    [`note-tags/${KEPT}`, { primaryTagId: null }],
  ]);
});

it('takes it off itself beside new content, which the server may turn down with the color', async () => {
  const content = [{ type: 'paragraph', content: 'New' }];
  const transaction = lib.write(() => {
    lib.notesCollection.update(KEPT, (draft) => {
      Object.assign(draft, { color: 'red', content });
    });
    lib.assignPrimaryTag(KEPT, null);
  });
  await transaction.isPersisted.promise;
  expect(sent.map(([path]) => path)).toEqual([`notes/${KEPT}`, `note-tags/${KEPT}`]);
});

it('always sends a new main tag, after the color it resets', async () => {
  await lib.setPrimaryTag(RED, WORK).isPersisted.promise;
  expect(sent).toEqual([
    [`notes/${RED}`, { color: 'default' }],
    [`note-tags/${RED}`, { primaryTagId: WORK }],
  ]);
});
