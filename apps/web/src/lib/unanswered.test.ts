import { API_PROTOCOL_VERSION } from '@catch/shared';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// A request that the server never answers, which the changes behind it wait for (ADR 0007). Only the
// server and the device's database are made up here.

const USER = 'user-1';
const id = (last: string) => `0199a0a0-0000-7000-8000-00000000000${last}`;
const [NOTE, OTHER, NEW, TAG, FILE] = [id('a'), id('b'), id('c'), id('d'), id('e')] as const;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  token: 'token',
  createOnlineDetector: null as typeof import('./localStore').createOnlineDetector | null,
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => mocks.token,
  getSignedInUser: () => ({ id: USER }),
  getAccounts: () => [{ user: { id: USER } }],
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `removed:${userId}`,
}));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./attachmentFiles', async (original) => ({
  ...(await original<typeof import('./attachmentFiles')>()),
  getAttachmentBlob: async () => new Blob(['file']),
  markAttachmentUploaded: async () => {},
}));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
  createOnlineDetector: () => mocks.createOnlineDetector?.(),
}));
vi.mock('./shapeFetch', () => ({
  shapeFetch: async (input: string | URL) => {
    const url = new URL(String(input));
    const rows = tables[url.pathname.split('/').at(-1) ?? ''];
    if (!rows || url.searchParams.get('offset') !== '-1') return new Promise<Response>(() => {});
    const messages = rows.map((value) => ({
      key: `"${value.id}"`,
      value,
      headers: { operation: 'insert' },
    }));
    return new Response(JSON.stringify([...messages, { headers: { control: 'up-to-date' } }]), {
      headers: { 'electric-handle': 'log', 'electric-offset': '1_0', 'electric-schema': schema },
    });
  },
}));

const schema = JSON.stringify({
  content: { type: 'jsonb' },
  hidden_links: { type: 'jsonb' },
  is_pinned: { type: 'bool' },
  is_archived: { type: 'bool' },
  created_at: { type: 'timestamptz' },
  updated_at: { type: 'timestamptz' },
});
const paragraph = (text: string) => [{ type: 'paragraph', content: text }];
const times = { created_at: '2026-01-01 00:00:00+00', updated_at: '2026-01-01 00:00:00+00' };
const note = {
  user_id: USER,
  content: JSON.stringify(paragraph('old')),
  color: 'default',
  status: null,
  is_pinned: 'false',
  is_archived: 'false',
  position: 'a0',
  gallery_preview_url: null,
  deleted_at: null,
  hidden_links: '[]',
  ...times,
};
const tables: Record<string, { id: string }[]> = {
  notes: [NOTE, OTHER].map((each) => ({ id: each, ...note })),
  'vault-notes': [{ id: NEW, ...{ user_id: USER, data: 'AAAA', ...times } }],
};

type Sent = {
  name: string;
  body: string;
  token: string | null;
  signal: AbortSignal | null | undefined;
};
type Answer = (sent: Sent) => Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const done: Answer = async () => json({ txid: null });
/** As a server that vanished: only the browser can end it. */
const silence: Answer = ({ signal }) =>
  new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });

let collections: typeof import('./collections');
let compatibility: typeof import('./compatibility');
let status: typeof import('./syncStatus');
let isAway = false;
let isTaken = false;
let sent: Sent[] = [];
/** What the next changes are answered with, and those after them with `done`. */
let answers: Answer[] = [];
let closePage = () => {};

const names = () => sent.map(({ name }) => name);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const table = () =>
  compatibility.compatibleShapeFetch('https://catch.example/api/shapes/tags').catch(() => {});
const check = () => compatibility.checkCompatibility(true).catch(() => {});

/** The time passes while the server gives the tables' rows, as it does about every 20 seconds. */
async function syncFor(ms: number) {
  for (let left = ms; left > 0; left -= 10 * SECOND) {
    await pass(Math.min(left, 10 * SECOND));
    await table();
  }
}

/** The server goes away, and is back after `ms`. */
async function goAwayFor(ms: number) {
  isAway = true;
  await table();
  await check();
  await pass(ms);
  isAway = false;
  await check();
}

