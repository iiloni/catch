import {
  API_PROTOCOL_VERSION,
  type Attachment,
  type Note,
  type NoteTags,
  type Reminder,
  type Tag,
} from '@catch/shared';
import type { PendingMutation } from '@tanstack/react-db';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeWrite } from './blockedWrites';

const USER = 'user-1';
const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  /** Ends the page that is open: one that closed sends nothing more. */
  close: () => {},
  /** Every request, by the name of the API's function. */
  request: vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>(),
  forget: vi.fn(async (_id: string) => {}),
  /** Who is signed in. */
  user: 'user-1',
  /** The device's database, by default none. */
  database: null as object | null,
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: mocks.user }),
  resolveSignedInUser: async () => ({ id: mocks.user, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `removed:${userId}`,
}));
vi.mock('./shapeFetch', () => ({ shapeFetch: () => new Promise<Response>(() => {}) }));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => mocks.database,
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
vi.mock('./attachmentFiles', async (original) => ({
  ...(await original<typeof import('./attachmentFiles')>()),
  getAttachmentBlob: async () => new Blob(['four']),
  storeAttachmentBlob: async () => {},
  markAttachmentUploaded: async () => {},
  forgetAttachmentBlob: mocks.forget,
}));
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

let collections: typeof import('./collections');
let status: typeof import('./syncStatus');
let discardBlocked: typeof import('./discardBlocked').discardBlocked;
let isLeader = true;
/** What is answered when the device asks whether the server is there. */
const isThere = async () =>
  new Response(JSON.stringify({ min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION }));
const check = vi.fn<() => Promise<Response>>();

/** Opens the app, as a page that loads does. */
async function load() {
  vi.resetModules();
  mocks.close();
  // Before anything is blocked: if this loaded later, the outbox could try again first.
  ({ discardBlocked } = await import('./discardBlocked'));
  collections = await import('./collections');
  status = await import('./syncStatus');
}

beforeEach(async () => {
  isLeader = true;
  check.mockReset().mockImplementation(isThere);
  vi.stubGlobal('fetch', () => check());
  vi.stubGlobal('indexedDB', new IDBFactory());
  // Each page has the outbox at once: those before it are gone as far as the lock is concerned.
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (
        name: string,
        options: { ifAvailable?: boolean },
        run: (lock: object | null) => unknown,
      ) => {
        if (isLeader || !name.startsWith('catch-outbox-')) return Promise.resolve(run({}));
        return options.ifAvailable ? Promise.resolve(run(null)) : new Promise(() => {});
      },
      query: async () => ({ held: [] }),
    },
  });
  mocks.request.mockReset().mockResolvedValue({ txid: null });
  mocks.toast.mockReset();
  mocks.forget.mockClear();
  mocks.database = null;
  mocks.user = USER;
  await load();
});
afterEach(() => vi.unstubAllGlobals());

/** An answer to a write: a refusal of Catch's server, or of something in front of it. */
async function answer(code: number, { refused }: { refused: boolean }) {
  const { ApiError } = await import('./api');
  return new ApiError(code, '{"error":"Refused"}', refused);
}

