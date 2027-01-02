import { and, eq, isNull, lt, notExists, or } from 'drizzle-orm';
import { isRestoring } from '../backups/service';
import { db } from '../db/client';
import { mcpGrants, oauthClients, oauthRequests, oauthTickets } from '../db/schema';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNUSED_CLIENT_MS = 30 * DAY_MS;
/** An app keeps its registration this long after it was last let in, to ask again with. */
const APPROVED_CLIENT_MS = 180 * DAY_MS;

/** Clears away what is over. */
export async function pruneConnectedApps() {
  const now = Date.now();
  // Well past its time, so that no trade that began before it can still be using the row.
  const over = new Date(now - 60 * 60 * 1000);
  await db.delete(oauthRequests).where(lt(oauthRequests.expiresAt, new Date(now)));
  await db.delete(oauthTickets).where(lt(oauthTickets.expiresAt, over));
  // A grant is made together with its code, so one that has no ticket can never be used again.
  await db
    .delete(mcpGrants)
    .where(
      and(
        lt(mcpGrants.createdAt, over),
        notExists(
          db
            .select({ id: oauthTickets.grantId })
            .from(oauthTickets)
            .where(eq(oauthTickets.grantId, mcpGrants.id)),
        ),
      ),
    );
  await db.delete(oauthClients).where(
    and(
      or(
        and(
          isNull(oauthClients.approvedAt),
          lt(oauthClients.createdAt, new Date(now - UNUSED_CLIENT_MS)),
        ),
        lt(oauthClients.approvedAt, new Date(now - APPROVED_CLIENT_MS)),
      ),
      // An app that stays connected by refreshing is never let in again.
      notExists(
        db
          .select({ id: mcpGrants.id })
          .from(mcpGrants)
          .where(eq(mcpGrants.clientId, oauthClients.id)),
      ),
    ),
  );
}

const PRUNE_MS = 10 * 60 * 1000;

/** Clears away every few minutes, until the returned function ends it. */
export function startPruning() {
  const timer = setInterval(() => {
    // A restore replaces these tables, and would fail if the two came to wait for each other.
    if (isRestoring()) return;
    pruneConnectedApps().catch((error: unknown) => {
      const name = error instanceof Error ? error.name : '?';
      console.error(`Could not clear away old sign-ins of connected apps (${name})`);
    });
  }, PRUNE_MS);
  return () => clearInterval(timer);
}
