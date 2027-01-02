import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { mcpGrants, type oauthRequests, oauthTickets } from '../db/schema';
import { env } from '../env';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The name the sign-in goes by, exactly as apps compare it. */
export const issuer = new URL(env.BETTER_AUTH_URL).origin;
/** The address an app is given, and the only thing its tokens are good for. */
export const resource = `${issuer}/api/mcp`;
/**
 * The one scope. What an app may do is its owner's choice on the approval page, kept in the
 * grant, so an app has nothing to ask for.
 */
export const SCOPE = 'notes';

const CODE_SECONDS = 2 * 60;
const ACCESS_SECONDS = 60 * 60;
/** Counted from the last use: an app nobody uses for a month has to be let in again. */
const REFRESH_SECONDS = 30 * 24 * 60 * 60;
/** `lastUsedAt` is for people to read, so most calls need not write it. */
const USED_MS = 5 * 60 * 1000;

/** All that is kept of a secret. They are 256 random bits, so there is nothing to guess. */
export const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const newSecret = () => randomBytes(32).toString('base64url');
export const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000);

export type McpGrant = Pick<
  typeof mcpGrants.$inferSelect,
  'id' | 'userId' | 'name' | 'clientId' | 'access'
>;

const ticketOf = (secret: string, kind: 'code' | 'access' | 'refresh') =>
  and(eq(oauthTickets.digest, digest(secret)), eq(oauthTickets.kind, kind));

/** The grant behind a request's access token. Nothing else signs in here, a session's token least. */
export async function grantOf(authorization: string | undefined): Promise<McpGrant | null> {
  const token = /^Bearer +(catch_access_[\w-]{43})$/i.exec(authorization ?? '')?.[1];
  if (!token) return null;
  const [row] = await db
    .select({
      grant: {
        id: mcpGrants.id,
        userId: mcpGrants.userId,
        name: mcpGrants.name,
        clientId: mcpGrants.clientId,
        access: mcpGrants.access,
      },
      lastUsedAt: mcpGrants.lastUsedAt,
    })
    .from(oauthTickets)
    .innerJoin(mcpGrants, eq(mcpGrants.id, oauthTickets.grantId))
    .where(and(ticketOf(token, 'access'), gt(oauthTickets.expiresAt, new Date())));
  if (!row) return null;
  const stale = new Date(Date.now() - USED_MS);
  if (!row.lastUsedAt || row.lastUsedAt < stale)
    await db
      .update(mcpGrants)
      .set({ lastUsedAt: new Date() })
      .where(
        and(
          eq(mcpGrants.id, row.grant.id),
          or(isNull(mcpGrants.lastUsedAt), lt(mcpGrants.lastUsedAt, stale)),
        ),
      );
  return row.grant;
}

/** A code for an app that was just let in, good for one exchange. */
export async function issueCode(
  tx: Tx,
  grantId: string,
  request: Pick<typeof oauthRequests.$inferSelect, 'redirect' | 'challenge'>,
) {
  const code = `catch_code_${newSecret()}`;
  await tx.insert(oauthTickets).values({
    digest: digest(code),
    grantId,
    kind: 'code',
    redirect: request.redirect,
    challenge: request.challenge,
    expiresAt: inSeconds(CODE_SECONDS),
  });
  return code;
}

async function issueTokens(tx: Tx, grantId: string) {
  const access = `catch_access_${newSecret()}`;
  const refresh = `catch_refresh_${newSecret()}`;
  await tx.insert(oauthTickets).values([
    { digest: digest(access), grantId, kind: 'access', expiresAt: inSeconds(ACCESS_SECONDS) },
    { digest: digest(refresh), grantId, kind: 'refresh', expiresAt: inSeconds(REFRESH_SECONDS) },
  ]);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_SECONDS,
    refresh_token: refresh,
    scope: SCOPE,
  };
}

function matchesChallenge(verifier: string, challenge: string | null) {
  return (
    /^[\w.~-]{43,128}$/.test(verifier) &&
    createHash('sha256').update(verifier).digest('base64url') === challenge
  );
}

/**
 * Trades a code or a refresh token for new tokens, or answers null. Each is good for one trade.
 * A second one means that somebody else has it too, and nobody can tell which of them is the app,
 * so the grant ends for both.
 */
export async function exchange(params: URLSearchParams) {
  const kind = params.get('grant_type') === 'authorization_code' ? 'code' : 'refresh';
  const secret = params.get(kind === 'code' ? 'code' : 'refresh_token');
  if (!secret) return null;
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ grantId: oauthTickets.grantId })
      .from(oauthTickets)
      .where(ticketOf(secret, kind));
    if (!found) return null;
    // Trades of one grant take turns here, so that the second of two sees what the first spent.
    const [grant] = await tx
      .select({ id: mcpGrants.id })
      .from(mcpGrants)
      .where(
        and(eq(mcpGrants.id, found.grantId), eq(mcpGrants.clientId, params.get('client_id') ?? '')),
      )
      .for('update');
    if (!grant) return null;
    const [ticket] = await tx.select().from(oauthTickets).where(ticketOf(secret, kind));
    if (!ticket || ticket.expiresAt <= new Date()) return null;
    if (
      kind === 'code' &&
      (params.get('redirect_uri') !== ticket.redirect ||
        !matchesChallenge(params.get('code_verifier') ?? '', ticket.challenge))
    )
      return null;
    if (ticket.used) {
      await tx.delete(mcpGrants).where(eq(mcpGrants.id, grant.id));
      return null;
    }
    await tx.update(oauthTickets).set({ used: true }).where(eq(oauthTickets.digest, ticket.digest));
    return issueTokens(tx, grant.id);
  });
}

/** Ends the grant of a token that its app gives back (RFC 7009). */
export async function revokeToken(token: string) {
  await db.delete(mcpGrants).where(
    eq(
      mcpGrants.id,
      db
        .select({ id: oauthTickets.grantId })
        .from(oauthTickets)
        .where(and(eq(oauthTickets.digest, digest(token)), sql`${oauthTickets.kind} <> 'code'`)),
    ),
  );
}

/** Ends every app's access to an account. For whatever ends its other sessions too (ADR 0026). */
export const endGrantsOf = (tx: Tx, userId: string) =>
  tx.delete(mcpGrants).where(eq(mcpGrants.userId, userId));