const uuid = (last: string) => `019bd4c0-0000-7000-8000-${last.padStart(12, '0')}`;
const [first, second, third, fourth] = ['1', '2', '3', '4'].map(uuid) as [
  string,
  string,
  string,
  string,
];
const text = (value: string) => [
  { id: 'a', type: 'paragraph', props: {}, content: [{ type: 'text', text: value, styles: {} }] },
];
const note = (id: string, value = 'Milk'): Note => ({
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
const tag = (id: string, name: string, parentId: string | null = null): Tag => ({
  id,
  userId: USER,
  name,
  parentId,
  icon: null,
  color: null,
});
const file = (id: string, noteId: string, sourceId: string | null = null): Attachment => ({
  id,
  noteId,
  userId: USER,
  name: 'receipt.pdf',
  mimeType: 'application/pdf',
  size: 4,
  kind: 'file',
  status: 'pending',
  sourceId,
  createdAt: new Date('2026-12-01T08:00:00.000Z'),
  deletedAt: null,
});

const reminder = (noteId: string): Reminder => ({
  noteId,
  userId: USER,
  kind: 'time',
  startsAt: '2027-01-01T08:00',
  timeZone: 'UTC',
  floating: false,
  recurrence: null,
  snoozedUntil: null,
  nextAt: '2027-01-01T08:00',
  firedAt: null,
});

/** Puts a row in a collection as if the server had it. */
const sync = (collection: object, row: { id: string }) => {
  const { _state } = collection as {
    _state: { syncedData: Map<string, object>; recomputeOptimisticState(all: boolean): void };
  };
  _state.syncedData.set(row.id, row);
  _state.recomputeOptimisticState(true);
};

function write(mutate: () => void) {
  const transaction = collections.write(mutate);
  transaction.isPersisted.promise.catch(() => {});
  return transaction;
}
const createTag = (id: string, name: string) =>
  write(() => collections.tagsCollection.insert(tag(id, name)));
const names = () => [...collections.tagsCollection.values()].map(({ name }) => name).sort();
const sent = () => mocks.request.mock.calls.map(([name]) => name);
const blocked = () => status.getSyncStatus().blocked;
const stored = async () => (await import('./localStore')).createOutboxStorage(USER).keys();
/** The queued writes that the device has as discarded. */
async function marked() {
  const outbox = (await import('./localStore')).createOutboxStorage(USER);
  const values = await Promise.all((await outbox.keys()).map((key) => outbox.get(key)));
  return values.flatMap((value) => {
    const { id, metadata } = JSON.parse(value ?? '{}');
    return metadata?.discarded ? [id] : [];
  });
}
const isBlocked = () => vi.waitFor(() => expect(blocked()).not.toBeNull());
const isDone = () =>
  vi.waitFor(async () => {
    expect(status.getSyncStatus().pending).toBe(0);
    expect(await stored()).toEqual([]);
  });
const retry = () => window.dispatchEvent(new Event('online'));
const discard = () => discardBlocked(blocked()?.id ?? '');

/** Has something in front of the server refuse these requests, and the server take the others. */
async function block(...requests: string[]) {
  const refusal = await answer(403, { refused: false });
  mocks.request.mockImplementation(async (name) => {
    if (requests.includes(name)) throw refusal;
    return { txid: null };
  });
}

describe('a change that something in front of the server refuses', () => {
  it.each([400, 403, 404, 413, 422])('is kept, and sent before the next (%i)', async (code) => {
    mocks.request.mockRejectedValue(await answer(code, { refused: false }));
    createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await vi.waitFor(() => expect(blocked()?.label).toBe('Tag “Kitchen”'));
    expect(await stored()).toHaveLength(2);

    await load();
    expect(names()).toEqual(['Garden', 'Kitchen']);
    await vi.waitFor(() => expect(blocked()?.label).toBe('Tag “Kitchen”'));
    for (const [, body] of mocks.request.mock.calls) expect(body).toMatchObject({ id: first });
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    retry();
    await isDone();
    expect(mocks.request.mock.calls.map(([, body]) => (body as Tag).id)).toEqual([first, second]);
    expect(status.getSyncStatus()).toMatchObject({ blocked: null, offline: false });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each([{ status: 'ok' }, null, []])(
    'is kept when that says it went well, in words of its own (%j)',
    async (foreign) => {
      mocks.request.mockResolvedValueOnce(foreign);
      createTag(first, 'Kitchen');
      await isBlocked();
      expect(await stored()).toHaveLength(1);
      retry();
      await isDone();
      expect(sent()).toEqual(['createTag', 'createTag']);
    },
  );

  it('is kept when a page comes back in place of the answer', async () => {
    // What the API makes of a sign-in page that a gateway gives with a 200.
    mocks.request.mockRejectedValueOnce(new SyntaxError('Unexpected token <'));
    createTag(first, 'Kitchen');
    await isBlocked();
    expect(status.getSyncStatus().offline).toBe(false);
    retry();
    await isDone();
    expect(names()).toEqual([]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing answers', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a sign-in page answers', async () => new Response('<h1>Welcome to the hotel</h1>')],
    ['a sign-in page refuses', async () => new Response('<h1>Welcome</h1>', { status: 403 })],
    ['a proxy answers for it', async () => new Response('404 page not found', { status: 404 })],
  ])('is offline, and never blocked, while the server is not there (%s)', async (_, answers) => {
    check.mockImplementation(answers);
    const seen: unknown[] = [];
    status.subscribeToSyncStatus(() => seen.push(blocked()));
    mocks.request.mockRejectedValue(await answer(404, { refused: false }));
    createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await vi.waitFor(() => expect(status.getSyncStatus().offline).toBe(true));
    retry();
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    expect(seen.filter(Boolean)).toEqual([]);
    expect(await stored()).toHaveLength(2);
    expect(names()).toEqual(['Garden', 'Kitchen']);

    // The same refusal by a firewall, in front of a server that is there.
    check.mockImplementation(isThere);
    retry();
    await isBlocked();
    expect(blocked()?.label).toBe('Tag “Kitchen”');
    expect(status.getSyncStatus().offline).toBe(false);
    for (const [, body] of mocks.request.mock.calls) expect(body).toMatchObject({ id: first });
  });

  it('is asked about once for each try that was refused', async () => {
    mocks.request.mockRejectedValue(await answer(403, { refused: false }));
    createTag(first, 'Kitchen');
    await isBlocked();
    for (const tries of [2, 3]) {
      retry();
      await vi.waitFor(() => expect(sent()).toHaveLength(tries));
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(tries));
    }
    // The server's own refusal says that it is there.
    check.mockClear();
    mocks.request.mockReset().mockRejectedValueOnce(await answer(400, { refused: true }));
    retry();
    await isDone();
    expect(check).not.toHaveBeenCalled();
  });

  it('is still dropped when the server itself refuses it, which says why', async () => {
    mocks.request.mockRejectedValueOnce(await answer(413, { refused: true }));
    createTag(first, 'Kitchen');
    await isDone();
    expect(names()).toEqual([]);
    expect(blocked()).toBeNull();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'Refused',
    });
  });

  it('is offline rather than blocked once the connection is gone', async () => {
    mocks.request.mockRejectedValueOnce(await answer(403, { refused: false }));
    mocks.request.mockRejectedValue(new TypeError('Failed to fetch'));
    createTag(first, 'Kitchen');
    await isBlocked();
    retry();
    await vi.waitFor(() =>
      expect(status.getSyncStatus()).toMatchObject({ blocked: null, offline: true }),
    );
  });

  it('is undone, and says so, in a tab that cannot keep it', async () => {
    isLeader = false;
    await load();
    mocks.request.mockRejectedValue(await answer(403, { refused: false }));
    await expect(createTag(first, 'Kitchen').isPersisted.promise).rejects.toThrow();
    expect(names()).toEqual([]);
    expect(blocked()).toBeNull();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'Something between this device and your server refused it.',
    });
  });

  it('is not said to be refused in such a tab when the server is not there', async () => {
    isLeader = false;
    await load();
    check.mockImplementation(async () => new Response('<h1>Welcome</h1>'));
    mocks.request.mockRejectedValue(await answer(403, { refused: false }));
    await expect(createTag(first, 'Kitchen').isPersisted.promise).rejects.toThrow();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'Catch is open in another tab, and only that tab can save changes offline.',
    });
    expect(status.getSyncStatus().offline).toBe(true);
  });

  it('is kept if it is a version of a note, which only the server itself can turn down', async () => {
    const { storeHistoryRecord, getHistoryRecord } = await import('./historyStorage');
    const capture = {
      id: third,
      noteId: first,
      kind: 'note' as const,
      epoch: first,
      originId: second,
      capturedAt: new Date(),
      reason: 'edit' as const,
      representation: 'snapshot' as const,
      parentId: null,
      depth: 0,
      contentKey: 'a'.repeat(64),
      payloadKey: 'a'.repeat(64),
      readingKey: null,
      sourceKey: null,
      format: 1 as const,
      data: 'AAAA',
    };
    await storeHistoryRecord({
      id: third,
      noteId: first,
      epoch: first,
      capture,
      fallback: null,
      version: null,
      pending: true,
      rejected: false,
      cachedAt: 0,
    });
    mocks.request.mockRejectedValue(await answer(413, { refused: false }));
    write(() =>
      collections.noteHistoryCollection.insert({
        id: first,
        userId: USER,
        kind: 'note',
        epoch: first,
        contentToken: first,
        latestCaptureId: third,
        versionCount: 0,
        updatedAt: new Date(),
      }),
    );
    await vi.waitFor(() => expect(blocked()?.label).toBe('Earlier version of a note'));
    expect((await getHistoryRecord(third))?.rejected).toBe(false);
    await discard();
    await isDone();
    // Or it would be queued again as the app starts.
    expect((await getHistoryRecord(third))?.rejected).toBe(true);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});

