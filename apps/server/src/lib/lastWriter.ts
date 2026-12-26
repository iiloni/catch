import { getTableColumns, or, type SQL, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

/**
 * Selects the transaction that last wrote a row, as `appliedTxid` names it (`txidResponseSchema`).
 * It is a number that Electric streams only if the row was written by the transaction itself and
 * not in a savepoint, which has a number of its own: never nest `tx.transaction` around a write to
 * a synced row or to `history_origins`. A write that changes no synced column takes the row over
 * too, though it never streams, so skip those (`differs`). After a restore it is the restore's,
 * which the new snapshot has.
 */
export const lastWriter = (table: PgTable) => sql<number>`${table}.xmin::text`.mapWith(Number);

/** The rows that these values would change. */
export function differs(table: PgTable, values: Record<string, unknown>): SQL {
  const changed = Object.entries(getTableColumns(table))
    .filter(([key]) => values[key] !== undefined)
    .map(([key, column]) => sql`${column} IS DISTINCT FROM ${sql.param(values[key], column)}`);
  return or(...changed) ?? sql`false`;
}
