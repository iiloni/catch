import {
  type AppCallback,
  type AppRequest,
  appCallbackSchema,
  approveAppSchema,
  type ConnectedApps,
} from '@catch/shared';
import { zValidator } from '@hono/zod-validator';
import { and, desc, eq, gt, max } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { mcpGrants, oauthClients, oauthRequests, oauthTickets, session, user } from '../db/schema';
import { requireUser } from '../lib/requireUser';
import { clientDomain } from '../oauth/clients';
import { BROWSER_COOKIE } from '../oauth/public';
import { digest, issueCode, issuer, resource } from '../oauth/tokens';

const idParam = zValidator('param', z.object({ id: z.uuid() }));
const GONE = { error: 'This request has expired or was answered. Connect the app again.' };

/** A request that still waits for an answer, if this is the browser that the app sent here. */
const waiting = (c: Context, id: string) =>
  and(
    eq(oauthRequests.id, id),
    eq(oauthRequests.browserDigest, digest(getCookie(c, BROWSER_COOKIE) ?? '')),
    gt(oauthRequests.expiresAt, new Date()),
  );

/** The app's address with the answer in it, in place of any such fields that it came with. */
function callback(
  request: Pick<typeof oauthRequests.$inferSelect, 'redirect' | 'state'>,
  answer: { code: string } | { error: string },
): AppCallback {
  const url = new URL(request.redirect);
  for (const name of ['code', 'error', 'state', 'iss']) url.searchParams.delete(name);
  for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
  if (request.state !== null) url.searchParams.set('state', request.state);
  // Lets an app that knows several servers tell which one answers (RFC 9207).
  url.searchParams.set('iss', issuer);
  return appCallbackSchema.parse({ callbackUrl: url.href });
}

/** For the owner of an account: the apps in it, and the one that asks to be let in (ADR 0026). */
export const connectedAppRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .get('/', async (c) => {
    const apps = await db
      .select({
        id: mcpGrants.id,
        name: mcpGrants.name,
        clientId: mcpGrants.clientId,
        clientName: mcpGrants.clientName,
        access: mcpGrants.access,
        createdAt: mcpGrants.createdAt,
        lastUsedAt: mcpGrants.lastUsedAt,
        expiresAt: max(oauthTickets.expiresAt),
      })
      .from(mcpGrants)
      // Without one that still counts, the app is signed out and there is nothing to end.
      .innerJoin(
        oauthTickets,
        and(eq(oauthTickets.grantId, mcpGrants.id), gt(oauthTickets.expiresAt, new Date())),
      )
      .where(eq(mcpGrants.userId, c.get('user')!.id))
      .groupBy(mcpGrants.id)
      .orderBy(desc(mcpGrants.createdAt), mcpGrants.id);
    return c.json({
      serverUrl: resource,
      apps: apps.map(({ clientId, expiresAt, ...app }) => ({
        ...app,
        clientDomain: clientDomain(clientId),
        expiresAt: expiresAt!,
      })),
    } satisfies ConnectedApps);
  })
  .delete('/:id', idParam, async (c) => {
    await db
      .delete(mcpGrants)
      .where(
        and(eq(mcpGrants.id, c.req.valid('param').id), eq(mcpGrants.userId, c.get('user')!.id)),
      );
    // The same for one that is gone or was never theirs.
    return c.json({ ok: true });
  })
  .get('/requests/:id', idParam, async (c) => {
    const [request] = await db
      .select()
      .from(oauthRequests)
      .where(waiting(c, c.req.valid('param').id));
    if (!request) return c.json(GONE, 404);
    return c.json({
      clientName: request.clientName,
      clientDomain: clientDomain(request.clientId),
      redirectHost: new URL(request.redirect).host,
      expiresAt: request.expiresAt,
    } satisfies AppRequest);
  })
  .post('/requests/:id/deny', idParam, async (c) => {
    const [request] = await db
      .delete(oauthRequests)
      .where(waiting(c, c.req.valid('param').id))
      .returning();
    return request ? c.json(callback(request, { error: 'access_denied' })) : c.json(GONE, 404);
  })
  .post('/requests/:id/approve', idParam, zValidator('json', approveAppSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { name, access } = c.req.valid('json');
    const answer = await db.transaction(async (tx) => {
      // What ends an account's sessions ends its apps after them. Holding on to the session makes
      // that wait for this, or lets this find out about it. An admin's reset takes the account's
      // row first, and so does this, or the two could wait for each other.
      await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('key share');
      const [current] = await tx
        .select({ id: session.id })
        .from(session)
        .where(and(eq(session.id, c.get('session')!.id), eq(session.userId, userId)))
        .for('key share');
      if (!current) return null;
      // Deleted, so that it can be answered once.
      const [request] = await tx
        .delete(oauthRequests)
        .where(waiting(c, c.req.valid('param').id))
        .returning();
      if (!request) return null;
      const { clientId, clientName } = request;
      const [grant] = await tx
        .insert(mcpGrants)
        .values({ userId, name, access, clientId, clientName })
        .returning({ id: mcpGrants.id });
      await tx
        .update(oauthClients)
        .set({ approvedAt: new Date() })
        .where(eq(oauthClients.id, clientId));
      return callback(request, { code: await issueCode(tx, grant!.id, request) });
    });
    return answer ? c.json(answer) : c.json(GONE, 404);
  });