/** Makes the changes one after the other, as they would be on the page. */
async function make(...changes: (() => void)[]) {
  for (const change of changes) {
    collections.write(change).isPersisted.promise.catch(() => {});
    await pass(1);
  }
  await pass(100);
}

const edit = (noteId: string, text: string, isPinned?: boolean) => () => {
  collections.notesCollection.update(noteId, (draft) => {
    draft.content = paragraph(text);
    if (isPinned !== undefined) draft.isPinned = isPinned;
  });
};
const operation = (index: number) =>
  z
    .object({ history: z.object({ operationId: z.string() }) })
    .parse(JSON.parse(sent[index]?.body ?? '')).history.operationId;

async function open() {
  closePage();
  vi.resetModules();
  const store = await vi.importActual<typeof import('./localStore')>('./localStore');
  mocks.createOnlineDetector = () => {
    const detector = store.createOnlineDetector();
    closePage = () => {
      detector.isOnline = () => false;
      detector.dispose();
    };
    return detector;
  };
  status = await import('./syncStatus');
  compatibility = await import('./compatibility');
  collections = await import('./collections');
  collections.vaultNotesCollection.startSyncImmediate();
  await vi.waitFor(() => {
    expect(collections.notesCollection.has(OTHER)).toBe(true);
    expect(collections.vaultNotesCollection.has(NEW)).toBe(true);
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('indexedDB', new IDBFactory());
  localStorage.clear();
  mocks.toast.mockReset();
  mocks.token = 'token';
  isAway = isTaken = false;
  sent = [];
  answers = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (isAway) throw new TypeError('Failed to fetch');
    const path = new URL(input).pathname.replace('/api/', '');
    if (path === 'compatibility')
      return json({ min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION });
    if (path.startsWith('shapes/'))
      return new Response('[]', { headers: { 'electric-handle': 'log' } });
    const each = {
      name: `${init?.method} ${path}`,
      body: String(init?.body),
      token: new Headers(init?.headers).get('Authorization'),
      signal: init?.signal,
    };
    sent.push(each);
    return (answers.shift() ?? done)(each);
  });
  type Lock = (lock: object | null) => unknown;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: { ifAvailable?: boolean }, run: Lock) => {
        if (!name.startsWith('catch-outbox-')) return Promise.resolve(run({}));
        if (options.ifAvailable) return Promise.resolve(run(isTaken ? null : {}));
        return isTaken ? new Promise(() => {}) : Promise.resolve(run({}));
      },
      query: async () => ({ held: [] }),
    },
  });
  await open();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const first = `PATCH notes/${NOTE}`;
const next = `PATCH notes/${OTHER}`;

