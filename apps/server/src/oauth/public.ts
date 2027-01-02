import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { setCookie } from 'hono/cookie';
import { db } from '../db/client';
import { oauthClients, oauthRequests } from '../db/schema';
import { addressKey, rateLimit } from '../lib/rateLimit';
import { fetchClient, isDocumentId, isRegisteredRedirect, registrationSchema } from './clients';
import {
  digest,
  exchange,
  inSeconds,
  issuer,
  newSecret,
  resource,
  revokeToken,
  SCOPE,
} from './tokens';

/**
 * The part of the sign-in that apps talk to (ADR 0026). Anyone on the internet can call all of
 * this, so each route has a limit on size and rate, and whatever it stores a limit on rows.
 */

const REQUEST_SECONDS = 10 * 60;
/** The most registrations nobody has let in, and the most requests waiting for an answer. */
const MAX_UNUSED_CLIENTS = 1000;
const MAX_REQUESTS = 1000;

/** The cookie that ties a request to the browser it came from. */
export const BROWSER_COOKIE = 'catch_app_request';
export const requestPath = (id: string) => `/api/connected-apps/requests/${id}`;

const GRANT_TYPES = ['authorization_code', 'refresh_token'];

/** Where an app learns how to sign in, named in the answer to one that has not (RFC 9728). */
export const RESOURCE_METADATA = '/.well-known/oauth-protected-resource/api/mcp';

const serverMetadata = {
  issuer,
  authorization_endpoint: `${issuer}/api/oauth/authorize`,
  token_endpoint: `${issuer}/api/oauth/token`,
  registration_endpoint: `${issuer}/api/oauth/register`,
  revocation_endpoint: `${issuer}/api/oauth/revoke`,
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  grant_types_supported: GRANT_TYPES,
  response_types_supported: ['code'],
  scopes_supported: [SCOPE],
};

const refuse = (c: Context, error: string, error_description: string, status: 400 | 503 = 400) =>
  c.json({ error, error_description }, status);

const repeats = (params: URLSearchParams) => new Set(params.keys()).size !== params.size;

/** An app that names no resource means the only one there is. Gemini does not say that it names one. */
const isForCatch = (params: URLSearchParams) => (params.get('resource') ?? resource) === resource;

async function registeredClient(id: string) {
  const [client] = await db
    .select({ name: oauthClients.name, redirects: oauthClients.redirects })
    .from(oauthClients)
    .where(eq(oauthClients.id, id));
  return client;
}

