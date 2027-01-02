import { defineRequestState } from '@better-auth/core/context';
import { BOARD_COLUMNS, INVITE_HEADER } from '@catch/shared';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import { bearer } from 'better-auth/plugins/bearer';
import { and, count, eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import * as schema from './db/schema';
import { env, NATIVE_APP_ORIGINS } from './env';
import { CLIENT_IP_HEADER } from './lib/clientIp';
import { claimInvite, recordInvitedUser } from './lib/invites';
import { endGrantsOf } from './oauth/tokens';

type HookContext = { request?: Request; headers?: Headers } | null | undefined;
const inviteToken = (context: HookContext) =>
  context?.request?.headers.get(INVITE_HEADER) ?? context?.headers?.get(INVITE_HEADER) ?? null;

/**
 * The password hash this request has shown it knows the password of. An admin's reset can replace
 * it before the request is done, and must win (ADR 0011).
 */
const verifiedCredential = defineRequestState<string | null>(() => null);

const credentialOf = (userId: string) =>
  and(
    eq(schema.account.userId, userId),
    eq(schema.account.accountId, userId),
    eq(schema.account.providerId, 'credential'),
  );

const passwordReplaced = () =>
  new APIError('UNAUTHORIZED', {
    message: 'Your password was changed or reset meanwhile. Sign in again.',
  });

export const auth = betterAuth({
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  basePath: '/api/auth',
  trustedOrigins: [...NATIVE_APP_ORIGINS, ...env.TRUSTED_ORIGINS],
  database: drizzleAdapter(db, { provider: 'pg', schema }),
  rateLimit: { enabled: env.NODE_ENV === 'production' && env.AUTH_RATE_LIMIT },
  // The rate limit goes by the address `app.ts` reads from the connection, never by a
  // forwarding header as the client sent it.
  advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
    password: {
      hash: hashPassword,
      verify: async (credentials) => {
        const valid = await verifyPassword(credentials);
        if (valid) await verifiedCredential.set(credentials.hash);
        return valid;
      },
    },
  },
  user: {
    additionalFields: {
      role: { type: 'string', defaultValue: 'user', input: false },
    },
  },
  databaseHooks: {
    session: {
      create: {
        after: async (session, context) => {
          const changing = context?.path === '/change-password';
          if (changing || context?.path === '/sign-in/email') {
            // The session is stored, but its token has not been given out. A reset that came
            // before it has replaced the hash; one that comes later deletes the session.
            const [credential] = await db
              .select({ hash: schema.account.password })
              .from(schema.account)
              .where(credentialOf(session.userId));
            if (!credential?.hash || credential.hash !== (await verifiedCredential.get())) {
              await db
                .delete(schema.session)
                .where(
                  and(eq(schema.session.id, session.id), eq(schema.session.userId, session.userId)),
                );
              throw changing
                ? passwordReplaced()
                : new APIError('UNAUTHORIZED', { message: 'Invalid email or password' });
            }
          }
          if (changing) return;
          // Refreshes update the session instead; only a new sign-in advances this timestamp.
          await db
            .update(schema.user)
            .set({
              lastLoginAt: sql`greatest(${schema.user.lastLoginAt}, ${session.createdAt.toISOString()}::timestamptz)`,
            })
            .where(eq(schema.user.id, session.userId));
        },
      },
    },
    account: {
      update: {
        before: async (changes, context) => {
          if (context?.path !== '/change-password' || !changes.password) return;
          const verified = await verifiedCredential.get();
          const userId = context.context.session?.user.id;
          if (!verified || !userId) throw passwordReplaced();
          // Better Auth would write over whatever is there now, such as the password an admin's
          // reset has put in since this one was verified.
          // All at once, or a failure could leave a stranger's app in under the new password.
          await db.transaction(async (tx) => {
            // Keeps a sign-in from adding a session, and an app from being let in, until this is done.
            await tx
              .select({ id: schema.user.id })
              .from(schema.user)
              .where(eq(schema.user.id, userId))
              .for('update');
            const changed = await tx
              .update(schema.account)
              .set({ password: changes.password })
              .where(and(credentialOf(userId), eq(schema.account.password, verified)))
              .returning({ id: schema.account.id });
            if (!changed.length) throw passwordReplaced();
            // Better Auth ended the other sessions before this. A sign-in with the old password can
            // have come in between; from now on one is refused.
            if (context.body?.revokeOtherSessions) {
              await tx.delete(schema.session).where(eq(schema.session.userId, userId));
              await endGrantsOf(tx, userId);
            }
          });
          await verifiedCredential.set(changes.password);
          // Written above. Better Auth must not write it again, over a reset made since.
          return false;
        },
      },
    },
    user: {
      create: {
        // The first account on a self-hosted instance becomes its admin.
        before: async (user, context) => {
          const [row] = await db.select({ total: count() }).from(schema.user);
          const first = row?.total === 0;
          const invite = inviteToken(context);
          // An invite is one account's way past closed registration. A link that is offered
          // has to be good even when registration is open, so it is never quietly reusable.
          if (!first && invite !== null) {
            if (!(await claimInvite(invite))) {
              throw new APIError('FORBIDDEN', {
                message: 'This invite has been used or has expired. Ask the admin for a new one.',
              });
            }
          } else if (!first && env.REGISTRATION === 'closed') {
            throw new APIError('FORBIDDEN', {
              message: 'This server is not accepting new accounts. Ask its admin for an invite.',
            });
          }
          return { data: { ...user, role: first ? 'admin' : 'user' } };
        },
        after: async (user, context) => {
          const invite = inviteToken(context);
          if (invite !== null) await recordInvitedUser(invite, user.id);
          // In a transaction for `walNudge.ts`, as every write to a synced table.
          await db.transaction((tx) =>
            tx.insert(schema.boardColumns).values(
              BOARD_COLUMNS.map((column, index) => ({
                ...column,
                userId: user.id,
                position: `a${index}`,
              })),
            ),
          );
        },
      },
    },
  },
  // A browser's cookie is whichever account signed in last, not the one a page belongs to
  // (ADR 0019), and the bearer plugin leaves it in place when a token is missing or not ours.
  // Emptied rather than removed: Better Auth merges these headers over the request's.
  hooks: {
    before: createAuthMiddleware(async () => ({
      context: { headers: new Headers({ cookie: '' }) },
    })),
  },
  // The Android app runs on a different origin than the server, so it
  // authenticates with a bearer token instead of cookies. Only the signed token a sign-in
  // returns is accepted: the bare one in the session table (and so in a database dump)
  // signs nobody in.
  plugins: [bearer({ requireSignature: true })],
});

export type AuthSession = typeof auth.$Infer.Session;
