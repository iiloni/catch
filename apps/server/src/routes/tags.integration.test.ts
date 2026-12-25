// Goes with the change in `tags.ts` that answers `{ txid: null }` when a request leaves a note's
// tags as they are. Not for merging until the app keeps an edit answered so
// (`e2e/lostAnswer.spec.ts`).
//
//   ./scripts/dev.sh test --integration

import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../context';
import type { Db } from '../db/client';
import { migrationsFolder } from '../db/migrations';
import * as schema from '../db/schema';
import { notesRoutes } from './notes';
import { shareLinkRoutes } from './sharing';
import { noteTagRoutes } from './tags';

const fixture = vi.hoisted(() => ({ db: null as Db | null }));
vi.mock('../db/client', async (original) => {
  const module = await original<typeof import('../db/client')>();
  return {
    ...module,
    get db() {
      return fixture.db ?? module.db;
    },
  };
});

const serverUrl = process.env.BACKUP_TEST_DATABASE_URL ?? '';
const id = (last: string) => `0199a0a0-0000-7000-8000-00000000000${last}`;
const NOTE = id('a');
const [WORK, PROJECTS, IDEAS] = [id('1'), id('2'), id('3')] as const;
const TOKEN = 'a'.repeat(43);

describe.skipIf(!serverUrl)('a request to change a note’s tags', () => {
  const name = `catch_tags_${randomBytes(6).toString('hex')}`;
  let admin: postgres.Sql;
  let connection: postgres.Sql;
  let database: Db;
  let app: Hono<AppEnv>;

  beforeAll(async () => {
    admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    connection = postgres(url.toString(), { max: 5, onnotice: () => {} });
    database = drizzle(connection, { schema, casing: 'snake_case' });
    fixture.db = database;
    await migrate(database, { migrationsFolder });
    await database.insert(schema.user).values([
      { id: 'owner', name: 'Owner', email: 'owner@example.com' },
      { id: 'reader', name: 'Reader', email: 'reader@example.com' },
    ]);
    const users = await database.select().from(schema.user);
    app = new Hono<AppEnv>()
      .use(async (c, next) => {
        c.set('user', users.find((user) => user.id === (c.req.header('Test-User') ?? 'owner'))!);
        await next();
      })
      .route('/shares', shareLinkRoutes)
      .route('/notes', notesRoutes)
      .route('/note-tags', noteTagRoutes);
  }, 30_000);

  afterAll(async () => {
    fixture.db = null;
    await connection?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  });

  beforeEach(async () => {
    await database.delete(schema.notes);
    await database.delete(schema.tags);
    const tag = { userId: 'owner', parentId: null, color: null, icon: null };
    await database.insert(schema.tags).values([
      { ...tag, id: WORK, name: 'Work', color: 'blue' },
      { ...tag, id: PROJECTS, name: 'Projects', parentId: WORK },
      { ...tag, id: IDEAS, name: 'Ideas' },
    ]);
    await database
      .insert(schema.notes)
      .values({ id: NOTE, userId: 'owner', content: [], searchText: '', position: 'a0' });
  });

  const patch = async (path: string, body: object) => {
    const response = await app.request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { txid: number | null }).txid;
  };
  const setTags = (body: object) => patch(`/note-tags/${NOTE}`, body);
  const assigned = async () => {
    const [row] = await database.select().from(schema.noteTags);
    return row && { primary: row.primaryTagId, secondary: row.secondaryTagIds };
  };
  const color = async () => (await database.select().from(schema.notes))[0]?.color;

  it('names its transaction when it changes them, and none when they stay the same', async () => {
    const changes: [body: object, changed: boolean][] = [
      [{ primaryTagId: WORK }, true],
      [{ primaryTagId: WORK }, false],
      [{ secondaryTagIds: [IDEAS] }, true],
      [{ secondaryTagIds: [IDEAS, IDEAS] }, false],
      // A parent beside its child is left out, so this adds only the child.
      [{ secondaryTagIds: [WORK, PROJECTS, IDEAS] }, true],
      [{ secondaryTagIds: [PROJECTS, IDEAS] }, false],
      [{ primaryTagId: null }, true],
      [{ primaryTagId: null }, false],
      [{ primaryTagId: null, secondaryTagIds: [IDEAS] }, true],
    ];
    for (const [body, changed] of changes)
      expect([body, await setTags(body)]).toEqual([body, changed ? expect.any(Number) : null]);
    expect(await assigned()).toEqual({ primary: null, secondary: [IDEAS] });
  });

  it('counts the first row of a note as a change, even an empty one', async () => {
    expect(await setTags({ primaryTagId: null })).toEqual(expect.any(Number));
    expect(await assigned()).toEqual({ primary: null, secondary: [] });
  });

  it('changes nothing after the note’s color took the main tag off', async () => {
    await setTags({ primaryTagId: WORK, secondaryTagIds: [IDEAS] });
    await patch(`/notes/${NOTE}`, { color: 'green' });
    expect(await assigned()).toEqual({ primary: null, secondary: [IDEAS] });
    expect(await setTags({ primaryTagId: null })).toBeNull();
    expect(await color()).toBe('green');
  });

  it('still resets the color and brings readers up to date when the main tag stays', async () => {
    await setTags({ primaryTagId: WORK });
    await database
      .insert(schema.noteShares)
      .values({ noteId: NOTE, userId: 'owner', token: TOKEN });
    const accepted = await app.request(`/shares/${TOKEN}/accept`, {
      method: 'POST',
      headers: { 'Test-User': 'reader' },
    });
    expect(accepted.status).toBe(200);
    await database.update(schema.notes).set({ color: 'green' }).where(eq(schema.notes.id, NOTE));
    await database.update(schema.sharedNotes).set({ color: 'green' });

    expect(await setTags({ primaryTagId: WORK })).toBeNull();
    expect(await color()).toBe('default');
    expect((await database.select().from(schema.sharedNotes))[0]?.color).toBe('blue');
  });
});
