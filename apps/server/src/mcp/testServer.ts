import { createHash, randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION, type ApproveApp } from '@catch/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, vi } from 'vitest';
import { z } from 'zod';
import { migrationsFolder } from '../db/migrations';

/** Set where the tests run beside a Postgres server, such as in the dev container. */
export const testPostgres = process.env.BACKUP_TEST_DATABASE_URL ?? '';

export const origin = 'http://localhost:3000';
export const resource = `${origin}/api/mcp`;
export const redirect = 'https://app.example/callback';
export const verifier = 'v'.repeat(43);
export const challenge = createHash('sha256').update(verifier).digest('base64url');

const tokensSchema = z.object({ access_token: z.string(), refresh_token: z.string() });

/** The server with connected apps turned on, on an empty database that it makes and drops. */
export async function startTestServer() {
  const database = `catch_mcp_${randomUUID().replaceAll('-', '')}`;
  const control = postgres(testPostgres, { max: 1, onnotice: () => {} });
  await control.unsafe(`CREATE DATABASE "${database}"`);
  const url = new URL(testPostgres);
  url.pathname = `/${database}`;
  vi.stubEnv('DATABASE_URL', url.href);
  vi.stubEnv('REGISTRATION', 'open');
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('MCP_SERVER', 'true');
  const { db, sql } = await import('../db/client');
  await migrate(db, { migrationsFolder });
  const { createApp } = await import('../app');
  // Made anew by `restart`, as the limits on how often something may be asked are its own.
  let app = createApp();

  const request = (path: string, init: RequestInit = {}) => app.request(origin + path, init);
  const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  const device = (session?: string, cookie?: string) => ({
    [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
    Origin: origin,
    ...(session && { Authorization: `Bearer ${session}` }),
    ...(cookie && { Cookie: cookie }),
  });

  async function account() {
    const email = `${randomUUID()}@example.com`;
    const response = await request(
      '/api/auth/sign-up/email',
      json({ name: '', email, password: 'password123' }, device()),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const { user } = z.object({ user: z.object({ id: z.string() }) }).parse(await response.json());
    return {
      id: user.id,
      email,
      session: response.headers.get('set-auth-token')!,
      cookie: response.headers.get('set-cookie')!.split(';')[0]!,
    };
  }

  async function register(redirects = [redirect]) {
    const response = await request(
      '/api/oauth/register',
      json({ client_name: 'Example app', redirect_uris: redirects }),
    );
    expect(response.status).toBe(201);
    return z.object({ client_id: z.string() }).parse(await response.json()).client_id;
  }

  const authorize = (clientId: string, overrides: Record<string, string> = {}) =>
    request(
      `/api/oauth/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirect,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource,
        state: 'the app’s own',
        ...overrides,
      })}`,
    );

  /** A request that waits for an answer, and the cookie of the browser it is in. */
  async function ask(clientId: string, overrides?: Record<string, string>) {
    const response = await authorize(clientId, overrides);
    expect(response.status, await response.clone().text()).toBe(302);
    const page = new URL(response.headers.get('location')!);
    expect(page.origin + page.pathname).toBe(`${origin}/connect`);
    return {
      path: `/api/connected-apps/requests/${page.searchParams.get('request')}`,
      cookie: response.headers.get('set-cookie')!.split(';')[0]!,
    };
  }

  const answer = (
    { path, cookie }: Awaited<ReturnType<typeof ask>>,
    session: string,
    body: ApproveApp = { name: 'My app', access: 'read' },
  ) => request(`${path}/approve`, json(body, device(session, cookie)));

  async function callbackOf(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    return new URL(z.object({ callbackUrl: z.string() }).parse(await response.json()).callbackUrl);
  }

  /** What an app sends to trade the code it was just given. */
  async function approved(clientId: string, session: string, body?: ApproveApp) {
    const callback = await callbackOf(await answer(await ask(clientId), session, body));
    return {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: callback.searchParams.get('code')!,
      redirect_uri: redirect,
      code_verifier: verifier,
    };
  }

  const trade = (values: Record<string, string>) =>
    request('/api/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ resource, ...values }),
    });

  async function connect(session: string, body?: ApproveApp) {
    const clientId = await register();
    const response = await trade(await approved(clientId, session, body));
    expect(response.status).toBe(200);
    const { access_token, refresh_token } = tokensSchema.parse(await response.json());
    return { clientId, access: access_token, refresh: refresh_token };
  }

  /** What `/api/mcp` answers to a token: 200 for one that is good. */
  const use = async (token: string) =>
    (
      await request(
        '/api/mcp',
        json(
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-11-25',
          },
        ),
      )
    ).status;

  return {
    url: url.href,
    db,
    sql,
    request,
    json,
    device,
    account,
    register,
    authorize,
    ask,
    answer,
    callbackOf,
    approved,
    trade,
    connect,
    use,
    restart: () => {
      app = createApp();
    },
    stop: async () => {
      await sql.end();
      await control.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await control.end();
      vi.unstubAllEnvs();
    },
  };
}
export type TestServer = Awaited<ReturnType<typeof startTestServer>>;
export const parseTokens = async (response: Response) => tokensSchema.parse(await response.json());
