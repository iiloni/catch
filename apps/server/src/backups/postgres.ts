import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { z } from 'zod';
import { connect as openConnection } from '../db/connect';
import type { DatabaseInfo } from './archive';
import { BackupError, CommandError, RolledBackError } from './errors';
import { ANSWER_TIMEOUT_MS, LOCK_TIMEOUT_MS } from './lockTimeout';

/**
 * How soon Postgres lets go of a connection whose other end is gone. One that is cut off, or killed
 * with its machine, does not close its own, and Postgres would keep a restore's locks on every
 * table for two hours, with nobody able to start Catch. Shorter in all than the wait for a lock.
 * Keepalives are for a connection that is quiet. One with an answer still under way sends none, and
 * would be tried for a quarter of an hour without the last of these, in milliseconds.
 */
const LOST_CLIENT = {
  tcp_keepalives_idle: 20,
  tcp_keepalives_interval: 10,
  tcp_keepalives_count: 3,
  tcp_user_timeout: 50_000,
};

const settings = (set: string, values: Record<string, number>) =>
  Object.entries(values)
    .map(([name, value]) => `${set} ${name} = ${value};\n`)
    .join('');

const SESSION = { lock_timeout: LOCK_TIMEOUT_MS, ...LOST_CLIENT };
/**
 * Also finds out whether Postgres is there. A proxy that takes connections and closes them, as it has
 * none to pass them on to, would be tried again without end. This gives the connection up instead.
 */
async function applySettings(sql: postgres.Sql) {
  const unanswered = setTimeout(() => void sql.end({ timeout: 0 }), ANSWER_TIMEOUT_MS);
  try {
    await sql.unsafe(settings('SET', SESSION));
  } finally {
    clearTimeout(unanswered);
  }
}

/** What this server's connections are called, and those of the Postgres tools that it runs. */
const NAME = 'catch-backup';

// Each step opens its own connection instead of the server's pool: the CLI runs these with
// no server, and a restore points one at a scratch database. It stays open until it is ended:
// a restore's own says that its scratch database is in use (`dropLeftScratch`). The settings
// follow in a statement: a pooler such as PgBouncer refuses a connection that starts with them.
// One that was cut off starts anew without them, so they are applied again after a long wait.
async function connect(url: string, name = NAME) {
  const target = new URL(url);
  // One in the URL would win over the name given here.
  target.searchParams.delete('application_name');
  const sql = openConnection(target.href, {
    max: 1,
    max_lifetime: null,
    onnotice: () => {},
    connection: { application_name: name },
  });
  try {
    await applySettings(sql);
  } catch (error) {
    await close(sql);
    throw error;
  }
  return sql;
}

/**
 * Ends a connection within seconds. One that was cut off while it waited for an answer, and cannot
 * connect again, would otherwise never say that it ended. The restore would never be over, and the
 * server would turn everyone away until it was started again.
 */
const close = (sql: postgres.Sql) => sql.end({ timeout: 5 });

/** The connection as libpq's environment, which keeps the password out of process arguments. */
function connectionEnv(url: string): NodeJS.ProcessEnv {
  const parsed = new URL(url);
  const sslmode = parsed.searchParams.get('sslmode');
  return {
    ...process.env,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || '5432',
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: decodeURIComponent(parsed.pathname.slice(1)),
    PGAPPNAME: NAME,
    ...(sslmode ? { PGSSLMODE: sslmode } : {}),
  };
}

function withDatabase(url: string, name: string, login?: { user: string; password: string }) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  if (login) {
    parsed.username = login.user;
    parsed.password = login.password;
  }
  return parsed.toString();
}

/**
 * Sessions stay out of backups, and out of what a restore loads from an older backup that
 * has them: a backup is a file that gets copied around, and a session is a way in. So is a
 * connected app, and what is left of its sign-in (ADR 0026). The tables themselves are kept,
 * so a restore leaves everyone to sign in again, and to connect their apps again.
 */
const WITHOUT_WAYS_IN = [
  'session',
  'mcp_grants',
  'oauth_tickets',
  'oauth_clients',
  'oauth_requests',
].map((table) => `--exclude-table-data=public.${table}`);

