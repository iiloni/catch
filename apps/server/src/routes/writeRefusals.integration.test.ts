import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  type CreateAttachment,
  MAX_ATTACHMENT_BYTES,
  SUPPORTED_API_PROTOCOLS,
} from '@catch/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const base = process.env.BACKUP_TEST_DATABASE_URL ?? '';

/** What a device goes by to drop a queued change: the mark and an `error` (`isRefusal` in its api.ts). */
async function expectRefusal(response: Response, status: number) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect(response.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
  z.object({ error: z.union([z.string().min(1), z.looseObject({})]) }).parse(JSON.parse(body));
}

const token = (letter: string) => letter.repeat(43);
const digest = 'a'.repeat(64);
/** A row nobody has, and what it would belong to. */
const id = uuidv7();
const other = uuidv7();
/** Rows of another account, whose ids and link a device cannot have for itself. */
const theirs = { note: uuidv7(), tag: uuidv7(), file: uuidv7(), token: token('t') };
/** Rows of the account that asks. */
const mine = { note: uuidv7(), tag: uuidv7(), file: uuidv7(), large: uuidv7() };

const note = (noteId: string) => ({
  id: noteId,
  content: [{ type: 'paragraph', content: 'Text' }],
  color: 'default',
  status: null,
  isPinned: false,
  isArchived: false,
  position: 'a0',
  hiddenLinks: [],
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  deletedAt: null,
});
const tag = (tagId: string, changes: object = {}) => ({
  id: tagId,
  name: 'Kitchen',
  parentId: null,
  icon: null,
  color: null,
  ...changes,
});
const file = (fileId: string, noteId: string, size = 4): CreateAttachment => ({
  id: fileId,
  noteId,
  name: 'a.txt',
  mimeType: 'text/plain',
  size,
  kind: 'file',
  sourceId: null,
  createdAt: new Date('2026-12-01T08:00:00.000Z'),
});
const history = { operationId: uuidv7(), originId: uuidv7() };
const capture = (noteId: string, epoch: string) => ({
  id: uuidv7(),
  noteId,
  kind: 'note',
  epoch,
  originId: uuidv7(),
  capturedAt: '2026-12-01T08:00:00.000Z',
  reason: 'edit',
  representation: 'snapshot',
  parentId: null,
  depth: 0,
  contentKey: digest,
  payloadKey: digest,
  sourceKey: null,
  format: 1,
  data: 'AAAA',
});
const reminder = {
  kind: 'time',
  startsAt: '2027-01-01T08:00',
  timeZone: 'UTC',
  floating: false,
  recurrence: null,
  snoozedUntil: null,
};
const column = { id: 'nobodys', name: 'Later', color: 'teal', position: 'a0' };

type Request = [method: string, path: string, body?: object];

/** Requests the outbox sends (`send` in the web app's collections.ts), for rows out of reach. */
const missing: Request[] = [
  ['PATCH', `notes/${id}`, { isPinned: true, history }],
  ['PATCH', `notes/${id}`, { content: [], history }],
  ['PATCH', `notes/${theirs.note}`, { isPinned: true }],
  ['PATCH', `board-columns/${id}`, { name: 'Later' }],
  ['POST', 'tags', tag(id, { parentId: other })],
  ['PATCH', `tags/${id}`, { name: 'Later' }],
  ['PATCH', `note-tags/${id}`, { secondaryTagIds: [] }],
  ['PATCH', `note-tags/${mine.note}`, { secondaryTagIds: [other] }],
  ['PUT', `reminders/${id}`, reminder],
  ['PUT', `note-shares/${id}`, { token: token('n') }],
  ['PATCH', `shared-notes/${id}`, { isPinned: true }],
  ['POST', `shares/${token('n')}/accept`, {}],
  ['POST', 'vault/notes', { id, data: 'AAAA', history }],
  ['PATCH', `vault/notes/${id}`, { data: 'AAAA', history }],
  ['POST', 'attachments', file(id, other)],
  ['POST', 'attachments', { ...file(id, mine.note), sourceId: other }],
  ['PUT', `attachments/${id}/content`],
  ['POST', `note-history/${id}/captures`, capture(id, id)],
];

