import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/client';
import { connect } from '../db/connect';
import { migrationsFolder } from '../db/migrations';
import * as schema from '../db/schema';
import { notifyUser } from '../push';
import { startReminderSchedule } from './scheduler';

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
vi.mock('../push', () => ({ notifyUser: vi.fn(), forgetVapidKeys: vi.fn() }));

const serverUrl = process.env.BACKUP_TEST_DATABASE_URL ?? '';
const FERNS = '0199a0a0-0000-7000-8000-00000000000a';
const OVEN = '0199a0a0-0000-7000-8000-00000000000b';

describe.skipIf(!serverUrl)('a reminder that is due as the server stops', () => {
  const name = `catch_reminders_${randomBytes(6).toString('hex')}`;
  let admin: postgres.Sql;
  let connection: postgres.Sql;
  let database: Db;

  beforeAll(async () => {
    admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    connection = connect(url.toString(), { max: 5, onnotice: () => {} });
    database = drizzle(connection, { schema, casing: 'snake_case' });
    fixture.db = database;
    await migrate(database, { migrationsFolder });
    await database
      .insert(schema.user)
      .values({ id: 'owner', name: 'Owner', email: 'owner@example.com' });
  }, 60_000);

  afterAll(async () => {
    await connection?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  }, 60_000);

  /** Notes with a one-time reminder, a minute or two late. The first listed is due first. */
  beforeEach(async () => {
    vi.mocked(notifyUser).mockReset().mockResolvedValue(1);
    await database.delete(schema.reminders);
    await database.delete(schema.notes);
    for (const [index, id] of [FERNS, OVEN].entries()) {
      const at = new Date(Date.now() - (2 - index) * 60_000);
      const wallClock = at.toISOString().slice(0, 16);
      await database
        .insert(schema.notes)
        .values({ id, userId: 'owner', content: [], searchText: 'Text', position: `a${index}` });
      await database.insert(schema.reminders).values({
        noteId: id,
        userId: 'owner',
        kind: 'time',
        startsAt: wallClock,
        timeZone: 'UTC',
        floating: false,
        nextAt: wallClock,
        fireAt: at,
      });
    }
  }, 60_000);

  const rung = () =>
    vi
      .mocked(notifyUser)
      .mock.calls.map(([, message]) =>
        message.type === 'reminder' ? message.noteId : message.type,
      );
  const isDue = async (id: string) => {
    const [row] = await database
      .select({ fireAt: schema.reminders.fireAt })
      .from(schema.reminders)
      .where(eq(schema.reminders.noteId, id));
    return row?.fireAt !== null;
  };

  it('rings once: before the stop when it was moved on, or else at the next start', async () => {
    let arrive = () => {};
    vi.mocked(notifyUser).mockImplementationOnce(
      () => new Promise((resolve) => (arrive = () => resolve(1))),
    );
    const schedule = startReminderSchedule();
    await vi.waitFor(() => expect(rung()).toEqual([FERNS]));
    const stopped = vi.fn();
    const stopping = schedule.stop().then(stopped);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).not.toHaveBeenCalled();
    arrive();
    await stopping;
    expect(rung()).toEqual([FERNS]);
    expect(await isDue(FERNS)).toBe(false);
    expect(await isDue(OVEN)).toBe(true);

    const next = startReminderSchedule();
    await vi.waitFor(() => expect(rung()).toEqual([FERNS, OVEN]));
    await next.stop();
    expect(await isDue(OVEN)).toBe(false);
    expect(rung()).toEqual([FERNS, OVEN]);
  }, 30_000);
});
