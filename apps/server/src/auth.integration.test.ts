import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  resetUserPasswordResponseSchema,
} from '@catch/shared';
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
  let admin: Awaited<ReturnType<typeof account>>;

  const request = (
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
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
    // The first account on a server is its admin.
    admin = await account();
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    await control?.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await control?.end();
    vi.unstubAllEnvs();
  }, 60_000);

  it('writes the columns of a new account and a fetched preview in transactions', async () => {
    // `walNudge.ts` covers no other write.
    const begin = vi.spyOn(sql, 'begin');
    try {
      const { id } = await account();
      expect(begin).toHaveBeenCalledOnce();
      expect(await sql`SELECT id FROM board_columns WHERE user_id = ${id}`).toHaveLength(3);
      const url = 'http://127.0.0.1/';
      await sql`INSERT INTO link_previews (user_id, url) VALUES (${id}, ${url})`;
      const { fetchPreviewsNow } = await import('./linkPreviews');
      await fetchPreviewsNow(id, [url]);
      expect(begin).toHaveBeenCalledTimes(2);
      const [preview] = await sql`SELECT status FROM link_previews WHERE user_id = ${id}`;
      expect(preview?.status).toBe('failed');
    } finally {
      begin.mockRestore();
    }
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
    // What a device asks when something in front of the server took the mark off a 401.
    const session = await request('auth/get-session', 'GET', undefined, bearer(own.token));
    expect([session.status, await session.json()]).toEqual([200, null]);
  });

  describe('while a password is replaced', () => {
    /** An account that is about to sign in or change its password, and what is left of it. */
    async function target() {
      const user = await account();
      const reset = async () => {
        const response = await request(
          `admin/users/${user.id}/reset-password`,
          'POST',
          undefined,
          bearer(admin.token),
        );
        expect(response.status).toBe(200);
        return resetUserPasswordResponseSchema.parse(await response.json()).temporaryPassword;
      };
      const signIn = (password: string) =>
        request('auth/sign-in/email', 'POST', { email: user.email, password });
      const change = () =>
        request(
          'auth/change-password',
          'POST',
          {
            currentPassword: 'password123',
            newPassword: 'new-password',
            revokeOtherSessions: true,
          },
          bearer(user.token),
        );
      const sessions = () => sql`SELECT id FROM session WHERE user_id=${user.id}`;
      return { user, reset, signIn, change, sessions };
    }

    /** Resets once the password that was typed has been found to be right. */
    async function resetWhileVerifying(reset: () => Promise<string>, act: () => Promise<unknown>) {
      const { password } = await (await import('./auth')).auth.$context;
      const verify = password.verify;
      let temporary = '';
      const verifier = vi.spyOn(password, 'verify').mockImplementationOnce(async (input) => {
        const valid = await verify(input);
        expect(valid).toBe(true);
        temporary = await reset();
        return valid;
      });
      try {
        await act();
      } finally {
        verifier.mockRestore();
      }
      expect(temporary).not.toBe('');
      return temporary;
    }

    it('changes a password that nobody reset, ending the other sessions for a new one', async () => {
      const { user, signIn, change, sessions } = await target();
      expect((await signIn('password123')).status).toBe(200);
      const changed = await change();
      expect(changed.status, await changed.clone().text()).toBe(200);
      expect(await sessions()).toHaveLength(1);
      const renewed = bearer(changed.headers.get('set-auth-token')!);
      const settings = 'reminders/settings';
      expect((await request(settings, 'GET', undefined, renewed)).status).toBe(200);
      expect((await request(settings, 'GET', undefined, bearer(user.token))).status).toBe(401);
      expect((await signIn('password123')).status).toBe(401);
      expect((await signIn('new-password')).status).toBe(200);
    });

    it('ends a sign-in with the old password that came in during the change', async () => {
      const { signIn, change, sessions } = await target();
      const { internalAdapter } = await (await import('./auth')).auth.$context;
      const end = internalAdapter.deleteUserSessions;
      let late: Response | undefined;
      const ending = vi
        .spyOn(internalAdapter, 'deleteUserSessions')
        .mockImplementationOnce(async (userId) => {
          await end(userId);
          late = await signIn('password123');
        });
      try {
        expect((await change()).status).toBe(200);
      } finally {
        ending.mockRestore();
      }
      expect(late?.status).toBe(200);
      const signedIn = bearer(late!.headers.get('set-auth-token')!);
      expect((await request('reminders/settings', 'GET', undefined, signedIn)).status).toBe(401);
      expect(await sessions()).toHaveLength(1);
    });

    it('refuses a sign-in with the password that was replaced', async () => {
      const { reset, signIn, sessions } = await target();
      const temporary = await resetWhileVerifying(reset, async () => {
        const signedIn = await signIn('password123');
        expect(signedIn.status).toBe(401);
        expect(signedIn.headers.has('set-auth-token')).toBe(false);
        expect(signedIn.headers.has('set-cookie')).toBe(false);
      });
      expect(await sessions()).toHaveLength(0);
      expect((await signIn(temporary)).status).toBe(200);
    });

    it('keeps the reset when a password change was verifying the old one', async () => {
      const { reset, signIn, change, sessions } = await target();
      const temporary = await resetWhileVerifying(reset, async () => {
        const changed = await change();
        expect(changed.status).toBe(401);
        expect(changed.headers.has('set-auth-token')).toBe(false);
      });
      expect(await sessions()).toHaveLength(0);
      expect((await signIn('new-password')).status).toBe(401);
      expect((await signIn(temporary)).status).toBe(200);
    });

    it('leaves no session when the reset follows the change it was made for', async () => {
      const { reset, signIn, change, sessions } = await target();
      const { internalAdapter } = await (await import('./auth')).auth.$context;
      const update = internalAdapter.updateAccount;
      let temporary = '';
      const updating = vi
        .spyOn(internalAdapter, 'updateAccount')
        .mockImplementationOnce(async (id, data) => {
          const updated = await update(id, data);
          temporary = await reset();
          return updated;
        });
      try {
        const changed = await change();
        expect(changed.status).toBe(401);
        expect(changed.headers.has('set-auth-token')).toBe(false);
      } finally {
        updating.mockRestore();
      }
      expect(temporary).not.toBe('');
      expect(await sessions()).toHaveLength(0);
      expect((await signIn('new-password')).status).toBe(401);
      expect((await signIn(temporary)).status).toBe(200);
    });
  });
});