/** Those the server turns down for what they ask. */
const conflicts: Request[] = [
  ['POST', 'notes', note(theirs.note)],
  ['POST', 'notes/batch', { notes: [note(uuidv7()), note(theirs.note)] }],
  ['POST', 'board-columns', { ...column, id: 'new' }],
  ['POST', 'tags', tag(theirs.tag)],
  ['POST', 'tags', tag(id, { color: 'teal' })],
  ['PUT', `note-shares/${mine.note}`, { token: theirs.token }],
  ['POST', 'attachments', file(theirs.file, mine.note)],
  ['POST', `note-history/${mine.note}/captures`, capture(mine.note, other)],
];

/** Deletions of rows that are gone, and a removal: done, as far as the server is concerned. */
const done: Request[] = [
  ['DELETE', `notes/${id}`],
  ['DELETE', `board-columns/${id}`],
  ['DELETE', `tags/${id}`],
  ['DELETE', `reminders/${id}`],
  ['DELETE', `note-shares/${id}`],
  ['DELETE', `shared-notes/${id}`],
  ['DELETE', `vault/notes/${id}`],
  ['PATCH', `attachments/${id}`, { deletedAt: '2026-12-01T08:00:00.000Z' }],
];

describe.skipIf(!base)('refusals of queued changes against Postgres', { timeout: 30_000 }, () => {
  const database = `catch_write_refusals_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let limit = 0;
  let files = '';
  const tokens = { mine: '', theirs: '' };

  const request = (
    method: string,
    path: string,
    body?: string,
    { as = tokens.mine, ...headers }: Record<string, string> = {},
  ) =>
    app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...(as && { Authorization: `Bearer ${as}` }),
        ...headers,
      },
      body,
    });
  const send = ([method, path, body]: Request, as?: string) =>
    request(method, path, body && JSON.stringify(body), as === undefined ? {} : { as });

  beforeAll(async () => {
    control = postgres(base, { max: 1, onnotice: () => {} });
    await control`CREATE DATABASE ${control(database)}`;
    files = await mkdtemp(join(tmpdir(), 'catch-write-refusals-'));
    const url = new URL(base);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    vi.stubEnv('AUTH_RATE_LIMIT', 'false');
    vi.stubEnv('LINK_PREVIEWS', 'false');
    vi.stubEnv('ATTACHMENT_QUOTA_MB', '1');
    vi.stubEnv('ATTACHMENTS_DIR', files);
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    const { createApp, MAX_JSON_BODY_BYTES } = await import('../app');
    limit = MAX_JSON_BODY_BYTES;
    app = createApp();
    for (const account of ['mine', 'theirs'] as const) {
      const response = await request(
        'POST',
        'auth/sign-up/email',
        JSON.stringify({
          email: `${randomUUID()}@example.com`,
          name: account,
          password: 'password123',
        }),
        { as: '' },
      );
      expect(response.status).toBe(200);
      tokens[account] = response.headers.get('set-auth-token') ?? '';
    }
    const seed: [Request, string][] = [
      [['POST', 'notes', note(theirs.note)], tokens.theirs],
      [['POST', 'tags', tag(theirs.tag)], tokens.theirs],
      [['PUT', `note-shares/${theirs.note}`, { token: theirs.token }], tokens.theirs],
      [['POST', 'attachments', file(theirs.file, theirs.note)], tokens.theirs],
      [['POST', 'notes', note(mine.note)], tokens.mine],
      [['POST', 'tags', tag(mine.tag, { color: 'teal' })], tokens.mine],
      [['POST', 'attachments', file(mine.file, mine.note)], tokens.mine],
    ];
    for (const [each, as] of seed) {
      const response = await send(each, as);
      expect(response.ok, `${each[1]}: ${await response.text()}`).toBe(true);
    }
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)} WITH (FORCE)`;
      await control.end();
    }
    if (files) await rm(files, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);

  it.each(missing)('says why to %s %s for rows out of reach', async (...each) => {
    await expectRefusal(await send(each), 404);
  });

  it.each(conflicts)('says why to %s %s that cannot be done', async (...each) => {
    await expectRefusal(await send(each), 409);
  });

  it('says why to a change to the column that stays', async () => {
    await expectRefusal(await request('DELETE', 'board-columns/new'), 403);
  });

  it('says why to a removed file that is asked for again', async () => {
    const body = JSON.stringify({ deletedAt: null });
    await expectRefusal(await request('PATCH', `attachments/${mine.file}`, body), 400);
  });

  it.each([
    'POST notes',
    'POST notes/batch',
    `PATCH notes/${id}`,
    'POST board-columns',
    'POST tags',
    `PUT reminders/${id}`,
    `PUT note-shares/${id}`,
    'POST vault/notes',
    `PATCH vault/notes/${id}`,
    'POST attachments',
    `POST note-history/${id}/captures`,
    `PATCH note-tags/${id}`,
  ])('says why to a malformed %s', async (route) => {
    const [method = '', path = ''] = route.split(' ');
    // Wrong in every schema, also those whose fields are all optional.
    const body = JSON.stringify({ content: 1, id: 1 });
    await expectRefusal(await request(method, path, body), 400);
  });

  it.each([
    [`PATCH`, `board-columns/${id}`, { color: 'plaid' }],
    [`PATCH`, `tags/${id}`, { name: 1 }],
    [`PATCH`, `shared-notes/${id}`, { isPinned: 1 }],
    [`PATCH`, `attachments/${id}`, { name: '' }],
    [`POST`, `shares/${token('n')}/accept`, { isPinned: 1 }],
  ] as Request[])('says why to %s %s with a value that will not do', async (...each) => {
    await expectRefusal(await send(each), 400);
  });

  it.each([
    'PATCH notes/nonsense',
    'DELETE notes/nonsense',
    `PATCH board-columns/${'x'.repeat(65)}`,
    `DELETE board-columns/${'x'.repeat(65)}`,
    'PATCH tags/nonsense',
    'DELETE tags/nonsense',
    'PATCH note-tags/nonsense',
    'PUT reminders/nonsense',
    'DELETE reminders/nonsense',
    'PUT note-shares/nonsense',
    'DELETE note-shares/nonsense',
    'PATCH shared-notes/nonsense',
    'DELETE shared-notes/nonsense',
    'POST shares/nonsense/accept',
    'PATCH vault/notes/nonsense',
    'DELETE vault/notes/nonsense',
    'PATCH attachments/nonsense',
    'PUT attachments/nonsense/content',
    'POST note-history/nonsense/captures',
  ])('says why to %s, which is no valid id', async (route) => {
    const [method = '', path = ''] = route.split(' ');
    await expectRefusal(await request(method, path, method === 'DELETE' ? undefined : '{}'), 400);
  });

  it.each([...missing, ...conflicts, ...done])(
    'marks its answer to %s %s from someone signed out, who can sign in again',
    async (...each) => {
      await expectRefusal(await send(each, ''), 401);
    },
  );

  describe('to a file', () => {
    const upload = (fileId: string, body: string | undefined, size?: number) =>
      request('PUT', `attachments/${fileId}/content`, body, {
        'Content-Type': 'application/octet-stream',
        ...(size !== undefined && { 'Content-Length': String(size) }),
      });

    it('says so when the account has no room left for it', async () => {
      const body = JSON.stringify(file(mine.large, mine.note, 2 * 1024 * 1024));
      const response = await request('POST', 'attachments', body);
      expect(await response.clone().json()).toEqual({
        error: 'Your attachment storage on this server is full',
      });
      await expectRefusal(response, 413);
    });

    it('says why when it announces another size than its row, or too much', async () => {
      await expectRefusal(await upload(mine.file, 'four', 5), 413);
      await expectRefusal(await upload(mine.file, 'four', MAX_ATTACHMENT_BYTES + 1), 413);
    });

    it.each(['four and more', 'two'])('says why when %j is not its size', async (body) => {
      await expectRefusal(await upload(mine.file, body), 413);
    });

    it('says why when nothing came', async () => {
      await expectRefusal(await upload(mine.file, undefined), 400);
    });
  });

  it('says why to one that is too large', async () => {
    const body = JSON.stringify({ name: 'x'.repeat(limit) });
    await expectRefusal(await request('PATCH', `notes/${id}`, body), 413);
  });

  it.each(done)('names a transaction or none when %s %s is done', async (...each) => {
    const response = await send(each);
    expect(response.status).toBe(200);
    expect(response.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
    // A device takes an answer that names neither for something else's (`ownAnswer`).
    expect(await response.json()).toEqual({ txid: null });
  });

  it('gives no reason for a route it does not have, so a change waits for the update', async () => {
    const response = await request('POST', 'not-yet', '{}');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('404 Not Found');
  });

  it('gives no reason for a body that was cut off on the way, which says nothing of the change', async () => {
    const response = await request('PATCH', `notes/${id}`, '{"isPinned":tr');
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Malformed JSON in request body');
  });
});
