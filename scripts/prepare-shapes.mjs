/**
 * Has Electric set up every synced table, so that no E2E test is the first to open a shape.
 * `dev.sh e2e` runs it in the app container before Playwright.
 *
 * The first shape on a table makes Electric add the table to its publication and set its replica
 * identity, under an exclusive lock. A write that has already read the table and goes on to write
 * it deadlocks with that, and Postgres fails the write.
 *
 * It asks Electric directly, as the shape proxy does, for a user id that no account has. The
 * proxy would need an account, which tests could see. The empty shapes stay, and with them the
 * tables' place in the publication.
 */
import { setTimeout } from 'node:timers/promises';
import { sql } from '../apps/server/src/db/client.ts';
import { env } from '../apps/server/src/env.ts';
import { SHAPES } from '../apps/server/src/routes/shapes.ts';

const TIMEOUT_MS = 60_000;

/** The synced tables Electric has not finished with. It commits both changes together. */
async function unprepared() {
  const ready = await sql`
    select c.relname
    from pg_publication_tables p
    join pg_class c on c.oid = format('%I.%I', p.schemaname, p.tablename)::regclass
    where p.pubname = 'electric_publication_default' and p.schemaname = 'public'
      and c.relreplident = 'f'`;
  const names = new Set(ready.map((row) => row.relname));
  return [...new Set(Object.values(SHAPES).map(({ table }) => table))].filter(
    (table) => !names.has(table),
  );
}

async function openShape(name, { table, columns }, signal) {
  const url = new URL('/v1/shape', env.ELECTRIC_URL);
  url.searchParams.set('offset', '-1');
  url.searchParams.set('table', table);
  url.searchParams.set('columns', columns.join(','));
  url.searchParams.set('where', 'user_id = $1');
  url.searchParams.set('params[1]', 'prepare-shapes');
  if (env.ELECTRIC_SECRET) url.searchParams.set('secret', env.ELECTRIC_SECRET);
  for (;;) {
    // Electric can still be starting: Compose does not wait until it is ready.
    const response = await fetch(url, { signal }).catch((error) => {
      if (signal.aborted) throw error;
      return null;
    });
    if (response?.ok) return void (await response.text());
    if (response && response.status !== 503) {
      const body = await response.text();
      throw new Error(`Shape ${name}: ${response.status} ${body.slice(0, 500)}`);
    }
    await setTimeout(500, undefined, { signal });
  }
}

try {
  const shapes = Object.entries(SHAPES);
  if (shapes.length === 0) throw new Error('No shapes found in routes/shapes.ts.');
  const before = await unprepared();
  if (before.length > 0) {
    // Electric answers a shape once its table is set up.
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    await Promise.all(shapes.map(([name, shape]) => openShape(name, shape, signal)));
    const missing = await unprepared();
    if (missing.length > 0) {
      throw new Error(`Electric answered but has not set up: ${missing.join(', ')}`);
    }
    console.log(`Electric set up ${before.length} synced tables.`);
  }
} catch (error) {
  console.error('Electric is not ready for the E2E tests.', error);
  process.exitCode = 1;
} finally {
  await sql.end();
}
