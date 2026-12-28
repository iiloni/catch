import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@catch/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppType } from '../app';
import { connect } from '../db/connect';
import { migrationsFolder } from '../db/migrations';
import { notes } from '../db/schema';

const base = process.env.CATCH_TEST_POSTGRES;

// A query that was lost must not look like one that found nothing. The server would answer that a note
// or a file is not there, and a device drops the change it refuses with that (`classifyWriteError`).
describe.skipIf(!base)('a write, when all connections are reset before one of its queries', () => {
  const name = `catch_lost_queries_${randomUUID().replaceAll('-', '')}`;
  const open = new Set<Socket>();
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let files = '';
  let token = '';
  /** How many more queries go out before the reset. There is none to come while it is null. */
  let left: number | null = null;

  /** Goes on where the `postgres` package still takes them for open, and gives them queries. */
  const reset = () =>
    new Promise<void>((resolve) => {
      const all = [...open].filter((socket) => !socket.destroyed);
      all.at(-1)!.once('error', () => resolve());
      const lost = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      for (const socket of all) socket.destroy(lost);
    });
  async function beforeQuery() {
    if (left === null || left-- > 0) return;
    left = null;
    // Others ask a moment later, on each connection. As one was opened again for them, the package
    // answered what it had been given before with nothing.
    setTimeout(() => {
      for (let each = 0; each < 10; each++) sql`SELECT 1`.catch(() => {});
    }, 50);
    await reset();
  }
  /** What Drizzle uses of a client or a transaction, with a stop before each query. */
  const stopping = <Client extends postgres.Sql | postgres.TransactionSql>(client: Client) => {
    const unsafe = (...args: Parameters<postgres.Sql['unsafe']>) => ({
      // biome-ignore lint/suspicious/noThenProperty: it stands in for the package's own query.
      then: (...on: Parameters<Promise<unknown>['then']>) =>
        beforeQuery()
          .then(() => client.unsafe(...args))
          .then(...on),
      values: () => beforeQuery().then(() => client.unsafe(...args).values()),
    });
    const begin = (run: (tx: unknown) => unknown) =>
      beforeQuery().then(() => (client as postgres.Sql).begin((tx) => run(stopping(tx))));
    return { unsafe, begin, options: (client as postgres.Sql).options } as unknown as Client;
  };

  const request = (method: string, path: string, body: string) =>
    app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body,
    });
  const taken = async (method: string, path: string, body: string) => {
    const response = await request(method, path, body);
    expect(response.ok, `${method} ${path}: ${await response.clone().text()}`).toBe(true);
    return response;
  };

  beforeAll(async () => {
    const connectSocket = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args) {
      open.add(this);
      this.once('close', () => open.delete(this));
      return Reflect.apply(connectSocket, this, args) as Socket;
    });
    control = connect(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    // Its connection is not one of the server's.
    open.clear();
    files = await mkdtemp(join(tmpdir(), 'catch-lost-queries-'));
    const url = new URL(base!);
    url.pathname = name;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    vi.stubEnv('AUTH_RATE_LIMIT', 'false');
    vi.stubEnv('LINK_PREVIEWS', 'false');
    vi.stubEnv('ATTACHMENTS_DIR', files);
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    const { session } = client.db as unknown as { session: { client: postgres.Sql } };
    session.client = stopping(session.client);
    app = (await import('../app')).createApp();
    const account = { name: 'Ada', email: 'ada@example.com', password: 'made-up-password' };
    const signedUp = await taken('POST', 'auth/sign-up/email', JSON.stringify(account));
    token = signedUp.headers.get('set-auth-token')!;
    // Each 500 is logged with where it came from.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await sql?.end({ timeout: 5 });
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
    if (files) await rm(files, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);

  const note = () => ({ id: uuidv7(), content: [], position: 'a0' });
  const addNote = async () => {
    const added = note();
    await taken('POST', 'notes', JSON.stringify(added));
    return added.id;
  };
  const file = (noteId: string) => ({
    id: uuidv7(),
    noteId,
    name: 'a.txt',
    mimeType: 'text/plain',
    size: 4,
    kind: 'file',
    sourceId: null,
    createdAt: new Date(),
  });
  const content = [{ type: 'paragraph', content: 'Made up' }];

  it.each<[string, () => Promise<[method: string, path: string, body: string]>]>([
    ['a new note', async () => ['POST', 'notes', JSON.stringify(note())]],
    [
      'an edit',
      async () => ['PATCH', `notes/${await addNote()}`, JSON.stringify({ content, color: 'teal' })],
    ],
    ['a new file', async () => ['POST', 'attachments', JSON.stringify(file(await addNote()))]],
    [
      "a file's content",
      async () => {
        const added = file(await addNote());
        await taken('POST', 'attachments', JSON.stringify(added));
        return ['PUT', `attachments/${added.id}/content`, 'text'];
      },
    ],
  ])(
    'takes %s, or has the device send it again',
    async (_, prepare) => {
      const answers: number[] = [];
      for (let query = 0; ; query++) {
        const [method, path, body] = await prepare();
        left = query;
        const { status } = await request(method, path, body);
        // It has fewer queries than that.
        if (left !== null) break;
        answers.push(status);
        if (status >= 500) await taken(method, path, body);
      }
      left = null;
      // Who asks, and at least one query more.
      expect(answers.length).toBeGreaterThan(2);
      // What was asked in a transaction that had begun fails with it. Anything else is asked again.
      expect(answers.filter((status) => ![200, 201, 500].includes(status))).toEqual([]);
      expect(answers.slice(0, 2)).not.toContain(500);
    },
    60_000,
  );

  it('keeps nothing of a transaction that fails, though its start was to be lost', async () => {
    const { db } = await import('../db/client');
    const [ada] = await sql<[{ id: string }]>`SELECT id FROM "user"`;
    const added = note();
    left = 0;
    // With its `begin` answered but never sent, each query would be saved by itself.
    const failing = db.transaction(async (tx) => {
      await tx.insert(notes).values({ ...added, userId: ada.id });
      throw new Error('refused');
    });
    await expect(failing).rejects.toThrow('refused');
    expect(left).toBeNull();
    expect(await sql`SELECT FROM notes WHERE id = ${added.id}`).toHaveLength(0);
  });
});
