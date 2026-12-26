import { sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

/**
 * Selects the transaction that last wrote a row, as `appliedTxid` names it (`txidResponseSchema`).
 * It is a number that Electric streams only if the row was written by the transaction itself and
 * not in a savepoint, which has a number of its own: never nest `tx.transaction` around a write to
 * a synced row or to `history_origins`. A write that changes nothing takes the row over too, though
 * it never streams, so skip those. After a restore it is the restore's, which the new snapshot has.
 */
export const lastWriter = (table: PgTable) => sql<number>`${table}.xmin::text`.mapWith(Number);
