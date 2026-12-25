import { eq, sql } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { user } from '../db/schema';

type AdminTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Admins' changes go one at a time, and only while whoever makes one is still an admin. */
export async function lockAdminMutation(tx: AdminTransaction, actorId: string) {
  // An actor deleted or demoted by another request must lose permission before their edit.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('catch-admin-roles'))`);
  const [actor] = await tx.select({ role: user.role }).from(user).where(eq(user.id, actorId));
  return actor?.role === 'admin';
}

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const signedIn = c.get('user');
  if (!signedIn) return c.json({ error: 'Unauthorized' }, 401);
  // Roles can change while a session is open; the database is the authority.
  const [current] = await db.select({ role: user.role }).from(user).where(eq(user.id, signedIn.id));
  if (current?.role !== 'admin') return c.json({ error: 'Admin access required' }, 403);
  await next();
});
