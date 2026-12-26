import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@catch/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from './app';
import { migrationsFolder } from './db/migrations';

const signUpResponse = z.object({ user: z.object({ id: z.string() }) });
const serverUrl = process.env.BACKUP_TEST_DATABASE_URL ?? '';

// Runs inside the worktree's stack, on an empty database that it makes and drops.
describe.skipIf(!serverUrl)('sign-in and sessions against Postgres', { timeout: 30_000 }, () => {
  const database = `catch_auth_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;

  const request = (path: string, method = 'GET', body?: unknown, headers: HeadersInit = {}) =>
    app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function account() {
    const email = `${randomUUID()}@example.com`;
    const response = await request('auth/sign-up/email', 'POST', {
      name: '',
      email,
      password: 'password123',
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return {
      id: signUpResponse.parse(await response.json()).user.id,
      email,
      token: response.headers.get('set-auth-token')!,
      cookie: response.headers.get('set-cookie')!.split(';')[0]!,
    };
  }

  beforeAll(async () => {
    control = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await control.unsafe(`CREATE DATABASE "${database}"`);
    const url = new URL(serverUrl);
    url.pathname = `/${database}`;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    const client = await import('./db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('./app')).createApp();
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    await control?.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await control?.end();
    vi.unstubAllEnvs();
  });

  it('answers only for the token a request carries, never for the browser’s cookie', async () => {
    const other = await account();
    const own = await account();
    const ask = async (path: string, authorization?: string) => {
      const response = await request(path, 'GET', undefined, {
        Cookie: other.cookie,
        ...(authorization === undefined ? {} : { Authorization: authorization }),
      });
      return { status: response.status, body: await response.text() };
    };
    const [value] = own.token.split('.');
    // None, an empty one, and one this server did not sign.
    for (const authorization of [undefined, 'Bearer ', `Bearer ${value}.forged`]) {
      expect((await ask('reminders/settings', authorization)).status).toBe(401);
      expect((await ask('auth/get-session', authorization)).body).toBe('null');
    }
    expect((await ask('reminders/settings', `Bearer ${own.token}`)).status).toBe(200);
    expect((await ask('auth/get-session', `Bearer ${own.token}`)).body).toContain(own.id);
  });

  it('signs out the account of the token, and nobody without one', async () => {
    const other = await account();
    const own = await account();
    const left = (id: string) => sql`SELECT id FROM session WHERE user_id=${id}`;
    await request('auth/sign-out', 'POST', {}, { Cookie: other.cookie });
    expect(await left(other.id)).toHaveLength(1);
    await request('auth/sign-out', 'POST', {}, { Cookie: other.cookie, ...bearer(own.token) });
    expect(await left(other.id)).toHaveLength(1);
    expect(await left(own.id)).toHaveLength(0);
  });
});