export function publicOauthRoutes(clientAddress: (c: Context) => string | null) {
  const perAddress = rateLimit(120);
  // Each of these stores a row, which one person connecting an app needs only a few of.
  const perAddressStoring = rateLimit(20);

  const limitAddress =
    (limit: ReturnType<typeof rateLimit>) => async (c: Context, next: () => Promise<void>) => {
      c.header('Cache-Control', 'no-store');
      const wait = limit(addressKey(clientAddress(c)));
      if (wait === null) return next();
      c.header('Retry-After', String(wait));
      return c.json({ error: 'temporarily_unavailable' }, 429);
    };

  const resourceMetadata = (c: Context) =>
    c.json({
      resource,
      resource_name: 'Catch',
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE],
    });

  const oauth = new Hono()
    .use(limitAddress(perAddress))
    .use(
      bodyLimit({
        maxSize: 32 * 1024,
        onError: (c) => c.json({ error: 'invalid_request' }, 413),
      }),
    )
    .post('/register', limitAddress(perAddressStoring), async (c) => {
      const parsed = registrationSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success)
        return refuse(c, 'invalid_client_metadata', 'Check the name and the redirect addresses.');
      const { client_name, redirect_uris } = parsed.data;
      const id = randomUUID();
      const name = client_name ?? new URL(redirect_uris[0]!).host;
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('oauth_clients'))`);
        // Of more than there is room for, the oldest go: an app is let in right after it registers.
        const unused = tx
          .select({ id: oauthClients.id })
          .from(oauthClients)
          .where(isNull(oauthClients.approvedAt))
          .orderBy(sql`${oauthClients.createdAt} DESC`)
          .limit(MAX_UNUSED_CLIENTS - 1);
        await tx
          .delete(oauthClients)
          .where(and(isNull(oauthClients.approvedAt), notInArray(oauthClients.id, unused)));
        await tx.insert(oauthClients).values({ id, name, redirects: redirect_uris });
      });
      // Whatever else it asked for, this is what it gets (RFC 7591, 3.2.1).
      return c.json(
        {
          client_id: id,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: name,
          redirect_uris,
          token_endpoint_auth_method: 'none',
          grant_types: GRANT_TYPES,
          response_types: ['code'],
        },
        201,
      );
    })
    // The browser comes here from the app. Mistakes are told here and never sent back to the app:
    // its address is anyone's to register, and this must not be a way to send people there.
    .get('/authorize', limitAddress(perAddressStoring), async (c) => {
      const params = new URL(c.req.url).searchParams;
      if (repeats(params) || params.toString().length > 8192)
        return refuse(c, 'invalid_request', 'The address has repeated or oversized parameters.');
      const clientId = params.get('client_id') ?? '';
      const redirect = params.get('redirect_uri') ?? '';
      const challenge = params.get('code_challenge') ?? '';
      const client = isDocumentId(clientId)
        ? await fetchClient(clientId).catch(() => null)
        : await registeredClient(clientId);
      if (!client)
        return refuse(c, 'invalid_client', 'Catch does not know this app. Connect it anew.');
      if (!isRegisteredRedirect(redirect, client.redirects))
        return refuse(c, 'invalid_request', 'The app did not register this redirect address.');
      if (params.get('response_type') !== 'code')
        return refuse(c, 'unsupported_response_type', 'Ask for a code.');
      if (params.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge))
        return refuse(c, 'invalid_request', 'Send an S256 code challenge.');
      if (!isForCatch(params))
        return refuse(c, 'invalid_target', `Ask for ${resource}, exactly as it is here.`);
      const id = randomUUID();
      const browserKey = newSecret();
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('oauth_requests'))`);
        await tx.delete(oauthRequests).where(lt(oauthRequests.expiresAt, new Date()));
        const newest = tx
          .select({ id: oauthRequests.id })
          .from(oauthRequests)
          .orderBy(sql`${oauthRequests.createdAt} DESC`, asc(oauthRequests.id))
          .limit(MAX_REQUESTS - 1);
        await tx.delete(oauthRequests).where(notInArray(oauthRequests.id, newest));
        await tx.insert(oauthRequests).values({
          id,
          browserDigest: digest(browserKey),
          clientId,
          clientName: client.name,
          redirect,
          challenge,
          state: params.get('state'),
          expiresAt: inSeconds(REQUEST_SECONDS),
        });
      });
      setCookie(c, BROWSER_COOKIE, browserKey, {
        path: requestPath(id),
        maxAge: REQUEST_SECONDS,
        httpOnly: true,
        sameSite: 'Lax',
        secure: issuer.startsWith('https:'),
      });
      return c.redirect(`${issuer}/connect?request=${id}`);
    })
    .post('/token', async (c) => {
      const params = await form(c);
      if (!params) return refuse(c, 'invalid_request', 'Send one form-encoded value of each kind.');
      if (!GRANT_TYPES.includes(params.get('grant_type') ?? ''))
        return refuse(c, 'unsupported_grant_type', 'Send a code or a refresh token.');
      if (!isForCatch(params)) return refuse(c, 'invalid_target', `Ask for ${resource}.`);
      const tokens = await exchange(params);
      if (!tokens) return refuse(c, 'invalid_grant', 'Sign in again.');
      return c.json(tokens);
    })
    .post('/revoke', async (c) => {
      const token = (await form(c))?.get('token');
      if (!token) return refuse(c, 'invalid_request', 'Send the token to revoke.');
      await revokeToken(token);
      // The same for a token that nobody knows (RFC 7009, 2.2).
      return c.body(null, 200);
    })
    .all('*', (c) => c.json({ error: 'invalid_request' }, 404));

  return new Hono()
    .use('/.well-known/*', limitAddress(rateLimit(120)))
    .get('/.well-known/oauth-protected-resource', resourceMetadata)
    .get(RESOURCE_METADATA, resourceMetadata)
    .get('/.well-known/oauth-authorization-server', (c) => c.json(serverMetadata))
    .route('/api/oauth', oauth)
    .onError((error, c) => {
      // A failed query's message holds what was sent with it, and that is not for a log.
      console.error(`Connecting an app failed (${error.name})`);
      return c.json({ error: 'server_error' }, 500);
    });
}

async function form(c: Context) {
  const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return null;
  const params = new URLSearchParams(await c.req.text());
  return repeats(params) ? null : params;
}