describe('a text edit that the server never answers', { timeout: 20_000 }, () => {
  it('is sent again, and then the ones after it, once the server is back', async () => {
    answers = [silence];
    await make(edit(NOTE, 'new'), edit(OTHER, 'other'));
    await goAwayFor(MINUTE);
    expect(names()).toEqual([first]);
    await table();
    await pass(4 * SECOND);
    // Its answer may be on its way too.
    expect(names()).toEqual([first]);
    await pass(2 * SECOND);
    expect(names()).toEqual([first, first, next]);
    // By which the server ignores the first copy should it arrive after all.
    expect(sent[1]?.body).toBe(sent[0]?.body);
    expect(operation(1) < operation(2)).toBe(true);
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false, blocked: null });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('is so too for a vault note', async () => {
    answers = [silence];
    await make(
      () => {
        collections.vaultNotesCollection.update(NEW, (draft) => {
          draft.data = 'BBBB';
        });
      },
      edit(OTHER, 'other'),
    );
    await goAwayFor(MINUTE);
    await syncFor(20 * SECOND);
    expect(names()).toEqual([`PATCH vault/notes/${NEW}`, `PATCH vault/notes/${NEW}`, next]);
    expect(sent[1]?.body).toBe(sent[0]?.body);
  });

  it('is so after two minutes if nobody noticed that the server was away', async () => {
    answers = [silence];
    await make(edit(NOTE, 'new'), edit(OTHER, 'other'));
    await syncFor(110 * SECOND);
    expect(names()).toEqual([first]);
    // Nothing failed, so nothing says that the device is offline or the change refused.
    expect(status.getSyncStatus()).toMatchObject({ pending: 2, offline: false, blocked: null });
    await syncFor(30 * SECOND);
    expect(names()).toEqual([first, first, next]);
  });

  it('is left alone while the server is away, or answers no more than the check', async () => {
    answers = [silence];
    await make(edit(NOTE, 'new'), edit(OTHER, 'other'));
    isAway = true;
    for (let minute = 0; minute < 10; minute += 1) {
      await table();
      await pass(MINUTE);
    }
    isAway = false;
    for (let minute = 0; minute < 10; minute += 1) {
      await check();
      await pass(MINUTE);
    }
    expect(names()).toEqual([first]);
  });

  it('has more time the larger the note is', async () => {
    answers = [silence];
    await make(edit(NOTE, 'x'.repeat(1_000_000)));
    await goAwayFor(10 * SECOND);
    await syncFor(145 * SECOND);
    expect(names()).toEqual([first]);
    await syncFor(30 * SECOND);
    expect(names()).toEqual([first, first]);
  });

  it('has twice as long each time, so a slow one gets through', async () => {
    const slow: Answer = (each) =>
      Promise.race([
        silence(each),
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(json({ txid: null })), 200 * SECOND);
        }),
      ]);
    answers = [slow, slow];
    await make(edit(NOTE, 'new'), edit(OTHER, 'other'));
    await syncFor(10 * MINUTE);
    expect(names()).toEqual([first, first, next]);
  });

  it('has no more time for how often another one of the same change was lost', async () => {
    answers = [silence, silence, async () => json({ txid: 7 }), silence];
    // As a change to several vault notes at once, each of which is sealed whole.
    await make(() => {
      edit(NOTE, 'new')();
      edit(OTHER, 'other')();
    });
    // Two minutes, four, and then two for the other one.
    await syncFor(9 * MINUTE);
    expect(names()).toEqual([first, first, first, next, next]);
  });

  it('is neither blocked nor discarded, though a proxy refused it before', async () => {
    answers = [async () => new Response('<h1>Forbidden</h1>', { status: 403 }), silence, silence];
    await make(edit(NOTE, 'new'));
    expect(status.getSyncStatus().blocked).not.toBeNull();
    await pass(3 * SECOND);
    expect(names()).toEqual([first, first]);
    await syncFor(130 * SECOND);
    expect(names()).toEqual([first, first, first]);
    expect(status.getSyncStatus()).toMatchObject({ pending: 1, blocked: null });
    expect(collections.notesCollection.get(NOTE)?.content).toEqual(paragraph('new'));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('holds up the ones behind it for some 16 minutes at most, however often it was lost', async () => {
    answers = Array.from({ length: 6 }, () => silence);
    await make(edit(NOTE, 'new'), edit(OTHER, 'other'));
    // Two, four, eight and then sixteen minutes, and a little each time.
    await syncFor(31 * MINUTE);
    expect(names()).toHaveLength(5);
    await syncFor(17 * MINUTE);
    expect(names()).toHaveLength(6);
  });

  it('is waited for once it is discarded, or it could come back after that', async () => {
    answers = [async () => new Response('<h1>Forbidden</h1>', { status: 403 }), silence];
    await make(edit(NOTE, 'new'));
    const { blocked } = status.getSyncStatus();
    await pass(3 * SECOND);
    expect(names()).toEqual([first, first]);
    let result = '';
    void collections.discardBlockedWrite(blocked?.id ?? '').then((is) => {
      result = is;
    });
    await syncFor(10 * MINUTE);
    expect(names()).toEqual([first, first]);
    expect(result).toBe('');
  });

  it('is left alone while the account is signing out, and sent again if that is cut short', async () => {
    answers = [silence];
    await make(edit(NOTE, 'new'));
    localStorage.setItem(`removed:${USER}`, 'true');
    await syncFor(3 * MINUTE);
    expect(names()).toEqual([first]);
    localStorage.removeItem(`removed:${USER}`);
    await syncFor(20 * SECOND);
    expect(names()).toEqual([first, first]);
  });

  it('is sent again once, as the new session, if the account signs in again meanwhile', async () => {
    answers = [silence];
    await make(edit(NOTE, 'new'));
    localStorage.setItem(`removed:${USER}`, 'true');
    await syncFor(3 * MINUTE);
    // Another tab signs in, and the sign-out finds that out before it has deleted anything.
    mocks.token = 'new-token';
    localStorage.removeItem(`removed:${USER}`);
    await collections.resumeOutbox();
    await syncFor(3 * MINUTE);
    expect(names()).toEqual([first, first]);
    expect(sent.map(({ token }) => token)).toEqual(['Bearer token', 'Bearer new-token']);
    expect(sent[1]?.body).toBe(sent[0]?.body);
    expect(status.getSyncStatus().pending).toBe(0);
  });

  it('is neither sent nor stored again if the account is back once the outbox is empty', async () => {
    answers = [silence];
    await make(edit(NOTE, 'new'));
    localStorage.setItem(`removed:${USER}`, 'true');
    const { queuedWriteIds } = await import('./localStore');
    expect(await queuedWriteIds(USER)).toHaveLength(1);
    await collections.clearLocalData(async () => {
      if ((await queuedWriteIds(USER)).length > 0) return true;
      localStorage.removeItem(`removed:${USER}`);
      return false;
    });
    await syncFor(5 * MINUTE);
    expect(sent[0]?.signal?.aborted).toBe(true);
    expect(names()).toEqual([first]);
    // It may be the new session's outbox by now.
    expect(await queuedWriteIds(USER)).toEqual([]);
  });

  it('is waited for in a tab without the outbox, which could not send it again', async () => {
    isTaken = true;
    await open();
    expect(status.getSyncStatus().sharedTab).toBe(true);
    answers = [silence];
    await make(edit(NOTE, 'new'));
    await goAwayFor(MINUTE);
    await syncFor(10 * MINUTE);
    expect(names()).toEqual([first]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});

// A late copy of these would undo a newer change.
describe('any other change that the server never answers', { timeout: 20_000 }, () => {
  const tag = { userId: USER, parentId: null, icon: null, color: null };
  const cases: [string, () => void, string[]][] = [
    [
      'a pin',
      () =>
        void collections.notesCollection.update(NOTE, (draft) => {
          draft.isPinned = true;
        }),
      [first],
    ],
    ['a text edit that also pins', edit(NOTE, 'new', true), [first]],
    [
      'a new tag',
      () => void collections.tagsCollection.insert({ ...tag, id: TAG, name: 'Ideas' }),
      ['POST tags'],
    ],
    [
      'a deleted note',
      () => void collections.notesCollection.delete(NOTE),
      [`DELETE notes/${NOTE}`],
    ],
  ];
  it.each(cases)('is waited for: %s', async (_, change, expected) => {
    answers = [silence];
    await make(change, edit(OTHER, 'other'));
    await goAwayFor(MINUTE);
    await syncFor(20 * MINUTE);
    expect(names()).toEqual(expected);
    expect(sent[0]?.signal).toBeFalsy();
  });

  it('is waited for: a file on its way', async () => {
    answers = [done, silence];
    await make(
      () => {
        collections.attachmentsCollection.insert({
          id: FILE,
          noteId: NOTE,
          userId: USER,
          name: 'photo.png',
          mimeType: 'image/png',
          size: 4,
          kind: 'image',
          createdAt: new Date(),
          status: 'pending',
          sourceId: null,
          deletedAt: null,
        });
      },
      edit(OTHER, 'other'),
    );
    await goAwayFor(MINUTE);
    await syncFor(20 * MINUTE);
    expect(names()).toEqual(['POST attachments', `PUT attachments/${FILE}/content`]);
    expect(sent[1]?.signal).toBeFalsy();
  });
});