describe('discarding a blocked change', () => {
  it.each(['waiting', 'being sent'])('sends the next (while it is %s)', async (when) => {
    const refusal = await answer(403, { refused: false });
    mocks.request.mockRejectedValue(refusal);
    createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await isBlocked();
    let refuse = () => {};
    if (when === 'being sent') {
      mocks.request.mockReturnValueOnce(
        new Promise((_, reject) => {
          refuse = () => reject(refusal);
        }),
      );
      const tries = sent().length;
      retry();
      await vi.waitFor(() => expect(sent()).toHaveLength(tries + 1));
    }
    mocks.request.mockClear().mockImplementation(async () => ({ txid: null }));
    const discarding = discard();
    refuse();
    await discarding;
    await isDone();
    expect(mocks.request.mock.calls).toEqual([
      ['createTag', expect.objectContaining({ id: second })],
    ]);
    expect(names()).not.toContain('Kitchen');
    expect(blocked()).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('sends the next also when the device cannot store that the try under way failed', async () => {
    const refusal = await answer(403, { refused: false });
    mocks.request.mockRejectedValue(refusal);
    createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await isBlocked();
    let refuse = () => {};
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    mocks.request.mockReturnValueOnce(
      new Promise((_, reject) => {
        refuse = () => reject(refusal);
      }),
    );
    retry();
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    const discarding = discard();
    await vi.waitFor(async () => expect(await marked()).toHaveLength(1));
    const { IDBObjectStore } = await import('fake-indexeddb');
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      full.mockRestore();
      throw new DOMException('Full', 'QuotaExceededError');
    });
    refuse();
    await discarding;
    await isDone();
    expect(mocks.request.mock.calls.slice(1)).toEqual([
      ['createTag', expect.objectContaining({ id: second })],
    ]);
    expect(names()).not.toContain('Kitchen');
  });

  it('does nothing once it got through', async () => {
    mocks.request.mockRejectedValueOnce(await answer(403, { refused: false }));
    const { id } = createTag(first, 'Kitchen');
    await isBlocked();
    retry();
    await isDone();
    await collections.discardBlockedWrite(id);
    expect(sent()).toEqual(['createTag', 'createTag']);
  });

  /** A new note that is blocked, with what a user does to it and to others after. */
  async function changeNewNote() {
    const { notesCollection, noteTagsCollection, remindersCollection, attachmentsCollection } =
      collections;
    sync(notesCollection, note(second, 'Eggs'));
    await block('createNote');
    write(() => notesCollection.insert(note(first)));
    write(() =>
      notesCollection.update(first, (draft) => {
        draft.isPinned = true;
      }),
    );
    // One change to both.
    write(() =>
      notesCollection.update([first, second], (drafts) => {
        for (const draft of drafts) draft.isArchived = true;
      }),
    );
    write(() => {
      noteTagsCollection.insert({
        id: first,
        userId: USER,
        primaryTagId: null,
        secondaryTagIds: [],
      });
    });
    write(() => remindersCollection.insert(reminder(first)));
    const upload = write(() => attachmentsCollection.insert(file(third, first)));
    write(() => attachmentsCollection.insert(file(fourth, second, third)));
    await isBlocked();
    return upload;
  }

  it.each(['the same page', 'the next page'])(
    'takes what was done to a new note since with it, and nothing else (on %s)',
    async (page) => {
      const upload = await changeNewNote();
      if (page === 'the next page') {
        await load();
        sync(collections.notesCollection, note(second, 'Eggs'));
        await isBlocked();
      }
      expect(blocked()).toMatchObject({ label: 'Note “Milk”' });
      mocks.request.mockClear();
      await discard();
      await isDone();
      expect(collections.notesCollection.has(first)).toBe(false);
      expect(mocks.request.mock.calls.filter(([name]) => name !== 'updateAttachment')).toEqual([
        ['updateNote', second, expect.objectContaining({ isArchived: true })],
        // The other note loses the block of its copy of the file.
        ...mocks.request.mock.calls.filter(
          ([name, , body]) => name === 'updateNote' && 'content' in (body as object),
        ),
      ]);
      // Nothing of the note is sent, and what the server is told of its files does no harm.
      for (const [name, id] of mocks.request.mock.calls)
        if (name !== 'updateAttachment') expect(id).toBe(second);
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(mocks.forget.mock.calls.map(([id]) => id)).toEqual(
        expect.arrayContaining([third, fourth]),
      );
      if (page === 'the same page') await expect(upload.isPersisted.promise).rejects.toThrow();
    },
  );

  it('leaves what was done to a note that the server has after all', async () => {
    await changeNewNote();
    sync(collections.notesCollection, note(first));
    await discard();
    await isDone();
    expect(sent()).toEqual(expect.arrayContaining(['saveReminder', 'createAttachment']));
  });

  it('takes a new tag off notes and other tags, and leaves the rest of them', async () => {
    const { notesCollection, noteTagsCollection, tagsCollection } = collections;
    for (const id of [first, second, third]) sync(notesCollection, note(id));
    const [garden, kitchen, spices] = ['a', 'b', 'c'].map(uuid) as [string, string, string];
    sync(tagsCollection, tag(garden, 'Garden'));
    const assigned = (id: string, secondaryTagIds: string[]): NoteTags => ({
      id,
      userId: USER,
      primaryTagId: null,
      secondaryTagIds,
    });
    sync(noteTagsCollection, assigned(second, []));
    sync(noteTagsCollection, assigned(third, []));
    await block('createTag');
    createTag(kitchen, 'Kitchen');
    // One tag row that is new, two that are not.
    write(() => noteTagsCollection.insert(assigned(first, [kitchen, garden])));
    write(() =>
      noteTagsCollection.update(second, (draft) => {
        draft.primaryTagId = kitchen;
      }),
    );
    write(() =>
      noteTagsCollection.update(second, (draft) => {
        draft.secondaryTagIds = [garden];
      }),
    );
    write(() =>
      noteTagsCollection.update(third, (draft) => {
        draft.secondaryTagIds = [kitchen];
      }),
    );
    write(() =>
      tagsCollection.update(kitchen, (draft) => {
        draft.name = 'Pantry';
      }),
    );
    write(() =>
      tagsCollection.update(garden, (draft) => {
        draft.name = 'Yard';
        draft.parentId = kitchen;
      }),
    );
    write(() => tagsCollection.insert(tag(spices, 'Spices', kitchen)));
    await isBlocked();
    // The server has the rest from here on.
    const { id } = blocked()!;
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    // Not discarded by its next try being let through.
    await collections.discardBlockedWrite(id);
    await isDone();
    expect(mocks.request.mock.calls).toEqual([
      ['updateNoteTags', first, { secondaryTagIds: [garden] }],
      ['updateNoteTags', second, { secondaryTagIds: [garden] }],
      ['updateTag', garden, { name: 'Yard' }],
      ['createTag', expect.objectContaining({ id: spices, parentId: null })],
    ]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('keeps the color of a note that made way for the tag', async () => {
    const { notesCollection, tagsCollection } = collections;
    const { setPrimaryTag } = await import('./tags');
    sync(notesCollection, { ...note(first), color: 'red' } as Note);
    await block('createTag');
    createTag(second, 'Kitchen');
    setPrimaryTag(first, second).isPersisted.promise.catch(() => {});
    expect(notesCollection.get(first)?.color).toBe('default');
    await isBlocked();
    await discard();
    await isDone();
    expect(tagsCollection.has(second)).toBe(false);
    for (const [name, , body] of mocks.request.mock.calls)
      if (name === 'updateNote') expect(body).not.toHaveProperty('color');
    expect(notesCollection.get(first)?.color).toBe('red');
  });

  it('keeps a later change to a note’s first reminder and tags', async () => {
    const { notesCollection, noteTagsCollection, remindersCollection } = collections;
    sync(notesCollection, note(first));
    sync(collections.tagsCollection, tag(second, 'Home'));
    sync(collections.tagsCollection, tag(third, 'Work'));
    mocks.request.mockRejectedValue(await answer(403, { refused: false }));
    write(() => {
      remindersCollection.insert(reminder(first));
      noteTagsCollection.insert({
        id: first,
        userId: USER,
        primaryTagId: second,
        secondaryTagIds: [],
      });
    });
    write(() =>
      remindersCollection.update(first, (draft) => {
        draft.startsAt = '2027-01-01T18:00';
      }),
    );
    write(() =>
      noteTagsCollection.update(first, (draft) => {
        draft.secondaryTagIds = [third];
      }),
    );
    // Behind them, so that what they show can be told before they are sent.
    createTag(fourth, 'Garden');
    await vi.waitFor(() => expect(blocked()?.label).toBe('Reminder on “Milk” and 1 more'));
    await discard();
    await vi.waitFor(() => expect(blocked()?.label).toBe('Reminder on “Milk”'));
    expect(remindersCollection.get(first)?.startsAt).toBe('2027-01-01T18:00');
    expect(noteTagsCollection.get(first)).toMatchObject({
      primaryTagId: null,
      secondaryTagIds: [third],
    });
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    retry();
    await isDone();
    expect(mocks.request.mock.calls).toEqual([
      ['saveReminder', first, expect.objectContaining({ startsAt: '2027-01-01T18:00' })],
      ['updateNoteTags', first, { secondaryTagIds: [third] }],
      ['createTag', expect.objectContaining({ id: fourth })],
    ]);
  });

  it('leaves the files of a note that gets through after all', async () => {
    const { notesCollection, attachmentsCollection } = collections;
    const refusal = await answer(403, { refused: false });
    mocks.request.mockRejectedValueOnce(refusal);
    write(() => notesCollection.insert(note(first)));
    write(() => attachmentsCollection.insert(file(third, first)));
    await isBlocked();
    let accept = () => {};
    mocks.request.mockReturnValueOnce(
      new Promise((resolve) => {
        accept = () => resolve({ txid: null });
      }),
    );
    retry();
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    const discarding = discardBlocked(blocked()?.id ?? '');
    accept();
    await discarding;
    await isDone();
    expect(sent()).toEqual(['createNote', 'createNote', 'createAttachment', 'uploadAttachment']);
    expect(mocks.forget).not.toHaveBeenCalled();
  });

  it('shows none of a discarded tag in the changes that still wait', async () => {
    const { notesCollection, noteTagsCollection } = collections;
    const [kitchen, garden] = [uuid('a'), uuid('b')];
    sync(notesCollection, note(first));
    sync(noteTagsCollection, {
      id: first,
      userId: USER,
      primaryTagId: null,
      secondaryTagIds: [],
    } as NoteTags);
    mocks.request.mockRejectedValue(await answer(403, { refused: false }));
    createTag(kitchen, 'Kitchen');
    createTag(garden, 'Garden');
    write(() =>
      noteTagsCollection.update(first, (draft) => {
        draft.primaryTagId = kitchen;
      }),
    );
    write(() =>
      noteTagsCollection.update(first, (draft) => {
        draft.secondaryTagIds = [garden];
      }),
    );
    await isBlocked();
    await discard();
    await vi.waitFor(() => expect(blocked()?.label).toBe('Tag “Garden”'));
    expect(noteTagsCollection.get(first)).toMatchObject({
      primaryTagId: null,
      secondaryTagIds: [garden],
    });
  });

  it.each(['createAttachment', 'uploadAttachment'])(
    'takes a file out of its note, and the copies of it (%s refused)',
    async (refused) => {
      const { notesCollection, attachmentsCollection } = collections;
      const { fileBlock } = await import('./attachments');
      const withFile = (row: Attachment) =>
        [...text('Milk'), { ...fileBlock(row), id: 'f' }] as Note['content'];
      sync(notesCollection, note(first));
      sync(notesCollection, note(second));
      await block(refused);
      const [original, copy] = [file(third, first), file(fourth, second, third)];
      write(() => attachmentsCollection.insert(original));
      write(() =>
        notesCollection.update(first, (draft) => {
          draft.content = withFile(original);
        }),
      );
      write(() =>
        notesCollection.update(second, (draft) => {
          draft.content = withFile(copy);
        }),
      );
      write(() => attachmentsCollection.insert(copy));
      await vi.waitFor(() => expect(blocked()?.label).toBe('File “receipt.pdf”'));
      await discard();
      await isDone();
      const last = (id: string) =>
        mocks.request.mock.calls.findLast(
          ([name, key]) => name === 'updateNote' && key === id,
        )?.[2];
      for (const id of [first, second])
        expect(JSON.stringify(last(id)), 'the block of the file').not.toContain('receipt.pdf');
      // The server may have its row, which counts against the account's storage.
      expect(mocks.request).toHaveBeenCalledWith('updateAttachment', third, {
        deletedAt: expect.any(Date),
      });
      expect(mocks.request).not.toHaveBeenCalledWith(
        'createAttachment',
        expect.objectContaining({ id: fourth }),
      );
      expect(mocks.forget.mock.calls.map(([id]) => id)).toEqual(
        expect.arrayContaining([third, fourth]),
      );
      expect(mocks.toast).not.toHaveBeenCalled();
    },
  );
});

describe('a discard', () => {
  /** Has the next try end in this way, and all after it. */
  async function fail(how: () => Promise<unknown>) {
    const tries = sent().length;
    mocks.request.mockImplementation(how);
    retry();
    await vi.waitFor(() => expect(sent().length).toBeGreaterThan(tries));
  }
  /** A try that gets no answer until it is given one. */
  async function hold() {
    const answered = Promise.withResolvers<unknown>();
    const tries = sent().length;
    mocks.request.mockReturnValueOnce(answered.promise);
    retry();
    await vi.waitFor(() => expect(sent()).toHaveLength(tries + 1));
    return answered;
  }
  const goOffline = () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  afterEach(() => void vi.restoreAllMocks());

  it.each([
    ['is lost', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['finds the server down', async () => Promise.reject(await answer(503, { refused: true }))],
    ['asks to sign in', async () => Promise.reject(await answer(401, { refused: true }))],
  ])('holds when the try before it %s', async (_, how) => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await isBlocked();
    await fail(how);
    await vi.waitFor(() => expect(blocked()).toBeNull());
    mocks.request.mockClear();
    await expect(discardBlocked(id)).resolves.toBe('discarded');
    await vi.waitFor(() => expect(names()).toEqual(['Garden']));
    await vi.waitFor(async () => expect(await stored()).toHaveLength(1));
    for (const [, body] of mocks.request.mock.calls) expect(body).toMatchObject({ id: second });
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    retry();
    await isDone();
    expect(mocks.request.mock.calls).toEqual([
      ['createTag', expect.objectContaining({ id: second })],
    ]);
  });

  it('holds offline, where only the discarded change leaves', async () => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    createTag(third, 'Attic');
    await isBlocked();
    goOffline();
    mocks.request.mockClear();
    await expect(discardBlocked(id)).resolves.toBe('discarded');
    await vi.waitFor(() => expect(names()).toEqual(['Attic', 'Garden']));
    await vi.waitFor(async () => expect(await stored()).toHaveLength(2));
    expect(status.getSyncStatus().pending).toBe(2);
    expect(mocks.request).not.toHaveBeenCalled();

    await load();
    expect(names()).toEqual(['Attic', 'Garden']);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each(['online', 'offline'])('holds after a reload (%s)', async (connection) => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await isBlocked();
    await hold();
    const discarding = vi.fn();
    void discardBlocked(id).then(discarding, discarding);
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    // The page closes before the try under way has ended.
    expect(discarding).not.toHaveBeenCalled();
    if (connection === 'offline') goOffline();
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    await load();
    await vi.waitFor(() => expect(names()).not.toContain('Kitchen'));
    if (connection === 'offline') {
      await vi.waitFor(async () => expect(await stored()).toHaveLength(1));
      expect(names()).toEqual(['Garden']);
      expect(mocks.request).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      retry();
    }
    await isDone();
    expect(mocks.request.mock.calls).toEqual([
      ['createTag', expect.objectContaining({ id: second })],
    ]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('is of its account alone, and goes with it at a sign-out', async () => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    await isBlocked();
    await hold();
    void discardBlocked(id).catch(() => {});
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    await block('createTag');

    mocks.user = 'user-2';
    await load();
    write(() => collections.tagsCollection.insert({ ...tag(first, 'Kitchen'), userId: 'user-2' }));
    await isBlocked();
    expect(names()).toEqual(['Kitchen']);
    expect(await marked()).toEqual([id]);

    // The first account signs out, and in again.
    const { deleteOutbox } = await import('./localStore');
    deleteOutbox(USER);
    mocks.user = USER;
    await load();
    expect(await stored()).toEqual([]);
    createTag(first, 'Kitchen');
    await isBlocked();
    expect(names()).toEqual(['Kitchen']);
  });

  it('holds in the tab that takes the outbox over', async () => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    await isBlocked();
    await hold();
    void discardBlocked(id).catch(() => {});
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    // A tab that was open all along without the outbox, and has it now.
    let lead = (_lock: object) => {};
    const { locks } = navigator;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        ...locks,
        request: (
          name: string,
          options: { ifAvailable?: boolean },
          run: (lock: unknown) => unknown,
        ) =>
          name.startsWith('catch-outbox-')
            ? options.ifAvailable && !isLeader
              ? Promise.resolve(run(null))
              : options.ifAvailable
                ? Promise.resolve(run({}))
                : new Promise((resolve) => {
                    lead = (lock) => resolve(run(lock));
                  })
            : Promise.resolve(run({})),
      },
    });
    isLeader = false;
    await load();
    expect(status.getSyncStatus().sharedTab).toBe(true);
    await expect(discardBlocked(id)).rejects.toThrow();
    isLeader = true;
    lead({});
    // Something to write ends its wait for the other tab.
    createTag(second, 'Garden');
    await isDone();
    expect(mocks.request.mock.calls).toEqual([
      ['createTag', expect.objectContaining({ id: second })],
    ]);
  });

  it('says so when the change got through first, and leaves the next', async () => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await isBlocked();
    const trying = await hold();
    const discarding = discardBlocked(id);
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    trying.resolve({ txid: null });
    await expect(discarding).resolves.toBe('saved');
    // The next is refused now, and nobody gave up on that one.
    await vi.waitFor(() => expect(blocked()?.label).toBe('Tag “Garden”'));
    expect(await stored()).toHaveLength(1);
    expect(await marked()).toEqual([]);
    await expect(discardBlocked(id)).resolves.toBe('saved');
    expect(await stored()).toHaveLength(1);
  });

  it('is one however often it is asked for', async () => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    createTag(second, 'Garden');
    await isBlocked();
    const trying = await hold();
    const discarding = discardBlocked(id);
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    // The device cannot store it once more, but it has the first.
    const { IDBObjectStore } = await import('fake-indexeddb');
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    const again = discardBlocked(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.restoreAllMocks();
    expect(await marked()).toEqual([id]);
    trying.reject(await answer(403, { refused: false }));
    await expect(Promise.all([discarding, again])).resolves.toEqual(['discarded', 'discarded']);
  });

  it('leaves no trace on a change that was saved first, though the device keeps that', async () => {
    await block('createNote');
    const { id } = write(() => collections.notesCollection.insert(note(first)));
    write(() =>
      collections.notesCollection.update(first, (draft) => {
        draft.isPinned = true;
      }),
    );
    await isBlocked();
    const trying = await hold();
    const discarding = discardBlocked(id);
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    const { IDBObjectStore } = await import('fake-indexeddb');
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.request.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));
    trying.resolve({ txid: null });
    await expect(discarding).resolves.toBe('saved');
    await vi.waitFor(async () => expect(await marked()).toEqual([]));
    vi.restoreAllMocks();
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    await load();
    await isDone();
    // The next page cannot know, but the server takes a note again, and what came after it is kept.
    expect(sent()).toEqual(['createNote', 'updateNote']);
  });

  it('fails if the note of a file cannot be stored without it, and works later', async () => {
    const { fileBlock } = await import('./attachments');
    const row = file(third, first);
    const content = [...text('Milk'), { ...fileBlock(row), id: 'f' }] as Note['content'];
    sync(collections.notesCollection, { ...note(first), content } as Note);
    await block('uploadAttachment');
    const { id } = write(() => collections.attachmentsCollection.insert(row));
    await isBlocked();
    const { IDBObjectStore } = await import('fake-indexeddb');
    const { put } = IDBObjectStore.prototype;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: InstanceType<typeof IDBObjectStore>,
      ...args
    ) {
      if (args[1] === `tx:${id}`) return put.apply(this, args);
      throw new DOMException('Full', 'QuotaExceededError');
    });
    await expect(discardBlocked(id)).rejects.toThrow('could not be taken out');
    // It stays, as its user is told.
    expect(await marked()).toEqual([]);
    expect(blocked()?.label).toBe('File “receipt.pdf”');
    vi.restoreAllMocks();
    await expect(discardBlocked(id)).resolves.toBe('discarded');
    await isDone();
    expect(JSON.stringify(mocks.request.mock.calls.at(-1))).not.toContain('receipt.pdf');
  });

  it('does not say that a change was saved which the server then refused', async () => {
    await block('createTag');
    const { id } = createTag(first, 'Kitchen');
    await isBlocked();
    mocks.request.mockReset().mockRejectedValue(await answer(400, { refused: true }));
    retry();
    await isDone();
    await expect(discardBlocked(id)).resolves.toBe('discarded');
  });

  it.each(['the same page', 'the next page'])(
    'takes only the chosen of several changes to a note and to others (on %s)',
    async (page) => {
      const { notesCollection } = collections;
      mocks.database = deviceWith({ notes: [note(first), note(second, 'Eggs')] });
      await load();
      const change = (id: string, edit: Partial<Note>) =>
        write(() =>
          collections.notesCollection.update(id, (draft) => {
            Object.assign(draft, edit);
          }),
        );
      collections.notesCollection.startSyncImmediate();
      await vi.waitFor(() => expect(collections.notesCollection.size).toBe(2));
      expect(collections.notesCollection).not.toBe(notesCollection);
      await block('updateNote');
      const { id } = change(first, { isPinned: true, color: 'red' });
      change(first, { isArchived: true });
      change(second, { isPinned: true });
      change(first, { color: 'blue' });
      createTag(third, 'Garden');
      await isBlocked();
      if (page === 'the next page') {
        await hold();
        void discardBlocked(id).catch(() => {});
        await vi.waitFor(async () => expect(await marked()).toEqual([id]));
        mocks.request.mockReset().mockResolvedValue({ txid: null });
        await load();
      } else {
        mocks.request.mockReset().mockResolvedValue({ txid: null });
        await discardBlocked(id);
      }
      await isDone();
      expect(mocks.request.mock.calls).toEqual([
        ['updateNote', first, expect.objectContaining({ isArchived: true })],
        ['updateNote', second, expect.objectContaining({ isPinned: true })],
        ['updateNote', first, expect.objectContaining({ color: 'blue' })],
        ['createTag', expect.objectContaining({ id: third })],
      ]);
      expect(mocks.request.mock.calls[0]?.[2]).not.toHaveProperty('isPinned');
      expect(mocks.request.mock.calls[0]?.[2]).not.toHaveProperty('color');
    },
  );

  it('keeps what the server took of the change in an earlier try, after a reload too', async () => {
    const refusal = await answer(403, { refused: false });
    mocks.request.mockImplementation(async (_, body) => {
      if ((body as Tag).id === second) throw refusal;
      return { txid: null };
    });
    const { id } = write(() => {
      collections.tagsCollection.insert(tag(first, 'Kitchen'));
      collections.tagsCollection.insert(tag(second, 'Garden'));
    });
    write(() =>
      collections.tagsCollection.update(first, (draft) => {
        draft.name = 'Pantry';
      }),
    );
    write(() =>
      collections.tagsCollection.update(second, (draft) => {
        draft.name = 'Yard';
      }),
    );
    await vi.waitFor(() => expect(blocked()?.label).toBe('Tag “Garden”'));
    // Which this try does not learn again.
    await fail(() => Promise.reject(new TypeError('Failed to fetch')));
    await hold();
    void discardBlocked(id).catch(() => {});
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    mocks.request.mockReset().mockResolvedValue({ txid: null });
    await load();
    await isDone();
    expect(mocks.request.mock.calls).toEqual([['updateTag', first, { name: 'Pantry' }]]);
  });

  /** What the device has of these collections, which it takes a while to read. */
  function deviceWith(
    rows: Record<string, (Note | Attachment)[]>,
    read: Promise<void> = Promise.resolve(),
  ) {
    return {
      persistence: {
        adapter: {
          loadSubset: async (id: string) => {
            await read;
            return (rows[id] ?? []).map((value) => ({ key: value.id, value }));
          },
          applyCommittedTx: async () => {},
          ensureIndex: async () => {},
        },
      },
      rows: { savedPosition: async () => null, isBehind: () => false },
      destroy: async () => {},
    };
  }

  it('takes a file out of its note on the next page, before the discarded change leaves', async () => {
    const { fileBlock } = await import('./attachments');
    const row = file(third, first);
    const content = [...text('Milk'), { ...fileBlock(row), id: 'f' }] as Note['content'];
    const read = Promise.withResolvers<void>();
    await block('uploadAttachment');
    const { id } = write(() => collections.attachmentsCollection.insert(row));
    await isBlocked();
    await hold();
    void discardBlocked(id).catch(() => {});
    await vi.waitFor(async () => expect(await marked()).toEqual([id]));
    mocks.request.mockReset().mockResolvedValue({ txid: null });

    mocks.database = deviceWith({ notes: [{ ...note(first), content }] }, read.promise);
    const { IDBObjectStore } = await import('fake-indexeddb');
    const asked: string[] = [];
    const { put, delete: remove } = IDBObjectStore.prototype;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: InstanceType<typeof IDBObjectStore>,
      ...args
    ) {
      asked.push(`put ${args[1]}`);
      return put.apply(this, args);
    });
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: InstanceType<typeof IDBObjectStore>,
      key,
    ) {
      asked.push(`delete ${key}`);
      return remove.call(this, key);
    });
    await load();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // It is not known yet which notes there are.
    expect(await marked()).toEqual([id]);
    read.resolve();
    await isDone();
    const removal = asked.findIndex(
      (each) => each.startsWith('put tx:') && each !== `put tx:${id}`,
    );
    expect(removal).toBeGreaterThan(-1);
    expect(asked.indexOf(`delete tx:${id}`)).toBeGreaterThan(removal);
    const saved = mocks.request.mock.calls.findLast(([name]) => name === 'updateNote');
    expect(saved?.[1]).toBe(first);
    expect(JSON.stringify(saved?.[2])).not.toContain('receipt.pdf');
    expect(mocks.request).not.toHaveBeenCalledWith('uploadAttachment', third, expect.anything());
    expect(mocks.forget.mock.calls.map(([each]) => each)).toContain(third);
  });
});