const UNSAFE_ROLE =
  'The database user can make roles or reach the database host’s files or programs, which a backup could misuse. Restore with a superuser, or with a user that has none of those powers.';

const WATCH_MS = 200;

/** Runs a command, and stops it once `allowed` rejects, with what that says. */
function run(
  command: string,
  args: string[],
  url: string,
  allowed?: () => Promise<unknown>,
  onOutput?: (chunk: Buffer) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env: connectionEnv(url),
      stdio: ['ignore', onOutput ? 'pipe' : 'ignore', 'pipe'],
    });
    if (onOutput) child.stdout?.on('data', onOutput);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    let stopped: { reason: unknown } | null = null;
    const watch =
      allowed &&
      setInterval(() => {
        allowed().catch((reason: unknown) => {
          stopped ??= { reason };
          child.kill();
        });
      }, WATCH_MS);
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        new BackupError(
          error.code === 'ENOENT'
            ? `${command} is not installed. Backups need the PostgreSQL client tools.`
            : `${command} could not run: ${error.message}`,
        ),
      ),
    );
    child.on('close', (code) => {
      clearInterval(watch);
      if (stopped) reject(stopped.reason);
      else if (code === 0) resolve();
      else
        reject(
          new CommandError(`${command} failed: ${stderr.trim() || `exit code ${code}`}`, code),
        );
    });
  });
}

/** Whether the database has been migrated at all. A new server's has not. */
export async function hasCatchData(url: string) {
  const sql = await connect(url);
  try {
    const [row] = await sql<{ found: boolean }[]>`
      SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS found`;
    return row?.found === true;
  } finally {
    await close(sql);
  }
}

/** What a backup's manifest says about the database, read when the backup starts. */
export async function databaseInfo(url: string): Promise<DatabaseInfo & { size: number }> {
  if (!(await hasCatchData(url))) throw new BackupError('This server has no data to back up yet.');
  const sql = await connect(url);
  try {
    const [version] = await sql<{ version: string }[]>`
      SELECT current_setting('server_version') AS version`;
    const [migrations] = await sql<{ count: number; latest: string | null }[]>`
      SELECT count(*)::int AS count, max(created_at)::text AS latest
      FROM drizzle.__drizzle_migrations`;
    // Counted for the admin's benefit only, and before this build's migrations have run: a
    // table an older version did not have counts as empty rather than failing the backup.
    const count = async (table: string, where = sql`TRUE`) => {
      const [found] = await sql<{ found: boolean }[]>`
        SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS found`;
      if (!found?.found) return 0;
      const [row] = await sql<{ total: number }[]>`
        SELECT count(*)::int AS total FROM ${sql(table)} WHERE ${where}`;
      return row?.total ?? 0;
    };
    return {
      postgres: version?.version ?? 'unknown',
      migrations: migrations?.count ?? 0,
      latestMigration: migrations?.latest ? Number(migrations.latest) : null,
      users: await count('user'),
      notes: await count('notes'),
      attachments: await count('attachments', sql`status = 'ready' AND deleted_at IS NULL`),
      size: await databaseSize(sql),
    };
  } finally {
    await close(sql);
  }
}

/** The size on disk in bytes of a database, indexes included: the connection's own, or by name. */
async function databaseSize(sql: postgres.Sql, name?: string) {
  const [row] = await sql<{ size: string }[]>`
    SELECT pg_database_size(${name ?? sql`current_database()`})::text AS size`;
  return Number(row?.size ?? 0);
}

/**
 * What tells where Postgres runs and keeps its data, or null when the database user may not read
 * the files that do. Only a superuser may, like that of the supplied Compose file.
 */
export async function serverPlace(url: string) {
  const sql = await connect(url);
  try {
    const [role] = await sql<{ superuser: boolean }[]>`
      SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`;
    if (!role?.superuser) return null;
    const [place] = await sql<{ bootId: string; mountinfo: string; dataDirectory: string }[]>`
      SELECT pg_read_file('/proc/sys/kernel/random/boot_id', 0, 100) AS "bootId",
        pg_read_file('/proc/self/mountinfo', 0, 1000000) AS mountinfo,
        current_setting('data_directory') AS "dataDirectory"`;
    return place ?? null;
  } finally {
    await close(sql);
  }
}

