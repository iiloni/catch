import { randomBytes } from 'node:crypto';
import { txidResponseSchema } from '@catch/shared';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../context';
import type { Db } from '../db/client';
import { connect } from '../db/connect';
import { migrationsFolder } from '../db/migrations';
import * as schema from '../db/schema';
import { boardColumnRoutes } from './boardColumns';
import { notesRoutes } from './notes';
import { reminderRoutes } from './reminders';
import { shareLinkRoutes } from './sharing';
import { noteTagRoutes, tagRoutes } from './tags';
import { vaultRoutes } from './vault';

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
const [NOTE, SEALED, ORIGIN, OTHER_ORIGIN] = [id('a'), id('b'), id('c'), id('d')] as const;
const [WORK, PROJECTS, IDEAS] = [id('1'), id('2'), id('3')] as const;
const TOKEN = 'a'.repeat(43);
const VAULT = { salt: 'AAAA', iterations: 600_000, passwordKey: 'AAAA', recoveryKey: 'AAAA' };
const paragraph = (text: string) => [{ type: 'paragraph', content: text }];
const [FIRST, SECOND, THIRD] = [id('7'), id('8'), id('9')] as const;
const history = (operationId: string, originId: string = ORIGIN) => ({ operationId, originId });

// A device sends a change again when the answer to it was lost. The server then names the
// transaction that made it, by which the device knows when it streams (ADR 0007).
describe.skipIf(!serverUrl)('a change that is sent again', { timeout: 30_000 }, () => {
  const name = `catch_replays_${randomBytes(6).toString('hex')}`;
  let admin: postgres.Sql;
  let connection: postgres.Sql;
  let database: Db;
  let app: Hono<AppEnv>;

  beforeAll(async () => {
    admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    connection = connect(url.toString(), { max: 5, onnotice: () => {} });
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
      .route('/vault', vaultRoutes)
      .route('/tags', tagRoutes)
      .route('/board-columns', boardColumnRoutes)
      .route('/reminders', reminderRoutes)
      .route('/note-tags', noteTagRoutes);
  }, 60_000);

  afterAll(async () => {
    fixture.db = null;
    await connection?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    for (const table of [schema.reminders, schema.noteHistory, schema.notes, schema.vaults])
      await database.delete(table);
    await database.delete(schema.tags);
    await database.delete(schema.boardColumns);
    const tag = { userId: 'owner', parentId: null, color: null, icon: null };
    await database.insert(schema.tags).values([
      { ...tag, id: WORK, name: 'Work', color: 'blue' },
      { ...tag, id: PROJECTS, name: 'Projects', parentId: WORK },
      { ...tag, id: IDEAS, name: 'Ideas' },
    ]);
    await database
      .insert(schema.notes)
      .values({ id: NOTE, userId: 'owner', content: [], searchText: '', position: 'a0' });
  }, 60_000);

  const send = async (method: string, path: string, body: object) => {
    const response = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true);
    return txidResponseSchema.strict().parse(await response.json());
  };
  /** Sends it, and has it make the change. */
  const change = async (method: string, path: string, body: object) => {
    const answer = await send(method, path, body);
    expect(answer).toEqual({ txid: expect.any(Number) });
    return answer.txid;
  };

  it('names the transaction of an edit, also once the note was changed again', async () => {
    const edit = { content: paragraph('Mine'), history: history(FIRST) };
    const made = await change('PATCH', `/notes/${NOTE}`, edit);
    expect(await send('PATCH', `/notes/${NOTE}`, edit)).toEqual({ txid: null, appliedTxid: made });

    await change('PATCH', `/notes/${NOTE}`, { isPinned: true });
    const theirs = { content: paragraph('Theirs'), history: history(SECOND, OTHER_ORIGIN) };
    await change('PATCH', `/notes/${NOTE}`, theirs);
    expect(await send('PATCH', `/notes/${NOTE}`, edit)).toEqual({ txid: null, appliedTxid: made });
    const [note] = await database.select().from(schema.notes);
    expect(note?.content).toEqual(paragraph('Theirs'));
  });

  it('does so for a vault note', async () => {
    await change('POST', '/vault', VAULT);
    const note = { id: SEALED, data: 'AAAA', history: history(FIRST) };
    const created = await change('POST', '/vault/notes', note);
    expect(await send('POST', '/vault/notes', note)).toEqual({ txid: null, appliedTxid: created });

    const edit = { data: 'BBBB', history: history(SECOND) };
    const made = await change('PATCH', `/vault/notes/${SEALED}`, edit);
    await change('PATCH', `/vault/notes/${SEALED}`, {
      data: 'CCCC',
      history: history(THIRD, OTHER_ORIGIN),
    });
    expect(await send('PATCH', `/vault/notes/${SEALED}`, edit)).toEqual({
      txid: null,
      appliedTxid: made,
    });
  });

  it('names none for an edit from before the last one of its page', async () => {
    const edit = { content: paragraph('One'), history: history(FIRST) };
    await change('PATCH', `/notes/${NOTE}`, edit);
    await change('PATCH', `/notes/${NOTE}`, {
      content: paragraph('Two'),
      history: history(SECOND),
    });
    expect(await send('PATCH', `/notes/${NOTE}`, edit)).toEqual({ txid: null });
  });

  it('names the one that made a row, or changed it since', async () => {
    const note = (noteId: string) => ({ id: noteId, content: paragraph('New') });
    const one = await change('POST', '/notes', note(FIRST));
    expect(await send('POST', '/notes', note(FIRST))).toEqual({ txid: null, appliedTxid: one });

    const batch = { notes: [note(SECOND), note(THIRD)] };
    const both = await change('POST', '/notes/batch', batch);
    await change('PATCH', `/notes/${SECOND}`, { isPinned: true });
    expect(await send('POST', '/notes/batch', batch)).toEqual({ txid: null, appliedTxid: both });

    const tag = { id: id('4'), name: 'Kitchen', parentId: null, icon: null, color: null };
    const tagged = await change('POST', '/tags', tag);
    expect(await send('POST', '/tags', tag)).toEqual({ txid: null, appliedTxid: tagged });
    const renamed = await change('PATCH', `/tags/${tag.id}`, { name: 'Pantry' });
    expect(await send('POST', '/tags', tag)).toEqual({ txid: null, appliedTxid: renamed });

    const column = { id: 'later', name: 'Later', color: 'teal', position: 'a0' };
    const added = await change('POST', '/board-columns', column);
    expect(await send('POST', '/board-columns', column)).toEqual({
      txid: null,
      appliedTxid: added,
    });
  });

  it('names the one that set a reminder', async () => {
    const reminder = {
      kind: 'time',
      startsAt: '2037-01-01T08:00',
      timeZone: 'UTC',
      floating: false,
      recurrence: null,
      snoozedUntil: null,
    };
    const set = await change('PUT', `/reminders/${NOTE}`, reminder);
    expect(await send('PUT', `/reminders/${NOTE}`, reminder)).toEqual({
      txid: null,
      appliedTxid: set,
    });
  });

  it('names no change of the time zone, which no device hears of', async () => {
    const reminder = {
      kind: 'time',
      startsAt: '2037-01-01T08:00',
      timeZone: 'UTC',
      floating: true,
      recurrence: null,
      snoozedUntil: null,
    };
    const move = (timeZone: string) =>
      app.request('/reminders/time-zone', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeZone, changed: true }),
      });
    await database.delete(schema.reminderSettings);
    await move('Europe/Rome');
    const set = await change('PUT', `/reminders/${NOTE}`, reminder);
    expect(await send('PUT', `/reminders/${NOTE}`, reminder)).toEqual({
      txid: null,
      appliedTxid: set,
    });
    await move('Asia/Tokyo');
    expect(await send('PUT', `/reminders/${NOTE}`, reminder)).toEqual({ txid: null });
    // Nor does it once the settings were saved again.
    await app.request('/reminders/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snoozeMinutes: 20, timeZone: 'Asia/Tokyo' }),
    });
    expect(await send('PUT', `/reminders/${NOTE}`, reminder)).toEqual({ txid: null });
    // One that does not follow the user is not touched.
    const fixed = { ...reminder, floating: false };
    const again = await change('PUT', `/reminders/${NOTE}`, fixed);
    await move('Europe/Rome');
    expect(await send('PUT', `/reminders/${NOTE}`, fixed)).toEqual({
      txid: null,
      appliedTxid: again,
    });
  });

  it('names no change that left the row as it was', async () => {
    const note = { id: FIRST, content: paragraph('New'), position: 'a1' };
    const made = await change('POST', '/notes', note);
    await change('PATCH', `/note-tags/${FIRST}`, { primaryTagId: WORK });
    await change('PATCH', `/notes/${FIRST}`, { position: 'a1', hiddenLinks: [] });
    await change('PATCH', `/notes/${FIRST}`, { galleryPreviewUrl: null });
    expect(await send('POST', '/notes', note)).toEqual({ txid: null, appliedTxid: made });
    const moved = await change('PATCH', `/notes/${FIRST}`, { position: 'a2' });
    expect(await send('POST', '/notes', note)).toEqual({ txid: null, appliedTxid: moved });

    const tag = { id: id('4'), name: 'Kitchen', parentId: null, icon: null, color: null };
    const tagged = await change('POST', '/tags', tag);
    await change('PATCH', `/tags/${tag.id}`, { name: 'Kitchen', color: null });
    expect(await send('POST', '/tags', tag)).toEqual({ txid: null, appliedTxid: tagged });

    const column = { id: 'later', name: 'Later', color: 'teal', position: 'a0' };
    const added = await change('POST', '/board-columns', column);
    await change('PATCH', '/board-columns/later', { name: 'Later', position: 'a0' });
    expect(await send('POST', '/board-columns', column)).toEqual({
      txid: null,
      appliedTxid: added,
    });
    const gone = await app.request('/board-columns/none', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Later' }),
    });
    expect(gone.status).toBe(404);
  });

  describe('to a note’s tags', () => {
    const setTags = (body: object) => send('PATCH', `/note-tags/${NOTE}`, body);
    const assigned = async () => {
      const [row] = await database.select().from(schema.noteTags);
      return row && { primary: row.primaryTagId, secondary: row.secondaryTagIds };
    };
    const color = async () => (await database.select().from(schema.notes))[0]?.color;

    it('names the one that set them, and a transaction of its own as before', async () => {
      const changes: [body: object, changed: boolean][] = [
        [{ primaryTagId: WORK }, true],
        [{ primaryTagId: WORK }, false],
        [{ secondaryTagIds: [IDEAS] }, true],
        [{ secondaryTagIds: [IDEAS, IDEAS] }, false],
        // A parent beside its child is left out, so this adds only the child.
        [{ secondaryTagIds: [WORK, PROJECTS, IDEAS] }, true],
        [{ secondaryTagIds: [PROJECTS, IDEAS] }, false],
        [{ secondaryTagIds: [PROJECTS, IDEAS] }, false],
        [{ primaryTagId: null }, true],
        [{ primaryTagId: null }, false],
        [{ primaryTagId: null, secondaryTagIds: [IDEAS] }, true],
      ];
      let last: number | null = null;
      for (const [body, changed] of changes) {
        const answer = await setTags(body);
        expect([body, answer]).toEqual([
          body,
          { txid: expect.any(Number), ...(!changed && { appliedTxid: last }) },
        ]);
        if (changed) last = answer.txid;
      }
      expect(await assigned()).toEqual({ primary: null, secondary: [IDEAS] });
    });

    it('counts the first row of a note as a change, even an empty one', async () => {
      expect(await setTags({ primaryTagId: null })).toEqual({ txid: expect.any(Number) });
      expect(await assigned()).toEqual({ primary: null, secondary: [] });
    });

    it('names the note’s color once that took the main tag off, and no color after it', async () => {
      await setTags({ primaryTagId: WORK, secondaryTagIds: [IDEAS] });
      const taken = await change('PATCH', `/notes/${NOTE}`, { color: 'green' });
      await change('PATCH', `/notes/${NOTE}`, { color: 'red' });
      expect(await assigned()).toEqual({ primary: null, secondary: [IDEAS] });
      expect(await setTags({ primaryTagId: null })).toMatchObject({ appliedTxid: taken });
      expect(await color()).toBe('red');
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

      expect(await setTags({ primaryTagId: WORK })).toHaveProperty('appliedTxid');
      expect(await color()).toBe('default');
      expect((await database.select().from(schema.sharedNotes))[0]?.color).toBe('blue');
    });
  });

  // The app gives up a request that gets no answer and sends it again, so the first copy can arrive
  // after a newer change. It does so only with these two (`signalFor` in the app's `collections.ts`):
  // the late copy of a request without an operation id would undo that newer change.
  describe('and whose first copy arrives after a newer one', () => {
    it('leaves the newer text of a note', async () => {
      const edit = (text: string, operationId: string) =>
        send('PATCH', `/notes/${NOTE}`, {
          content: paragraph(text),
          history: history(operationId),
        });
      await edit('Old', FIRST);
      await edit('New', SECOND);
      expect(await edit('Old', FIRST)).toEqual({ txid: null });
      const [note] = await database.select().from(schema.notes);
      expect(note?.content).toEqual(paragraph('New'));
      expect(note?.searchText).toBe('New');
    });

    it('leaves the newer state of a vault note', async () => {
      await send('POST', '/vault', VAULT);
      await send('POST', '/vault/notes', { id: SEALED, data: 'AAAA', history: history(id('6')) });
      const edit = (data: string, operationId: string) =>
        send('PATCH', `/vault/notes/${SEALED}`, { data, history: history(operationId) });
      await edit('BBBB', FIRST);
      await edit('CCCC', SECOND);
      expect(await edit('BBBB', FIRST)).toEqual({ txid: null });
      const [note] = await database.select().from(schema.vaultNotes);
      expect(note?.data).toBe('CCCC');
    });

    it('leaves a newer edit from another tab', async () => {
      const edit = (text: string, operationId: string, originId: string) =>
        send('PATCH', `/notes/${NOTE}`, {
          content: paragraph(text),
          history: history(operationId, originId),
        });
      await edit('Old', FIRST, ORIGIN);
      await edit('New', SECOND, OTHER_ORIGIN);
      await edit('Old', FIRST, ORIGIN);
      const [note] = await database.select().from(schema.notes);
      expect(note?.content).toEqual(paragraph('New'));
    });
  });

  it('names the same one after its row was frozen', async () => {
    const edit = { content: paragraph('Mine'), history: history(FIRST) };
    const made = await change('PATCH', `/notes/${NOTE}`, edit);
    await database.execute(sql`VACUUM (FREEZE) history_origins`);
    await database.execute(sql`VACUUM FULL history_origins`);
    expect(await send('PATCH', `/notes/${NOTE}`, edit)).toEqual({ txid: null, appliedTxid: made });
  });
});