describe('the name of a blocked change', () => {
  const look = {
    note: (id: string) => (id === first ? note(first, 'Milk\nand eggs') : undefined),
    isVaultNote: (id: string) => id === second,
  };
  const change = (
    collection: string,
    type: 'insert' | 'update' | 'delete',
    key: string,
    row: object = {},
  ) =>
    ({
      collection: { id: collection },
      type,
      key,
      original: type === 'insert' ? {} : row,
      modified: row,
    }) as unknown as PendingMutation;

  it.each([
    [
      change('notes', 'update', first, note(first, `${'Bread '.repeat(20)}`)),
      /^Note “Bread .{50,}…”$/,
    ],
    [change('notes', 'insert', first, { content: [] }), /^Note$/],
    [change('tags', 'delete', first, { name: 'Kitchen' }), /^Tag “Kitchen”$/],
    [change('board-columns', 'insert', 'x', { name: 'Later' }), /^Column “Later”$/],
    [change('attachments', 'insert', third, file(third, first)), /^File “receipt.pdf”$/],
    [change('note-tags', 'update', first), /^Tags of “Milk”$/],
    [change('reminders', 'insert', third), /^Reminder on a note$/],
    [change('note-shares', 'insert', first), /^Link to “Milk”$/],
    [change('note-history', 'insert', first), /^Earlier version of “Milk”$/],
  ])('says which it is (%#)', (mutation, label) => {
    expect(describeWrite([mutation], look)?.label).toMatch(label);
  });

  it('says how many go with it', () => {
    const all = [
      change('tags', 'delete', first, { name: 'Kitchen' }),
      change('notes', 'update', first),
    ];
    expect(describeWrite(all, look)?.label).toBe('Tag “Kitchen” and 1 more');
  });

  it.each([
    ['vault-notes', { data: 'c2VjcmV0' }, 'A vault note'],
    ['attachments', { ...file(third, second), name: 'Vault file' }, 'A file in a vault note'],
    ['reminders', {}, 'Reminder on a vault note'],
    ['note-history', {}, 'Earlier version of a vault note'],
  ])('says nothing of what a vault note holds (%s)', (collection, row, label) => {
    for (const type of ['insert', 'update', 'delete'] as const) {
      const described = describeWrite([change(collection, type, second, row)], look);
      expect(described?.label).toBe(label);
    }
  });
});
