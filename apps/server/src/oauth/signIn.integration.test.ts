import { randomUUID } from 'node:crypto';
import { connectedAppsSchema } from '@catch/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  origin,
  parseTokens,
  redirect,
  resource,
  startTestServer,
  type TestServer,
  testPostgres,
} from '../mcp/testServer';

const fetchClient = vi.hoisted(() => vi.fn());
vi.mock('./clients', async (original) => ({
  ...(await original<typeof import('./clients')>()),
  fetchClient,
}));

describe.skipIf(!testPostgres)('signing an app in', { timeout: 30_000 }, () => {
  let server: TestServer;
  let owner: Awaited<ReturnType<TestServer['account']>>;
  let other: typeof owner;

  beforeAll(async () => {
    server = await startTestServer();
    owner = await server.account();
    other = await server.account();
  }, 60_000);
  afterAll(() => server?.stop(), 60_000);
  beforeEach(() => server.restart());

  const grants = (userId: string) =>
    server.sql`SELECT id, name, access, last_used_at FROM mcp_grants WHERE user_id = ${userId}`;
  const apps = async (session: string) =>
    connectedAppsSchema.parse(
      await (
        await server.request('/api/connected-apps', { headers: server.device(session) })
      ).json(),
    ).apps;
  const errorOf = async (response: Response) => [
    response.status,
    ((await response.json()) as { error: string }).error,
  ];

  it('leads an app from a refused call to one that works', async () => {
    const refused = await server.request('/api/mcp', { method: 'POST' });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="notes"`,
    );
    const about = await server.request('/.well-known/oauth-protected-resource/api/mcp');
    expect(await about.json()).toMatchObject({ resource, authorization_servers: [origin] });
    const metadata = await server.request('/.well-known/oauth-authorization-server');
    expect(metadata.headers.get('cache-control')).toBe('no-store');
    expect(await metadata.json()).toMatchObject({
      issuer: origin,
      registration_endpoint: `${origin}/api/oauth/register`,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });

    const client = await server.register();
    const request = await server.ask(client);
    const asked = await server.request(request.path, {
      headers: server.device(owner.session, request.cookie),
    });
    expect(await asked.json()).toMatchObject({
      clientName: 'Example app',
      clientDomain: null,
      redirectHost: 'app.example',
    });
    const callback = await server.callbackOf(
      await server.answer(request, owner.session, { name: 'Reader', access: 'read' }),
    );
    expect(callback.origin + callback.pathname).toBe(redirect);
    expect(callback.searchParams.get('state')).toBe('the app’s own');
    expect(callback.searchParams.get('iss')).toBe(origin);

    const tokens = await server.trade({
      grant_type: 'authorization_code',
      client_id: client,
      code: callback.searchParams.get('code')!,
      redirect_uri: redirect,
      code_verifier: 'v'.repeat(43),
    });
    expect(tokens.headers.get('cache-control')).toBe('no-store');
    const { access_token } = await parseTokens(tokens);
    expect(await server.use(access_token)).toBe(200);

    const [app] = await apps(owner.session);
    expect(app).toMatchObject({ name: 'Reader', access: 'read', clientName: 'Example app' });
    expect(app!.lastUsedAt).not.toBeNull();
    expect(app!.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    expect(await apps(other.session)).toEqual([]);
  });

  it('keeps nothing of a secret but its digest', async () => {
    const client = await server.register();
    const request = await server.ask(client);
    const callback = await server.callbackOf(await server.answer(request, owner.session));
    const code = callback.searchParams.get('code')!;
    const pair = await server.connect(owner.session);
    const kept = JSON.stringify([
      await server.sql`SELECT * FROM oauth_tickets`,
      await server.sql`SELECT * FROM mcp_grants`,
      await server.sql`SELECT * FROM oauth_requests`,
    ]);
    const waiting = await server.ask(client);
    const requests = JSON.stringify(await server.sql`SELECT * FROM oauth_requests`);
    for (const secret of [code, pair.access, pair.refresh]) expect(kept).not.toContain(secret);
    expect(requests).not.toContain(waiting.cookie.split('=')[1]);
  });

  describe('asking', () => {
    it('refuses what it cannot vouch for, without sending the browser anywhere', async () => {
      const client = await server.register();
      for (const [overrides, error] of [
        [{ client_id: randomUUID() }, 'invalid_client'],
        [{ redirect_uri: 'https://evil.example/callback' }, 'invalid_request'],
        [{ redirect_uri: `${redirect}?next=evil` }, 'invalid_request'],
        [{ response_type: 'token' }, 'unsupported_response_type'],
        [{ code_challenge: '' }, 'invalid_request'],
        [{ code_challenge_method: 'plain' }, 'invalid_request'],
        [{ resource: `${origin}/` }, 'invalid_target'],
        [{ state: 'x'.repeat(9000) }, 'invalid_request'],
      ] as [Record<string, string>, string][]) {
        const response = await server.authorize(client, overrides);
        expect(response.headers.get('location')).toBeNull();
        expect(await errorOf(response)).toEqual([400, error]);
      }
      const twice = await server.request(
        `/api/oauth/authorize?client_id=${client}&redirect_uri=${redirect}&redirect_uri=https://evil.example`,
      );
      expect(await errorOf(twice)).toEqual([400, 'invalid_request']);
    });

    it('takes an app at the word of its site, and names the site', async () => {
      const id = 'https://app.example/client.json';
      fetchClient.mockResolvedValue({ name: 'Vouched for', redirects: [redirect] });
      const request = await server.ask(id);
      const asked = await server.request(request.path, {
        headers: server.device(owner.session, request.cookie),
      });
      expect(await asked.json()).toMatchObject({
        clientName: 'Vouched for',
        clientDomain: 'app.example',
      });
      fetchClient.mockRejectedValue(new Error('gone'));
      expect(await errorOf(await server.authorize(id))).toEqual([400, 'invalid_client']);
    });

    it('takes the only resource there is for granted, as not every app names it', async () => {
      const client = await server.register();
      const params = new URLSearchParams({
        client_id: client,
        redirect_uri: redirect,
        response_type: 'code',
        code_challenge: 'c'.repeat(43),
        code_challenge_method: 'S256',
      });
      expect((await server.request(`/api/oauth/authorize?${params}`)).status).toBe(302);
    });

    it('registers no app that could not be answered safely', async () => {
      const register = (body: unknown) => server.request('/api/oauth/register', server.json(body));
      for (const body of [
        null,
        {},
        { redirect_uris: [] },
        { redirect_uris: ['http://app.example/callback'] },
        { redirect_uris: [redirect], client_name: 'Hidden\u202e' },
        { redirect_uris: Array(17).fill(redirect) },
      ])
        expect(await errorOf(await register(body))).toEqual([400, 'invalid_client_metadata']);
      const long = await register({ redirect_uris: [redirect], more: 'x'.repeat(40_000) });
      expect(long.status).toBe(413);
      // Whatever secret it would like, it gets none.
      const response = await register({
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'client_secret_basic',
      });
      const answer = await response.json();
      expect(answer).toMatchObject({
        client_name: 'app.example',
        token_endpoint_auth_method: 'none',
      });
      expect(answer).not.toHaveProperty('client_secret');
    });
  });

  describe('answering', () => {
    it('takes an answer from the browser that the app sent here alone', async () => {
      const client = await server.register();
      const request = await server.ask(client);
      const elsewhere = await server.ask(client);
      for (const cookie of ['', elsewhere.cookie, 'catch_app_request=']) {
        const stolen = { ...request, cookie };
        const seen = await server.request(request.path, {
          headers: server.device(owner.session, cookie),
        });
        expect(seen.status).toBe(404);
        expect((await server.answer(stolen, owner.session)).status).toBe(404);
        const denied = await server.request(
          `${request.path}/deny`,
          server.json({}, server.device(owner.session, cookie)),
        );
        expect(denied.status).toBe(404);
      }
      expect((await server.answer(request, owner.session)).status).toBe(200);
    });

    it('needs someone who is signed in, and a name and access of their choice', async () => {
      const request = await server.ask(await server.register());
      const answer = (session: string, body: unknown, cookie = request.cookie) =>
        server.request(
          `${request.path}/approve`,
          server.json(body, server.device(session, cookie)),
        );
      const good = { name: 'App', access: 'read' };
      // Better Auth’s own cookie is no answer either: any page could have a browser send it.
      expect((await answer('', good, `${request.cookie}; ${owner.cookie}`)).status).toBe(401);
      for (const body of [
        { name: 'App' },
        { name: ' ', access: 'read' },
        { ...good, access: 'all' },
      ])
        expect((await answer(owner.session, body)).status).toBe(400);
      expect((await answer(owner.session, good)).status).toBe(200);
    });

    it('can be done once, and only for so long', async () => {
      const client = await server.register();
      const request = await server.ask(client);
      expect((await server.answer(request, owner.session)).status).toBe(200);
      expect((await server.answer(request, owner.session)).status).toBe(404);

      const late = await server.ask(client);
      await server.sql`UPDATE oauth_requests SET expires_at = now() - interval '1 second'`;
      expect((await server.answer(late, owner.session)).status).toBe(404);
    });

    it('tells the app about a no, and lets it in nowhere', async () => {
      const before = (await grants(owner.id)).length;
      const request = await server.ask(await server.register());
      const callback = await server.callbackOf(
        await server.request(
          `${request.path}/deny`,
          server.json({}, server.device(owner.session, request.cookie)),
        ),
      );
      expect(callback.searchParams.get('error')).toBe('access_denied');
      expect(callback.searchParams.get('iss')).toBe(origin);
      expect(callback.searchParams.get('code')).toBeNull();
      expect((await server.answer(request, owner.session)).status).toBe(404);
      expect(await grants(owner.id)).toHaveLength(before);
    });

    it('is refused from a session that ended meanwhile', async () => {
      const guest = await server.account();
      const request = await server.ask(await server.register());
      // The session is there when the request comes in, and gone once the answer is written down.
      const transaction = server.db.transaction.bind(server.db);
      const spy = vi.spyOn(server.db, 'transaction').mockImplementationOnce(async (run) => {
        await server.sql`DELETE FROM session WHERE user_id = ${guest.id}`;
        return transaction(run);
      });
      expect((await server.answer(request, guest.session)).status).toBe(404);
      spy.mockRestore();
      expect(await grants(guest.id)).toHaveLength(0);
    });
  });

  describe('trading', () => {
    it('gives a code’s tokens to the app that asked for it alone', async () => {
      const client = await server.register();
      const code = await server.approved(client, owner.session);
      for (const wrong of [
        { code_verifier: 'x'.repeat(43) },
        { code_verifier: '' },
        { client_id: await server.register() },
        { redirect_uri: 'https://app.example/other' },
        { code: 'catch_code_unknown' },
      ])
        expect(await errorOf(await server.trade({ ...code, ...wrong }))).toEqual([
          400,
          'invalid_grant',
        ]);
      expect(await errorOf(await server.trade({ ...code, resource: origin }))).toEqual([
        400,
        'invalid_target',
      ]);
      expect(await errorOf(await server.trade({ ...code, grant_type: 'password' }))).toEqual([
        400,
        'unsupported_grant_type',
      ]);
      const asJson = await server.request('/api/oauth/token', server.json(code));
      expect(await errorOf(asJson)).toEqual([400, 'invalid_request']);
      // None of that has spent it.
      expect((await server.trade(code)).status).toBe(200);
    });

    it('takes a code for two minutes', async () => {
      const code = await server.approved(await server.register(), owner.session);
      await server.sql`UPDATE oauth_tickets SET expires_at = expires_at - interval '2 minutes' WHERE kind = 'code'`;
      expect((await server.trade(code)).status).toBe(400);
    });

    it('ends the app’s access when a code comes twice', async () => {
      const code = await server.approved(await server.register(), owner.session);
      const { access_token, refresh_token } = await parseTokens(await server.trade(code));
      expect(await server.use(access_token)).toBe(200);
      expect((await server.trade(code)).status).toBe(400);
      expect(await server.use(access_token)).toBe(401);
      const { client_id } = code;
      expect(
        (await server.trade({ grant_type: 'refresh_token', client_id, refresh_token })).status,
      ).toBe(400);
    });

    it('lets one of two trades at once through, and then neither', async () => {
      const code = await server.approved(await server.register(), owner.session);
      const answers = await Promise.all([server.trade(code), server.trade(code)]);
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
      const { access_token } = await parseTokens(answers.find(({ status }) => status === 200)!);
      expect(await server.use(access_token)).toBe(401);
    });

    it('replaces a refresh token each time, and ends the access when an old one comes back', async () => {
      const first = await server.connect(owner.session);
      const refresh = (refresh_token: string, client_id = first.clientId) =>
        server.trade({ grant_type: 'refresh_token', client_id, refresh_token });
      expect((await refresh(first.refresh, await server.register())).status).toBe(400);
      expect((await refresh(first.access)).status).toBe(400);
      const second = await parseTokens(await refresh(first.refresh));
      expect(second.refresh_token).not.toBe(first.refresh);
      expect(await server.use(second.access_token)).toBe(200);
      expect((await refresh(first.refresh)).status).toBe(400);
      expect(await server.use(second.access_token)).toBe(401);
      expect((await refresh(second.refresh_token)).status).toBe(400);
    });

    it('stops taking a token when its time is up', async () => {
      const { access, refresh, clientId } = await server.connect(owner.session);
      await server.sql`UPDATE oauth_tickets SET expires_at = now() - interval '1 second' WHERE kind = 'access'`;
      expect(await server.use(access)).toBe(401);
      await server.sql`UPDATE oauth_tickets SET expires_at = now() - interval '1 second'`;
      const late = await server.trade({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refresh,
      });
      expect(late.status).toBe(400);
      expect(await apps(owner.session)).toEqual([]);
    });
  });

  describe('two kinds of tokens', () => {
    it('opens nothing but the MCP server with an app’s', async () => {
      const { access, refresh } = await server.connect(owner.session, {
        name: 'Writer',
        access: 'write',
      });
      for (const token of [access, refresh]) {
        for (const path of [
          '/api/connected-apps',
          '/api/reminders/settings',
          '/api/shapes/notes?offset=-1',
          '/api/admin/users',
        ])
          expect((await server.request(path, { headers: server.device(token) })).status).toBe(401);
        const session = await server.request('/api/auth/get-session', {
          headers: server.device(token),
        });
        expect(await session.json()).toBeNull();
      }
      expect(await server.use(refresh)).toBe(401);
    });

    it('does not open the MCP server with a session’s, or its cookie', async () => {
      expect(await server.use(owner.session)).toBe(401);
      expect(await server.use(owner.session.split('.')[0]!)).toBe(401);
      const withCookie = await server.request(
        '/api/mcp',
        server.json({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Cookie: owner.cookie }),
      );
      expect(withCookie.status).toBe(401);
      expect(withCookie.headers.get('www-authenticate')).not.toContain('invalid_token');
    });
  });

  describe('ending an app’s access', () => {
    it('is up to the owner of the account, and works at once', async () => {
      const { access } = await server.connect(owner.session, { name: 'Ends', access: 'write' });
      const app = (await apps(owner.session)).find(({ name }) => name === 'Ends')!;
      const end = (session: string) =>
        server.request(`/api/connected-apps/${app.id}`, {
          method: 'DELETE',
          headers: server.device(session),
        });
      // Another account learns nothing from asking, and changes nothing.
      expect(await (await end(other.session)).json()).toEqual({ ok: true });
      expect(await server.use(access)).toBe(200);
      expect((await end(owner.session)).status).toBe(200);
      expect(await server.use(access)).toBe(401);
      expect((await end(owner.session)).status).toBe(200);
    });

    it('is something the app can do too', async () => {
      const { access, refresh } = await server.connect(owner.session);
      const revoke = (token: string) =>
        server.request('/api/oauth/revoke', {
          method: 'POST',
          body: new URLSearchParams({ token }),
        });
      expect((await revoke('unknown')).status).toBe(200);
      expect(await server.use(access)).toBe(200);
      expect((await revoke(refresh)).status).toBe(200);
      expect(await server.use(access)).toBe(401);
    });

    it('comes with a new password, by its owner or by an admin', async () => {
      const user = await server.account();
      const bystander = await server.connect(other.session);
      const first = await server.connect(user.session);
      const changed = await server.request(
        '/api/auth/change-password',
        server.json(
          {
            currentPassword: 'password123',
            newPassword: 'password456',
            revokeOtherSessions: true,
          },
          server.device(user.session),
        ),
      );
      expect(changed.status).toBe(200);
      expect(await server.use(first.access)).toBe(401);

      const second = await server.connect(changed.headers.get('set-auth-token')!);
      expect(await server.use(second.access)).toBe(200);
      const reset = await server.request(
        `/api/admin/users/${user.id}/reset-password`,
        server.json({}, server.device(owner.session)),
      );
      expect(reset.status).toBe(200);
      expect(await server.use(second.access)).toBe(401);
      expect(await server.use(bystander.access)).toBe(200);
    });

    it('is never left out of a password change that fails halfway', async () => {
      const user = await server.account();
      const { access } = await server.connect(user.session);
      const change = () =>
        server.request(
          '/api/auth/change-password',
          server.json(
            {
              currentPassword: 'password123',
              newPassword: 'password456',
              revokeOtherSessions: true,
            },
            server.device(user.session),
          ),
        );
      const signIn = async (password: string) => {
        const body = server.json({ email: user.email, password }, server.device());
        return (await server.request('/api/auth/sign-in/email', body)).status;
      };
      await server.sql.unsafe(`
        CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'no'; END $$;
        CREATE TRIGGER fail BEFORE DELETE ON mcp_grants FOR EACH ROW EXECUTE FUNCTION fail()`);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await change()).status).toBe(500);
      } finally {
        log.mockRestore();
        await server.sql.unsafe('DROP TRIGGER fail ON mcp_grants; DROP FUNCTION fail');
      }
      // The old password still counts, so its owner sees that nothing was done and tries again.
      expect(await server.use(access)).toBe(200);
      expect(await signIn('password456')).toBe(401);
      expect(await signIn('password123')).toBe(200);
    });

    it('leaves no session to one who signs in with the old password meanwhile', async () => {
      const user = await server.account();
      await server.connect(user.session);
      const waiting = async (count: number) => {
        const [row] = await server.sql`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return row!.count >= count;
      };
      const ask = (path: string, body: object, session?: string) =>
        Promise.resolve(server.request(path, server.json(body, server.device(session))));
      const { changed, signedIn } = await server.sql.begin(async (tx) => {
        // Holds the change up at its last step, with everything else in it done.
        await tx`SELECT 1 FROM mcp_grants WHERE user_id = ${user.id} FOR UPDATE`;
        const changed = ask(
          '/api/auth/change-password',
          {
            currentPassword: 'password123',
            newPassword: 'password456',
            revokeOtherSessions: true,
          },
          user.session,
        );
        await vi.waitUntil(() => waiting(1), 5000);
        let done = false;
        const signedIn = ask('/api/auth/sign-in/email', {
          email: user.email,
          password: 'password123',
        }).finally(() => {
          done = true;
        });
        await vi.waitUntil(async () => done || (await waiting(2)), 5000);
        // In an object, as a transaction would wait for a promise that it is given.
        return { changed: () => changed, signedIn: () => signedIn };
      });
      expect((await changed()).status).toBe(200);
      expect((await signedIn()).status).toBe(401);
      const sessions = await server.sql`SELECT id FROM session WHERE user_id = ${user.id}`;
      expect(sessions).toHaveLength(1);
    });

    it('comes with the end of the account', async () => {
      const user = await server.account();
      const { access } = await server.connect(user.session);
      await server.request(`/api/admin/users/${user.id}`, {
        method: 'DELETE',
        headers: server.device(owner.session),
      });
      expect(await server.use(access)).toBe(401);
      expect(await grants(user.id)).toHaveLength(0);
    });
  });

  describe('what anyone on the internet can ask for', () => {
    // The limits count by the minute, which must not turn in the middle of a test.
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.now() }));
    afterEach(() => void vi.useRealTimers());

    it('has a limit by address', async () => {
      const statuses = async (count: number, ask: () => Promise<Response> | Response) => {
        const seen: Record<number, number> = {};
        for (let i = 0; i < count; i += 1) {
          const { status } = await ask();
          seen[status] = (seen[status] ?? 0) + 1;
        }
        return seen;
      };
      const register = () => server.request('/api/oauth/register', server.json({}));
      expect(await statuses(21, register)).toEqual({ 400: 20, 429: 1 });
      server.restart();
      expect(await statuses(21, () => server.request('/api/oauth/authorize'))).toEqual({
        400: 20,
        429: 1,
      });
      server.restart();
      const trade = () => server.trade({ grant_type: 'refresh_token' });
      expect(await statuses(121, trade)).toEqual({ 400: 120, 429: 1 });
      server.restart();
      const call = () => server.request('/api/mcp', { method: 'POST' });
      expect(await statuses(301, call)).toEqual({ 401: 300, 429: 1 });
      const { access } = await server.connect(owner.session);
      expect(await server.use(access)).toBe(200);
      const discover = () => server.request('/.well-known/oauth-authorization-server');
      expect(await statuses(121, discover)).toEqual({ 200: 120, 429: 1 });
      const limited = await call();
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('has one for each app that is let in', async () => {
      const { access } = await server.connect(owner.session);
      const { access: second } = await server.connect(owner.session);
      for (let i = 0; i < 120; i += 1) await server.use(access);
      expect(await server.use(access)).toBe(429);
      expect(await server.use(second)).toBe(200);
    });

    it('leaves only so many rows, and never at the cost of an app that was let in', async () => {
      const { clientId } = await server.connect(owner.session);
      await server.sql`UPDATE oauth_clients SET created_at = now() - interval '20 days' WHERE id = ${clientId}`;
      await server.sql`INSERT INTO oauth_clients (id, name, redirects, created_at)
        SELECT 'flood-' || n, 'Flood', '[]', now() - interval '1 hour' FROM generate_series(1, 1200) n`;
      const mine = await server.register();
      const [clients] =
        await server.sql`SELECT count(*)::int AS n FROM oauth_clients WHERE approved_at IS NULL`;
      expect(clients!.n).toBe(1000);

      await server.sql`INSERT INTO oauth_requests (id, browser_digest, client_id, client_name, redirect, challenge, created_at, expires_at)
        SELECT gen_random_uuid(), '', '', '', '', '', now() - interval '1 minute', now() + interval '1 hour' FROM generate_series(1, 1200)`;
      const request = await server.ask(mine);
      const [requests] = await server.sql`SELECT count(*)::int AS n FROM oauth_requests`;
      expect(requests!.n).toBe(1000);
      expect((await server.answer(request, owner.session)).status).toBe(200);
      expect((await server.authorize(clientId)).status).toBe(302);
    });

    it('is cleared away when it is over, and nothing else is', async () => {
      const { pruneConnectedApps } = await import('./prune');
      const live = await server.connect(owner.session);
      const ended = await server.connect(owner.session);
      const unused = await server.register();
      await server.ask(unused);
      const idOf = async (clientId: string) =>
        (await server.sql`SELECT id FROM mcp_grants WHERE client_id = ${clientId}`)[0]?.id;
      const endedId = await idOf(ended.clientId);
      await server.sql`UPDATE oauth_tickets SET expires_at = now() - interval '2 hours' WHERE grant_id = ${endedId}`;
      await server.sql`UPDATE mcp_grants SET created_at = now() - interval '200 days'`;
      await server.sql`UPDATE oauth_clients SET created_at = now() - interval '200 days', approved_at = approved_at - interval '200 days'`;
      await server.sql`UPDATE oauth_requests SET expires_at = now() - interval '1 second'`;
      await pruneConnectedApps();
      expect(await idOf(live.clientId)).toBeDefined();
      expect(await idOf(ended.clientId)).toBeUndefined();
      expect(await server.sql`SELECT id FROM oauth_requests`).toHaveLength(0);
      const clients = (await server.sql`SELECT id FROM oauth_clients`).map(({ id }) => id);
      // Its app goes on refreshing, and may ask anew with the same id one day.
      expect(clients).toContain(live.clientId);
      expect(clients).not.toContain(ended.clientId);
      expect(clients).not.toContain(unused);
      expect(await server.use(live.access)).toBe(200);
    });
  });

  it('logs no code, token or query of an app', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { env } = await import('../env');
    const mode = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
      server.restart();
      const client = await server.register();
      const code = await server.approved(client, owner.session);
      const tokens = await parseTokens(await server.trade(code));
      await server.use(tokens.access_token);
      vi.spyOn(server.db, 'transaction').mockRejectedValueOnce(new Error(`with ${code.code}`));
      expect((await server.trade(code)).status).toBe(500);
      const logged = JSON.stringify([...log.mock.calls, ...error.mock.calls]);
      expect(logged).toContain('/api/oauth/authorize?[redacted]');
      expect(logged).toContain('/api/oauth/token');
      for (const secret of [
        code.code,
        tokens.access_token,
        tokens.refresh_token,
        'code_challenge',
        'the%20app',
        'the+app',
      ])
        expect(logged).not.toContain(secret);
    } finally {
      env.NODE_ENV = mode;
      vi.restoreAllMocks();
      server.restart();
    }
  });
});