const journalSchema = z.object({ entries: z.array(z.object({ when: z.number().int() })) });

/** When this build's newest migration was generated. A backup past it came from a newer Catch. */
export async function latestKnownMigration(migrationsFolder: string) {
  const journal = journalSchema.parse(
    JSON.parse(await readFile(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')),
  );
  return Math.max(0, ...journal.entries.map((entry) => entry.when));
}

/**
 * Dumps the whole database in pg_dump's custom format, which is compressed. How large that gets is
 * not known ahead, so `hasRoom` is asked all along, and stops it by rejecting.
 */
export async function dumpDatabase(url: string, file: string, hasRoom?: () => Promise<unknown>) {
  await run(
    'pg_dump',
    [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      // Electric's publication belongs to the running server, not to the data.
      '--no-publications',
      '--no-subscriptions',
      `--lock-wait-timeout=${LOCK_TIMEOUT_MS}`,
      ...WITHOUT_WAYS_IN,
      '--file',
      file,
    ],
    url,
    hasRoom,
  );
  // Reading the dump's table of contents catches one that pg_dump left unfinished.
  await run('pg_restore', ['--list', '--file', '/dev/null', file], url);
  if ((await stat(file)).size === 0) throw new BackupError('pg_dump wrote an empty dump.');
}

/**
 * The size of a dump's rows as text, which is read and not written anywhere. A dump is compressed,
 * and may hold a hundred times its own size.
 */
export async function rowsAsText(url: string, file: string) {
  let bytes = 0;
  await run('pg_restore', ['--data-only', '--file', '-', file], url, undefined, (chunk) => {
    bytes += chunk.byteLength;
  });
  return bytes;
}

async function publicTables(sql: postgres.Sql) {
  const rows = await sql<{ name: string }[]>`
    SELECT format('%I.%I', schemaname, tablename) AS name
    FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
  return rows.map((row) => row.name);
}

/**
 * The free space that a restore takes, as multiples of the size of its data: for all of it, once
 * the scratch database is loaded, and once the rows are written out as text. On top come the dump
 * and the safety backup. Postgres logs every row twice and keeps that until Electric has read it,
 * and sets the rows aside for Electric on disk as well. Measured at 5.4, 3.6 and 3.0 at most
 * (docs/backups.md). The parts are for when Postgres is on a disk of its own: `files` is the rows
 * as text, up to 1.25 times, and `database` the rest, up to 4.8 and then 3.1.
 *
 * Text that repeats itself, as logs do, takes far less in the database than written out, which
 * happens once. So the rows are counted, and where they take more than that, a restore asks for
 * them and for `database` on top, of which such data took 5.1 and then 3.1 times.
 *
 * `loading` asks for as much as `loaded` all along, for what is there by then. That stops a backup
 * that turns out larger than `start` was told while there is still room to spare.
 */
export const ROOM = {
  start: { all: 6, files: 2, database: 5.5 },
  loading: { all: 4, files: 2, database: 3.5 },
  loaded: { all: 4, files: 2, database: 3.5 },
  written: { all: 3.5, files: 1, database: 3.5 },
};
export type RestoreStage = keyof typeof ROOM;

const SCRATCH = /^catch_restore_[0-9a-f]{12}$/;

/**
 * Drops the scratch databases, and their roles, of restores that were killed before they could:
 * each is a whole copy of everyone's data. A restore under way holds a connection by the name of
 * its own, which other servers on the same Postgres are seen by too, and others to the scratch
 * database, so that losing one of them does not make it look left behind. Anyone else's connection
 * there, or one that a pooler keeps for later, does not make it one in use.
 */
export async function dropLeftScratch(url: string) {
  const sql = await connect(url);
  try {
    const left = await sql<{ name: string; database: boolean }[]>`
      SELECT name, database FROM (
        SELECT datname AS name, true AS database FROM pg_database
        WHERE pg_has_role(current_user, datdba, 'MEMBER')
        UNION ALL
        SELECT rolname, false FROM pg_roles
        WHERE (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
      ) AS found
      WHERE name LIKE 'catch_restore_%'
        AND NOT EXISTS (
          SELECT FROM pg_stat_activity
          WHERE application_name = name
            OR datname = name AND application_name = ${NAME}
              AND (state IS DISTINCT FROM 'idle' OR state_change > now() - interval '1 minute'))
      ORDER BY database DESC`;
    for (const { name, database } of left) {
      if (!SCRATCH.test(name)) continue;
      await sql.unsafe(
        database
          ? `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`
          : `DROP ROLE IF EXISTS "${name}"`,
      );
    }
  } finally {
    await close(sql);
  }
}

/**
 * Replaces the database's rows with a dump's, in three steps:
 *
 * 1. Load the dump into a scratch database and migrate it to this build's schema. A damaged
 *    dump or a failing migration stops here, with the live database untouched.
 *    A dump is SQL, and an uploaded one is whatever its author wrote. The server's own role
 *    is usually the cluster's superuser, which could run programs on the database host, so
 *    the dump is loaded, migrated and read back by a role made for this one restore that
 *    owns the scratch database and nothing else.
 * 2. Copy the scratch database's rows out.
 * 3. In one transaction, truncate the live tables and load those rows.
 *
 * The live tables are emptied and refilled rather than dropped and recreated because Electric
 * follows tables by identity. A truncate reaches it through replication and invalidates
 * every shape, so each device re-syncs; a dropped table would leave it serving stale logs.
 */
export async function restoreDatabase(
  url: string,
  dumpFile: string,
  {
    workDir,
    migrationsFolder,
    migrated,
    hasRoom = async () => {},
    beforeReplace,
  }: {
    workDir: string;
    migrationsFolder: string;
    /** Whether the live database has this build's schema already. */
    migrated?: boolean;
    /** Rejects when there is too little room for the rest of a restore of this much data. */
    hasRoom?: (stage: RestoreStage, size: number) => Promise<unknown>;
    /**
     * Runs once the dump has proved good, just before the live rows are replaced, with the
     * attachments whose files the new rows expect.
     */
    beforeReplace?: (attachments: string[]) => Promise<unknown>;
  },
) {
  const scratchName = `catch_restore_${randomBytes(6).toString('hex')}`;
  const live = await connect(url, scratchName);
  let scratchUrl = withDatabase(url, scratchName);
  let sandboxed = false;
  let scratch: postgres.Sql | undefined;
  try {
    try {
      const [role] = await live<{ superuser: boolean; powerful: boolean }[]>`
        SELECT rolsuper AS superuser,
          rolcreaterole
            OR pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER')
            OR pg_has_role(current_user, 'pg_write_server_files', 'MEMBER')
            OR pg_has_role(current_user, 'pg_read_server_files', 'MEMBER') AS powerful
        FROM pg_roles WHERE rolname = current_user`;
      // A plain role has no such powers to keep from the dump, and cannot make another. One
      // that reaches the host's files or programs without being a superuser cannot hand
      // the dump to a lesser role either, so it does not restore at all.
      if (role && !role.superuser && role.powerful) throw new BackupError(UNSAFE_ROLE);
      if (role?.superuser) {
        const password = randomBytes(24).toString('hex');
        await live.unsafe(`CREATE ROLE "${scratchName}" LOGIN PASSWORD '${password}'`);
        sandboxed = true;
        scratchUrl = withDatabase(url, scratchName, { user: scratchName, password });
      }
      await live.unsafe(
        `CREATE DATABASE "${scratchName}"${sandboxed ? ` OWNER "${scratchName}"` : ''}`,
      );
      // For the Postgres tools, which set none of these. One that is cut off would count as using
      // it for two hours.
      await live.unsafe(settings(`ALTER DATABASE "${scratchName}" SET`, LOST_CLIENT));
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError(
        `Restoring needs a scratch database, which the database user could not create: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    // Held from here on, beside the one that has its name (`dropLeftScratch`).
    scratch = await connect(scratchUrl).catch((error: unknown) => {
      throw new BackupError(
        `Restoring needs a scratch database, which turned the server away: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    let loaded = 0;
    let measuring = false;
    const roomToLoad = () => {
      // Not waited for: the disk is looked at also when Postgres is slow to say, or cannot.
      if (!measuring) {
        measuring = true;
        databaseSize(live, scratchName)
          .then((bytes) => {
            loaded = bytes;
          })
          .catch(() => {})
          .finally(() => {
            measuring = false;
          });
      }
      return hasRoom('loading', loaded);
    };
    // Without a superuser to make a sandbox role, the dump is loaded as the live database's
    // owner, and SQL written to do harm can reach that database. docs/backups.md says so.
    await run(
      'pg_restore',
      ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', scratchName, dumpFile],
      scratchUrl,
      roomToLoad,
    );

    // It had nothing to do for a while. One that was cut off meanwhile starts anew, without these.
    await applySettings(scratch);
    await migrate(drizzle(scratch), { migrationsFolder });
    const restored = await publicTables(scratch);
    // Now it is certain, also for a backup that does not say.
    const size = await databaseSize(scratch);
    await hasRoom('loaded', size);

    const dataFile = join(workDir, 'data.sql');
    await run(
      'pg_dump',
      [
        '--data-only',
        '--schema=public',
        '--no-owner',
        '--no-privileges',
        ...WITHOUT_WAYS_IN,
        '--file',
        dataFile,
      ],
      scratchUrl,
      () => hasRoom('written', size),
    );
    await hasRoom('written', size);

    // It may have been cut off while the dump loaded, and again during what comes before replacing.
    await applySettings(live);
    const matchingTables = async () => {
      const tables = await publicTables(live);
      if (tables.join() !== restored.join()) {
        throw new BackupError('The backup’s tables do not match this version of Catch.');
      }
      return tables;
    };
    if (migrated) await matchingTables();
    await beforeReplace?.(await listedAttachments(scratchUrl));
    await applySettings(live);
    // The server's database is migrated already. A new server's (the CLI on a fresh host)
    // has no tables to restore into yet, and one that is behind is backed up as it is first.
    await migrate(drizzle(live), { migrationsFolder });
    const tables = await matchingTables();
    const clearFile = join(workDir, 'clear.sql');
    await writeFile(
      clearFile,
      [
        settings('SET LOCAL', SESSION),
        tables.length > 0 ? `TRUNCATE TABLE ${tables.join(', ')} CASCADE;\n` : '',
      ].join(''),
    );
    await run(
      'psql',
      [
        '--no-psqlrc',
        '--quiet',
        '--single-transaction',
        '--set',
        'ON_ERROR_STOP=1',
        '--file',
        clearFile,
        '--file',
        dataFile,
      ],
      url,
    ).catch((error: unknown) => {
      // psql's code for giving up on a script, whose one transaction then never commits. After a
      // lost connection, which has another code, nobody knows.
      throw error instanceof CommandError && error.code === 3
        ? new RolledBackError(error.message)
        : error;
    });
  } finally {
    if (scratch) await close(scratch);
    // Each after an answer, without which it could wait for good, for a proxy that has no Postgres.
    // The first try for one may only find out that the connection was cut off before.
    const drop = (what: string) =>
      applySettings(live)
        .catch(() => applySettings(live))
        .then(() =>
          live.unsafe(
            `DROP ${what} IF EXISTS "${scratchName}"${what === 'DATABASE' ? ' WITH (FORCE)' : ''}`,
          ),
        )
        .catch((error: unknown) =>
          console.error(`Could not drop ${what.toLowerCase()} ${scratchName}`, error),
        );
    await drop('DATABASE');
    if (sandboxed) await drop('ROLE');
    await close(live);
  }
}

/**
 * The attachments the database lists as uploaded, to tell which have no file on disk. In a scratch
 * database even a column's type is up to the backup's author, and these ids become paths.
 */
export async function listedAttachments(url: string) {
  const sql = await connect(url);
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM attachments WHERE status = 'ready' AND deleted_at IS NULL`;
    const ids = rows.map((row) => row.id);
    if (!z.array(z.guid()).safeParse(ids).success) {
      throw new BackupError('The backup’s attachments are damaged.');
    }
    return ids;
  } finally {
    await close(sql);
  }
}
