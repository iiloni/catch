import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  rename as moveFile,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrationsFolder } from '../db/migrations';
import { DATABASE, extractFile, openArchive, writeArchive } from './archive';
import { backUpBeforeUpdate, finishUpdate } from './beforeUpdate';
import { directoryBesideDatabase } from './databaseDisk';
import { createBackup, restoreBackup } from './operations';
import { databaseInfo, dropLeftScratch, restoreDatabase } from './postgres';
import { type BackupConfig, listBackups } from './store';

vi.mock('./databaseDisk', async (actual) => {
  const module = await actual<typeof import('./databaseDisk')>();
  return { ...module, directoryBesideDatabase: vi.fn(module.directoryBesideDatabase) };
});
vi.mock('./postgres', async (actual) => {
  const module = await actual<typeof import('./postgres')>();
  return { ...module, restoreDatabase: vi.fn(module.restoreDatabase) };
});
vi.mock('./lockTimeout', () => ({ LOCK_TIMEOUT_MS: 2000, ANSWER_TIMEOUT_MS: 5000 }));
vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>();
  return {
    ...fs,
    statfs: vi.fn(fs.statfs),
    stat: vi.fn(fs.stat),
    writeFile: vi.fn(fs.writeFile),
  };
});

/**
 * Backs up and restores real databases with the real pg_dump, pg_restore and psql. It needs
 * a Postgres server to make databases on, which `./scripts/dev.sh check` has.
 */
const serverUrl = process.env.BACKUP_TEST_DATABASE_URL ?? '';
const available = serverUrl !== '' && spawnSync('pg_dump', ['--version']).status === 0;

const { stat: realStat, writeFile: realWriteFile } =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

const NOTE = '0199a0a0-0000-7000-8000-00000000000a';
const ROOT = '0199a0a0-0000-7000-8000-00000000000c';
const CHILD = '0199a0a0-0000-7000-8000-00000000000d';
const FILE = '0199a0a0-0000-7000-8000-00000000000b';
/** What lets someone in, which a backup must not hold and a restore must not bring back. */
const WAYS_IN = ['session', 'mcp_grants', 'oauth_tickets', 'oauth_clients', 'oauth_requests'];
const connect = (url: string) => postgres(url, { max: 1, onnotice: () => {} });

describe.skipIf(!available)('backing up and restoring a database', () => {
  const suffix = randomBytes(6).toString('hex');
  const databases = [`catch_test_${suffix}`, `catch_test_${suffix}_new`];
  const urlOf = (name: string) => {
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    return url.toString();
  };
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let config: BackupConfig;

  const notes = async () =>
    (await sql`SELECT search_text FROM notes ORDER BY 1`).map((row) => row.search_text);
  const users = async () => (await sql`SELECT id FROM "user" ORDER BY 1`).map((row) => row.id);

  beforeAll(async () => {
    admin = connect(serverUrl);
    for (const name of databases) await admin.unsafe(`CREATE DATABASE "${name}"`);
    dir = await mkdtemp(join(tmpdir(), 'catch-restore-'));
    config = {
      databaseUrl: urlOf(databases[0]!),
      attachmentsDir: join(dir, 'attachments'),
      backupsDir: join(dir, 'backups'),
      migrationsFolder,
      secret: 'a-secret',
      appVersion: '0.5.0',
    };
    await mkdir(config.attachmentsDir);
    await mkdir(config.backupsDir);

    sql = connect(config.databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder });
    await sql`INSERT INTO "user" (id, name, email) VALUES ('ada', 'Ada', 'ada@example.com')`;
    await sql`
      INSERT INTO notes (id, user_id, content, search_text, position)
      VALUES (${NOTE}, 'ada', ${JSON.stringify([{ type: 'paragraph' }])}::jsonb, 'kept', 'a0')`;
    await sql`
      INSERT INTO attachments (id, user_id, note_id, name, mime_type, size, kind, status)
      VALUES (${FILE}, 'ada', ${NOTE}, 'photo.png', 'image/png', 5, 'image', 'ready')`;
    await sql`
      INSERT INTO session (id, expires_at, token, user_id)
      VALUES ('session', now() + interval '1 day', 'a-way-in', 'ada')`;
    await sql`
      INSERT INTO mcp_grants (id, user_id, name, client_id, client_name, access)
      VALUES (${NOTE}, 'ada', 'App', 'client', 'App', 'write')`;
    await sql`
      INSERT INTO oauth_tickets (digest, grant_id, kind, expires_at)
      VALUES ('a-way-in', ${NOTE}, 'access', now() + interval '1 day')`;
    await sql`INSERT INTO oauth_clients (id, name, redirects) VALUES ('client', 'a-way-in', '[]')`;
    await sql`
      INSERT INTO oauth_requests (id, browser_digest, client_id, client_name, redirect, challenge, expires_at)
      VALUES (${NOTE}, 'a-way-in', 'client', 'App', '', '', now() + interval '1 day')`;
    await sql`INSERT INTO tags (id, user_id, name, color, icon) VALUES (${ROOT}, 'ada', 'Work', 'blue', 'briefcase')`;
    await sql`INSERT INTO tags (id, user_id, name, parent_id) VALUES (${CHILD}, 'ada', 'Catch', ${ROOT})`;
    await sql`INSERT INTO note_tags (id, user_id, primary_tag_id, secondary_tag_ids) VALUES (${NOTE}, 'ada', ${CHILD}, ${JSON.stringify([ROOT])}::jsonb)`;
    await writeFile(join(config.attachmentsDir, FILE), 'photo');
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    for (const name of databases) {
      await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  /** What changes after a backup: a note goes, a user arrives, a file is lost. */
  async function change() {
    await sql`DELETE FROM notes`;
    await sql`DELETE FROM tags`;
    await sql`INSERT INTO "user" (id, name, email) VALUES ('eve', 'Eve', 'eve@example.com')`;
    await rm(join(config.attachmentsDir, FILE), { force: true });
  }

  it('puts back every row and file, and keeps the database it replaced', async () => {
    const name = await createBackup(config, { kind: 'manual', includeAttachments: true });
    const [backup] = await listBackups(config);
    expect(backup).toMatchObject({
      name,
      kind: 'manual',
      appVersion: '0.5.0',
      users: 1,
      notes: 1,
      attachments: 1,
      includesAttachments: true,
      problem: null,
    });

    await change();
    const outcome = await restoreBackup(config, join(config.backupsDir, name));
    expect(await notes()).toEqual(['kept']);
    expect(await users()).toEqual(['ada']);
    expect(await sql`SELECT id, parent_id, color, icon FROM tags ORDER BY id`).toEqual([
      { id: ROOT, parent_id: null, color: 'blue', icon: 'briefcase' },
      { id: CHILD, parent_id: ROOT, color: null, icon: null },
    ]);
    expect(await sql`SELECT id, primary_tag_id, secondary_tag_ids FROM note_tags`).toEqual([
      { id: NOTE, primary_tag_id: CHILD, secondary_tag_ids: [ROOT] },
    ]);
    expect(await readFile(join(config.attachmentsDir, FILE), 'utf8')).toBe('photo');
    expect(outcome.missingAttachments).toBe(0);
    // Sessions are not in the backup, so the ones from before the restore are gone too.
    for (const table of WAYS_IN)
      expect(await sql`SELECT 1 FROM ${sql(table)}`, table).toHaveLength(0);
    // The role that loaded the dump goes with its scratch database.
    expect(
      await admin`SELECT rolname FROM pg_roles WHERE rolname LIKE 'catch_restore_%'`,
    ).toHaveLength(0);

    // The state the restore replaced can itself be restored.
    expect(outcome.safetyBackup).toMatch(/-pre-restore\.zip$/);
    await restoreBackup(config, join(config.backupsDir, outcome.safetyBackup!));
    expect(await notes()).toEqual([]);
    expect(await users()).toEqual(['ada', 'eve']);
    await restoreBackup(config, join(config.backupsDir, name));
    expect(await notes()).toEqual(['kept']);
  }, 120_000);

  it('says which attachments a database-only backup has no files for', async () => {
    const name = await createBackup(config, { kind: 'update', includeAttachments: false });
    await change();
    const outcome = await restoreBackup(config, join(config.backupsDir, name));
    expect(await notes()).toEqual(['kept']);
    expect(outcome.missingAttachments).toBe(1);
    await writeFile(join(config.attachmentsDir, FILE), 'photo');
  }, 120_000);

  it('restores onto a new server, whose database is empty', async () => {
    const name = await createBackup(config, { kind: 'manual', includeAttachments: true });
    const fresh: BackupConfig = {
      ...config,
      databaseUrl: urlOf(databases[1]!),
      attachmentsDir: join(dir, 'new-attachments'),
    };
    const outcome = await restoreBackup(fresh, join(config.backupsDir, name));
    expect(outcome).toMatchObject({ safetyBackup: null, missingAttachments: 0 });
    expect(await readFile(join(fresh.attachmentsDir, FILE), 'utf8')).toBe('photo');
    const restored = connect(fresh.databaseUrl);
    try {
      expect(await restored`SELECT id FROM notes`).toHaveLength(1);
    } finally {
      await restored.end();
    }
  }, 120_000);

  it('leaves the database alone when the backup is damaged or from a newer Catch', async () => {
    const name = await createBackup(config, { kind: 'manual', includeAttachments: false });
    const path = join(config.backupsDir, name);
    await change();
    const safetyBackups = (await listBackups(config)).filter(
      (backup) => backup.kind === 'pre-restore',
    );

    const older = join(dir, 'older-migrations');
    await mkdir(join(older, 'meta'), { recursive: true });
    await writeFile(
      join(older, 'meta', '_journal.json'),
      JSON.stringify({ entries: [{ when: 1 }] }),
    );
    await expect(restoreBackup({ ...config, migrationsFolder: older }, path)).rejects.toThrow(
      /newer version of Catch/,
    );

    const bytes = await readFile(path);
    bytes.write('XXXX', bytes.indexOf('PGDMP') + 100);
    const damaged = join(dir, 'damaged.zip');
    await writeFile(damaged, bytes);
    await expect(restoreBackup(config, damaged)).rejects.toThrow(/does not match its checksum/);

    // An older Catch started on a database a newer one has migrated: its rows would land in
    // a schema it does not know.
    await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('later', 9999999999999)`;
    await expect(restoreBackup(config, path)).rejects.toThrow(/migrated by a newer version/);
    await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = 'later'`;

    expect(await notes()).toEqual([]);
    expect(await users()).toEqual(['ada', 'eve']);
    expect((await listBackups(config)).filter((backup) => backup.kind === 'pre-restore')).toEqual(
      safetyBackups,
    );
  }, 120_000);

  it('does not load a dump as a role that reaches the host without being a superuser', async () => {
    const role = `catch_test_${suffix}_role`;
    const database = `catch_test_${suffix}_owned`;
    await admin.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD 'secret' CREATEDB`);
    await admin.unsafe(`GRANT pg_read_server_files TO "${role}"`);
    await admin.unsafe(`CREATE DATABASE "${database}" OWNER "${role}"`);
    try {
      const url = new URL(urlOf(database));
      url.username = role;
      url.password = 'secret';
      await expect(
        restoreDatabase(url.toString(), join(dir, 'unused.dump'), {
          workDir: dir,
          migrationsFolder,
        }),
      ).rejects.toThrow(/Restore with a superuser/);
      expect(
        await admin`SELECT datname FROM pg_database WHERE datname LIKE 'catch_restore_%'`,
      ).toHaveLength(0);
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS "${role}"`);
    }
  }, 60_000);

  it('backs up before an update, once', async () => {
    const backupsDir = join(dir, 'update-backups');
    await mkdir(backupsDir);
    const updating = { ...config, backupsDir };
    // Up to date, and the first start of this release: nothing to protect.
    expect(await backUpBeforeUpdate(updating, 2)).toBeNull();
    await finishUpdate(updating);
    expect(await backUpBeforeUpdate(updating, 2)).toBeNull();

    const next = { ...updating, appVersion: '0.6.0' };
    const name = await backUpBeforeUpdate(next, 2);
    expect(name).toMatch(/-update\.zip$/);
    expect((await stat(join(backupsDir, name!))).size).toBeGreaterThan(0);
    // Started again at once, as after a crash: the backup just made stands.
    expect(await backUpBeforeUpdate(next, 2)).toBeNull();

    // A migration this database has not had counts as an update whatever the version says.
    await sql`DELETE FROM drizzle.__drizzle_migrations
      WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)`;
    const later = Date.now() + 60 * 60 * 1000;
    expect(await backUpBeforeUpdate({ ...next, appVersion: null }, 2, later)).toMatch(
      /-update(-1)?\.zip$/,
    );
  }, 120_000);
});

describe.skipIf(!available)('what a restore or an update must not lose', () => {
  const suffix = randomBytes(6).toString('hex');
  const databases = [`catch_test_${suffix}_live`];
  const urlOf = (name: string) => {
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    return url.toString();
  };
  const databaseOnly = { kind: 'manual', includeAttachments: false } as const;
  const everything = { kind: 'manual', includeAttachments: true } as const;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let config: BackupConfig;

  const at = (name: string) => join(config.backupsDir, name);
  const file = () => join(config.attachmentsDir, FILE);
  const content = () => readFile(file(), 'utf8').catch(() => null);
  const notes = async () =>
    (await sql`SELECT search_text FROM notes ORDER BY 1`).map((row) => row.search_text);
  const rename = (text: string) => sql`UPDATE notes SET search_text = ${text}`;
  const safetyBackups = async () =>
    (await listBackups(config))
      .filter(({ kind }) => kind === 'pre-restore')
      .map(({ name }) => name);
  /** The databases and roles a restore works in, which none may leave behind. */
  const scratch = async () =>
    (
      await admin`
        SELECT datname AS name FROM pg_database WHERE datname LIKE 'catch_restore_%'
        UNION ALL SELECT rolname FROM pg_roles WHERE rolname LIKE 'catch_restore_%'`
    ).map(({ name }) => name as string);
  /**
   * Looks for what restores left, for as long as another look is dropping the same. The stack's own
   * server looks too in its first minutes. Postgres then fails one of the two ("could not find tuple
   * for role"), or one gives up its wait for the lock.
   */
  async function clearUp(url = config.databaseUrl) {
    for (const end = Date.now() + 20_000; ; ) {
      try {
        return await dropLeftScratch(url);
      } catch (error) {
        const code = error instanceof postgres.PostgresError ? error.code : '';
        if (!['XX000', '55P03'].includes(code) || Date.now() > end) throw error;
      }
    }
  }
  /** Holds a scratch database as a restore under way does, also another server's on this Postgres. */
  const named = (name: string) =>
    postgres(serverUrl, { max: 1, connection: { application_name: name } });
  /** Ends such a hold, and waits until Postgres has noticed. */
  async function letGo(name: string, holder: postgres.Sql) {
    await holder.end();
    await expect
      .poll(() => admin`SELECT 1 FROM pg_stat_activity WHERE application_name = ${name}`)
      .toHaveLength(0);
  }
  /** A session that has a table in use until it is ended. */
  async function hold(statement: string) {
    const holder = connect(config.databaseUrl);
    await holder.unsafe(`BEGIN; ${statement}`);
    return holder;
  }

  beforeAll(async () => {
    admin = connect(serverUrl);
    await admin.unsafe(`CREATE DATABASE "${databases[0]}"`);
    dir = await mkdtemp(join(tmpdir(), 'catch-safety-'));
    config = {
      databaseUrl: urlOf(databases[0]!),
      attachmentsDir: join(dir, 'attachments'),
      backupsDir: join(dir, 'backups'),
      migrationsFolder,
      secret: 'a-secret',
      appVersion: '0.5.0',
    };
    sql = connect(config.databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder });
  }, 60_000);

  beforeEach(async () => {
    for (const path of [config.attachmentsDir, config.backupsDir]) {
      await rm(path, { recursive: true, force: true });
      await mkdir(path);
    }
    await writeFile(file(), 'photo');
    await sql`TRUNCATE "user" CASCADE`;
    await sql`INSERT INTO "user" (id, name, email) VALUES ('ada', 'Ada', 'ada@example.com')`;
    await sql`
      INSERT INTO notes (id, user_id, content, search_text, position)
      VALUES (${NOTE}, 'ada', ${JSON.stringify([{ type: 'paragraph' }])}::jsonb, 'kept', 'a0')`;
    await sql`
      INSERT INTO attachments (id, user_id, note_id, name, mime_type, size, kind, status)
      VALUES (${FILE}, 'ada', ${NOTE}, 'photo.png', 'image/png', 5, 'image', 'ready')`;
  }, 60_000);

  afterEach(() => void vi.mocked(statfs).mockReset());
  afterAll(async () => {
    await sql?.end();
    for (const name of databases)
      await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('restores the oldest safety backup, which the new one pushes out', async () => {
    await rename('oldest');
    const made: string[] = [];
    for (let day = 1; day <= 3; day++) {
      const name = await createBackup(config, { kind: 'pre-restore', includeAttachments: false });
      made.push(`catch-backup-2026-10-0${day}_03-00-00-pre-restore.zip`);
      await moveFile(at(name), at(made.at(-1)!));
      await rename(`later ${day}`);
    }
    const { safetyBackup } = await restoreBackup(config, at(made[0]!));
    expect(await notes()).toEqual(['oldest']);
    expect((await safetyBackups()).sort()).toEqual([...made.slice(1), safetyBackup].sort());
  }, 60_000);

  it('loses nothing to a restore that is killed halfway, and clears up after it', async () => {
    const name = await createBackup(config, everything);
    await rename('later');
    await rm(file());
    // It gets as far as emptying the tables, and waits there.
    const reader = await hold('SELECT 1 FROM notes');
    const restore = spawn(
      'node_modules/.bin/tsx',
      ['src/backups/cli.ts', 'restore', at(name), '--yes'],
      {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          DATABASE_URL: config.databaseUrl,
          BACKUPS_DIR: config.backupsDir,
          ATTACHMENTS_DIR: config.attachmentsDir,
        },
      },
    );
    const ended = new Promise((resolve) => restore.once('exit', resolve));
    let left = '';
    let kept: postgres.Sql | undefined;
    try {
      await expect
        .poll(
          async () =>
            (
              await admin`
                SELECT 1 FROM pg_locks JOIN pg_database ON pg_database.oid = database
                WHERE datname = ${databases[0]!} AND NOT granted`
            ).length,
          { timeout: 40_000, interval: 100 },
        )
        .toBe(1);
      // Until it has been seen that they are left, or a look by the stack's own server could take
      // them first.
      left = (await scratch())[0]!;
      kept = named(left);
      await kept`SELECT 1`;
      // Already in its place: once the rows are in, nobody may be left to put it there.
      expect(await content()).toBe('photo');
    } finally {
      process.kill(-restore.pid!, 'SIGKILL');
      await ended;
      await reader.end();
    }
    expect(await notes()).toEqual(['later']);
    expect(await scratch()).toEqual([left, left]);
    await letGo(left, kept!);

    expect((await restoreBackup(config, at(name))).missingAttachments).toBe(0);
    expect(await scratch()).toEqual([]);
    expect(await notes()).toEqual(['kept']);
    expect(await content()).toBe('photo');
  }, 90_000);

  it('has Postgres let go of the tables soon after a restore whose container is gone', async () => {
    const name = await createBackup(config, databaseOnly);
    // Only a lost network shows it, so this reads what the session that holds the locks has set.
    await sql.unsafe(`
      CREATE FUNCTION say_timeouts() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'quiet for %, unanswered for %',
        current_setting('tcp_keepalives_idle'), current_setting('tcp_user_timeout'); END $$;
      CREATE TRIGGER say BEFORE INSERT ON notes FOR EACH ROW EXECUTE FUNCTION say_timeouts()`);
    try {
      await expect(restoreBackup(config, at(name))).rejects.toThrow(
        /quiet for 20s?, unanswered for 50(s|000)/,
      );
    } finally {
      await sql`DROP FUNCTION say_timeouts() CASCADE`;
    }
  }, 30_000);

  it('gives up on a held table also when its connection was cut off on the way', async () => {
    const archive = await openArchive(at(await createBackup(config, databaseOnly)));
    const work = await mkdtemp(join(dir, 'work-'));
    const dumpFile = join(work, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    await rename('later');
    const holders: postgres.Sql[] = [];
    const restoring = restoreDatabase(config.databaseUrl, dumpFile, {
      workDir: work,
      migrationsFolder,
      migrated: true,
      beforeReplace: async () => {
        const ended = await admin`
          SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = ${databases[0]!} AND application_name LIKE 'catch_restore_%'`;
        expect(ended).toHaveLength(1);
        holders.push(await hold('LOCK TABLE drizzle.__drizzle_migrations'));
      },
    }).then(
      () => 'restored',
      (error: unknown) => `${error} ${error instanceof Error ? error.cause : ''}`,
    );
    // It would wait for as long as the table is held.
    const waiting = new Promise((resolve) => setTimeout(resolve, 15_000, 'still waiting'));
    const outcome = await Promise.race([restoring, waiting]);
    for (const holder of holders) await holder.end();
    await restoring;
    expect(outcome).toMatch(/lock timeout/);
    expect(await notes()).toEqual(['later']);
    expect(await scratch()).toEqual([]);
  }, 40_000);

  /** Another way to this file's database, which can be cut without touching Postgres itself. */
  async function proxied(cutAt?: RegExp) {
    const real = new URL(config.databaseUrl);
    const sockets: Socket[] = [];
    const proxy = createServer((client) => {
      if (away) return void client.on('error', () => {}).end();
      const server = createConnection(Number(real.port || 5432), real.hostname);
      for (const socket of [client, server]) sockets.push(socket.on('error', () => {}));
      client.on('data', (data) => cutAt?.test(data.toString('latin1')) && cut(true));
      client.pipe(server).pipe(client);
    }).listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const url = new URL(real);
    url.hostname = '127.0.0.1';
    url.port = String((proxy.address() as AddressInfo).port);
    let away = false;
    /** One that `listens` on takes connections all the same, and closes them. */
    const cut = (listens = false) => {
      away = true;
      if (!listens) proxy.close();
      for (const socket of sockets) socket.destroy();
    };
    return { url: url.href, cut };
  }
  async function dumped(name: string) {
    const workDir = await mkdtemp(join(dir, 'work-'));
    const dumpFile = join(workDir, DATABASE);
    await extractFile(await openArchive(at(name)), DATABASE, dumpFile);
    return { workDir, dumpFile };
  }

  it.each([
    ['restore', 'Postgres', false],
    ['query', 'Postgres', false],
    ['restore', 'only what is behind a proxy', true],
    ['query', 'only what is behind a proxy', true],
  ])(
    'ends when a %s waits for an answer and %s goes away',
    async (kind, _, listens) => {
      const { workDir, dumpFile } = await dumped(await createBackup(config, databaseOnly));
      await rename('later');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { url, cut } = await proxied();
      const holder = await hold('LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE');
      try {
        const outcome = (
          kind === 'restore'
            ? restoreDatabase(url, dumpFile, { workDir, migrationsFolder, migrated: true })
            : databaseInfo(url)
        ).then(
          () => 'done',
          () => 'failed',
        );
        const waiting = () => admin`
          SELECT 1 FROM pg_locks JOIN pg_database ON pg_database.oid = database
          WHERE datname = ${databases[0]!} AND NOT granted`;
        await expect
          .poll(async () => (await waiting()).length, { timeout: 15_000, interval: 50 })
          .toBe(1);
        cut(listens);
        const never = new Promise((resolve) => setTimeout(resolve, 20_000, 'still running'));
        expect(await Promise.race([outcome, never])).toBe('failed');
      } finally {
        cut();
        await holder.end();
        logged.mockRestore();
      }
      expect(await notes()).toEqual(['later']);
      // Nobody could clear up after the restore. The next look does.
      await expect
        .poll(
          async () => {
            await clearUp();
            return scratch();
          },
          { timeout: 10_000 },
        )
        .toEqual([]);
    },
    60_000,
  );

  it('ends when only what is behind a proxy goes away while a restore clears up', async () => {
    const { workDir, dumpFile } = await dumped(await createBackup(config, databaseOnly));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, cut } = await proxied(/DROP DATABASE/);
    try {
      const restored = restoreDatabase(url, dumpFile, { workDir, migrationsFolder }).then(
        () => 'done',
      );
      const never = new Promise((resolve) => setTimeout(resolve, 30_000, 'still running'));
      expect(await Promise.race([restored, never])).toBe('done');
      // Neither the database nor its role could be dropped.
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      cut();
      logged.mockRestore();
    }
    await clearUp();
    expect(await scratch()).toEqual([]);
  }, 60_000);

  /** Notes that take a while to load, for the search index. */
  const fillWords = (rows: number) => sql`
    INSERT INTO notes (id, user_id, content, search_text, position)
    SELECT gen_random_uuid(), 'ada', '[]'::jsonb,
      (SELECT string_agg(md5(n::text || word), ' ') FROM generate_series(1, 40) AS word), 'a' || n
    FROM generate_series(1, ${rows}::int) AS n`;

  it('never takes a scratch database that is loading after the connection naming it was cut', async () => {
    await fillWords(8000);
    const { workDir, dumpFile } = await dumped(await createBackup(config, databaseOnly));
    await sql`DELETE FROM notes WHERE id <> ${NOTE}`;
    await rename('later');
    let restoring = true;
    let looks = 0;
    const loading = async () =>
      (
        await admin`
          SELECT datname AS name FROM pg_stat_activity
          WHERE state = 'active' AND datname LIKE 'catch_restore_%' AND query LIKE 'COPY%'
            AND datname IN (SELECT application_name FROM pg_stat_activity
              WHERE datname = ${databases[0]!})`
      )[0]?.name as string | undefined;
    const cutAndLook = async () => {
      let name: string | undefined;
      while (restoring && !name) name = await loading();
      // Only that one, which says whose copy it is. The dump goes on loading. It comes back when it
      // is next used, which the look must not have to wait for.
      const cut = await admin`
        SELECT pg_terminate_backend(pid, 1000) AS done FROM pg_stat_activity
        WHERE datname = ${databases[0]!} AND application_name = ${name ?? ''}`;
      expect(cut).toEqual([{ done: true }]);
      do {
        await clearUp();
        looks += 1;
      } while (restoring);
    };
    const restored = restoreDatabase(config.databaseUrl, dumpFile, { workDir, migrationsFolder })
      .then(
        () => 'restored',
        (error: Error) => error.message,
      )
      .finally(() => {
        restoring = false;
      });
    const [outcome] = await Promise.all([restored, cutAndLook()]);
    expect(looks).toBeGreaterThan(0);
    expect(outcome).toBe('restored');
    expect(await sql`SELECT 1 FROM notes`).toHaveLength(8001);
    expect(await scratch()).toEqual([]);
  }, 60_000);

  it('has Postgres let go of a scratch database soon after what loads it is gone', async () => {
    const { workDir, dumpFile } = await dumped(await createBackup(config, databaseOnly));
    // Only a lost network shows it, so this reads what any session in that database starts with.
    const found: unknown[] = [];
    await restoreDatabase(config.databaseUrl, dumpFile, {
      workDir,
      migrationsFolder,
      beforeReplace: async () => {
        found.push(
          ...(await admin`
            SELECT setconfig FROM pg_db_role_setting JOIN pg_database ON pg_database.oid = setdatabase
            JOIN pg_stat_activity AS live ON live.application_name = pg_database.datname
            WHERE live.datname = ${databases[0]!}`),
        );
      },
    });
    expect(found).toEqual([
      {
        setconfig: expect.arrayContaining(['tcp_keepalives_idle=20', 'tcp_user_timeout=50000']),
      },
    ]);
  }, 30_000);

  it('clears up after a killed restore at the next start, but not one still under way', async () => {
    const [left, used] = ['a', 'b'].map((id) => `catch_restore_${id}${suffix.slice(1)}`);
    // As a restore under way is seen, also another server's on the same Postgres. Both are held from
    // before they are made, or a look by the stack's own server could take them too early.
    const killed = named(left!);
    const restoring = named(used!);
    let monitor: postgres.Sql | undefined;
    try {
      for (const [name, holder] of [[left, killed] as const, [used, restoring] as const]) {
        await holder`SELECT 1`;
        await admin.unsafe(`CREATE ROLE "${name}"`);
        await admin.unsafe(`CREATE DATABASE "${name}" OWNER "${name}"`);
      }
      // Someone else's connection to one, such as a monitor's, does not make it one in use.
      monitor = connect(urlOf(left!));
      await monitor`SELECT 1`;
      await letGo(left!, killed);
      const url = new URL(config.databaseUrl);
      // Every connection of this server says so, whatever it is for.
      url.searchParams.set('application_name', left!);
      await clearUp(url.toString());
      expect(await scratch()).toEqual([used, used]);
    } finally {
      await monitor?.end();
      await killed.end();
      await restoring.end();
    }
    await expect
      .poll(
        async () => {
          await clearUp();
          return scratch();
        },
        { timeout: 30_000 },
      )
      .toEqual([]);
  }, 60_000);

  /** An archive around a dump that is none, with all its checksums right. */
  async function nonsense() {
    const dumpFile = join(dir, 'nonsense');
    await writeFile(dumpFile, 'nonsense');
    const path = join(dir, `nonsense-${randomUUID()}.zip`);
    await writeArchive(path, {
      kind: 'manual',
      createdAt: new Date(),
      appVersion: null,
      secret: 'a-secret',
      database: {
        postgres: '17',
        migrations: 1,
        latestMigration: 1,
        users: 1,
        notes: 1,
        attachments: 0,
      },
      dumpFile,
      attachments: null,
    });
    return path;
  }

  it('keeps the copies from before earlier restores when a restore fails', async () => {
    const name = await createBackup(config, databaseOnly);
    await restoreBackup(config, at(name));
    const kept = await safetyBackups();
    expect(kept).toHaveLength(1);
    // Damaged where only loading it shows.
    const bad = await nonsense();
    for (let i = 0; i < 3; i++)
      await expect(restoreBackup(config, bad)).rejects.toThrow(/pg_restore failed/);
    expect(await safetyBackups()).toEqual(kept);
    // Refused halfway through replacing the rows, which are then still the same as before.
    await rename('later');
    await sql`ALTER TABLE notes ADD CONSTRAINT broken CHECK (false) NOT VALID`;
    try {
      for (let i = 0; i < 3; i++)
        await expect(restoreBackup(config, at(name))).rejects.toThrow(/psql failed/);
    } finally {
      await sql`ALTER TABLE notes DROP CONSTRAINT broken`;
    }
    expect(await notes()).toEqual(['later']);
    expect(await safetyBackups()).toEqual(kept);
  }, 90_000);

  it('makes no safety backup for a restore onto tables that do not match', async () => {
    const name = await createBackup(config, databaseOnly);
    await sql`CREATE TABLE operators_own (a int)`;
    try {
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/tables do not match/);
    } finally {
      await sql`DROP TABLE operators_own`;
    }
    expect(await safetyBackups()).toEqual([]);
  }, 30_000);

  it('refuses a backup whose attachments are not named by an id', async () => {
    const database = `catch_test_${suffix}_harm`;
    databases.push(database);
    await admin.unsafe(`CREATE DATABASE "${database}"`);
    const harm = connect(urlOf(database));
    await migrate(drizzle(harm), { migrationsFolder });
    await harm`CREATE TABLE named (id text, status text, deleted_at timestamptz)`;
    await harm`INSERT INTO named VALUES ('../outside', 'ready', NULL)`;
    await harm`DROP TABLE attachments CASCADE`;
    await harm`ALTER TABLE named RENAME TO attachments`;
    await harm.end();
    const name = await createBackup({ ...config, databaseUrl: urlOf(database) }, databaseOnly);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/attachments are damaged/);
    expect(await notes()).toEqual(['kept']);
    expect(await safetyBackups()).toEqual([]);
  }, 60_000);

  it('gives up on a table that something else holds for good', async () => {
    const name = await createBackup(config, databaseOnly);
    const writer = await hold('LOCK TABLE notes IN ACCESS EXCLUSIVE MODE');
    await expect(createBackup(config, databaseOnly))
      .rejects.toThrow(/lock timeout/)
      .finally(() => writer.end());
    // One that only the dump needs.
    const other = await hold('LOCK TABLE tags IN ACCESS EXCLUSIVE MODE');
    await expect(createBackup(config, databaseOnly))
      .rejects.toThrow(/statement timeout/)
      .finally(() => other.end());
    // Reading a table is enough to keep a restore from emptying it.
    await rename('later');
    const reader = await hold('SELECT 1 FROM notes');
    await expect(restoreBackup(config, at(name)))
      .rejects.toThrow(/lock timeout/)
      .finally(() => reader.end());
    expect(await notes()).toEqual(['later']);
  }, 60_000);

  const MB = 1024 * 1024;
  /** Says a disk has this much left, without filling one. */
  const free = (megabytes: number) =>
    vi.mocked(statfs).mockResolvedValue({ bavail: megabytes, bsize: MB, blocks: 1000 } as never);

  /** The most that a refused restore says it needs, in MB. */
  const namedRoom = async (restoring: Promise<unknown>) => {
    const refusal = await restoring.then(
      () => 'restored',
      (error: Error) => error.message,
    );
    const named = /(\d+) MB of free space/.exec(refusal);
    expect(refusal).toMatch(/MB of free space/);
    return Number(named?.[1]);
  };

  it('does not start a restore that the disk has no room for', async () => {
    await writeFile(file(), Buffer.alloc(64 * MB));
    const name = await createBackup(config, everything);
    await rename('later');
    const unchanged = async () => {
      expect(await notes()).toEqual(['later']);
      expect(await safetyBackups()).toEqual([]);
      expect(await scratch()).toEqual([]);
    };
    // For the database, which is there several times over for a while.
    free(50);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    await unchanged();
    // And for the files on top, when they go to the same disk.
    await rm(file());
    free(140);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    await unchanged();
    expect(await content()).toBeNull();
    // Files that are here already take none.
    await writeFile(file(), Buffer.alloc(64 * MB));
    expect((await restoreBackup(config, at(name))).safetyBackup).toBeTruthy();
    expect(await notes()).toEqual(['kept']);
  }, 60_000);

  it('asks for the room that Postgres needs for its log as well', async () => {
    const name = await createBackup(config, databaseOnly);
    const { size } = (await openArchive(at(name))).manifest.database;
    await rename('later');
    // Almost seven times the size is refused at the start, with the margin that always stays free: the
    // copies, the log and the spill files take six, and the safety backup up to one.
    disk(6.9 * size! + 32 * MB);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    expect(await scratch()).toEqual([]);
    // Checked again once the scratch database is there, of more than 8 MB: beside the safety backup
    // the rest takes four times that.
    for (let atFirst = 0; atFirst < 2; atFirst++)
      vi.mocked(statfs).mockResolvedValueOnce({ bavail: 1000, bsize: MB } as never);
    vi.mocked(statfs).mockResolvedValue({ bavail: size! + (30 + 32) * MB, bsize: 1 } as never);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    expect(await scratch()).toEqual([]);
    expect(await safetyBackups()).toEqual([]);
    expect(await notes()).toEqual(['later']);
  }, 60_000);

  it('looks for the room of Postgres on the disk that Postgres is on', async () => {
    const name = await createBackup(config, databaseOnly);
    await rename('later');
    // Room for what is written beside the backups, and not for all that Postgres takes.
    let besideFiles = 1000;
    vi.mocked(statfs).mockImplementation(
      async (path) =>
        ({
          bavail: path === config.attachmentsDir ? besideFiles : 80,
          bsize: MB,
          blocks: path === config.attachmentsDir ? 2000 : 1000,
        }) as never,
    );
    // It is one disk here, which `requireRoom` would see.
    vi.mocked(stat).mockImplementation(async (path, ...options) => {
      const info = await realStat(path, ...options);
      return path === config.attachmentsDir ? Object.assign(info, { dev: -1 }) : info;
    });
    try {
      // Nothing says that Postgres is elsewhere.
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
      expect(await notes()).toEqual(['later']);

      vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(config.attachmentsDir);
      besideFiles = 70;
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
      expect(await notes()).toEqual(['later']);
      vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(config.attachmentsDir);
      besideFiles = 1000;
      await restoreBackup(config, at(name));
      expect(await notes()).toEqual(['kept']);

      await rename('later');
      vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(null);
      besideFiles = 0;
      await restoreBackup(config, at(name));
      expect(await notes()).toEqual(['kept']);
    } finally {
      vi.mocked(stat).mockImplementation(realStat);
    }
  }, 60_000);

  it('does not start a restore whose text would not fit once it is written out', async () => {
    // Postgres keeps such text compressed, so the size of the database does not tell.
    await sql`UPDATE notes SET content = to_jsonb(repeat('lorem ', ${11 * MB}::int))`;
    const name = await createBackup(config, databaseOnly);
    const { size } = (await openArchive(at(name))).manifest.database;
    await sql`UPDATE notes SET content = '[]', search_text = 'later'`;
    await sql`VACUUM FULL notes`;
    // Enough for six times the size of the database, and for the safety backup and the margin.
    const room = 7 * size! + 40 * MB;
    expect(room).toBeLessThan(130 * MB);
    vi.mocked(statfs).mockResolvedValue({ bavail: room, bsize: 1 } as never);
    vi.mocked(restoreDatabase).mockClear();
    const needed = await namedRoom(restoreBackup(config, at(name)));
    expect(needed).toBeGreaterThan(66 + (5 * size!) / MB);
    expect(restoreDatabase).not.toHaveBeenCalled();
    expect(await safetyBackups()).toEqual([]);
    expect(await notes()).toEqual(['later']);
    // One more, as the live database may have grown a little since.
    free(needed + 1);
    await restoreBackup(config, at(name));
    const [restored] = await sql`SELECT length(content #>> '{}') AS length FROM notes`;
    expect(restored?.length).toBe(66 * MB);
  }, 60_000);

  it('stops writing the rows out when the disk fills up with something else meanwhile', async () => {
    await fill(3000);
    const { workDir, dumpFile } = await dumped(await createBackup(config, databaseOnly));
    await rename('later');
    const stages: string[] = [];
    const restoring = restoreDatabase(config.databaseUrl, dumpFile, {
      workDir,
      migrationsFolder,
      hasRoom: async (stage) => {
        stages.push(stage);
        if (stage === 'written') throw new Error('no more room');
      },
    });
    await expect(restoring).rejects.toThrow('no more room');
    expect(stages).toContain('loaded');
    expect(await scratch()).toEqual([]);
    expect(new Set(await notes())).toEqual(new Set(['later']));
  }, 60_000);

  /** The same backup as a release up to 0.8.8 made it, which did not note the size of its data. */
  async function unsized(name: string) {
    const archive = await openArchive(at(name));
    const { size, ...database } = archive.manifest.database;
    expect(size).toBeGreaterThan(MB);
    const dumpFile = join(dir, 'older.dump');
    await extractFile(archive, DATABASE, dumpFile);
    const path = join(dir, `older-${randomUUID()}.zip`);
    await writeArchive(path, {
      kind: 'manual',
      createdAt: new Date(),
      appVersion: '0.8.8',
      secret: 'a-secret',
      database,
      dumpFile,
      attachments: null,
    });
    return path;
  }
  const liveSize = async () =>
    Number((await sql`SELECT pg_database_size(current_database()) AS size`)[0]!.size);
  /** Notes of the same content, 2 KB each, which a dump makes far smaller than the database. */
  const fill = (rows: number) => sql`
    INSERT INTO notes (id, user_id, content, position)
    SELECT gen_random_uuid(), 'ada', to_jsonb(repeat('lorem ipsum ', 155)), 'a' || n
    FROM generate_series(1, ${rows}::int) AS n`;

  it('restores a small backup that does not say its size on a server that has grown', async () => {
    const path = await unsized(await createBackup(config, databaseOnly));
    await rename('later');
    await fill(40_000);
    const live = await liveSize();
    expect(live).toBeGreaterThan(60 * MB);
    // The safety backup may take as much as the live data does. The rest is for the small backup.
    vi.mocked(statfs).mockResolvedValue({ bavail: 2 * live + 32 * MB, bsize: 1 } as never);
    await restoreBackup(config, path);
    expect(await notes()).toEqual(['kept']);
  }, 60_000);

  it('does not load a backup that does not say its size and is too large', async () => {
    await fill(40_000);
    const live = await liveSize();
    const path = await unsized(await createBackup(config, databaseOnly));
    await sql`DELETE FROM notes WHERE id <> ${NOTE}`;
    await sql`VACUUM FULL notes`;
    await rename('later');
    // Its dump says little: loading it would fill this disk within a second.
    expect((await stat(path)).size).toBeLessThan(live / 20);
    vi.mocked(statfs).mockResolvedValue({ bavail: 1.5 * live, bsize: 1 } as never);
    vi.mocked(statfs).mockClear();
    await expect(restoreBackup(config, path)).rejects.toThrow(
      /between \d+ and \d+ MB of free space/,
    );
    // Asked before and after the dump was unpacked, and not again for the loading.
    expect(statfs).toHaveBeenCalledTimes(2);
    expect(await scratch()).toEqual([]);
    expect(await safetyBackups()).toEqual([]);
    expect(await notes()).toEqual(['later']);
  }, 60_000);

  /**
   * A disk with this much free before a restore, which its dump and what it loads then take: that
   * twice, as Postgres logs it too.
   */
  function disk(bytes: number) {
    vi.mocked(statfs).mockImplementation(async () => {
      const [found] = await admin`
        SELECT pg_database_size(found.oid) AS size FROM pg_database AS found
        JOIN pg_stat_activity AS live ON live.application_name = found.datname
        WHERE live.datname = ${databases[0]!}`.catch(() => []);
      let written = 2 * Number(found?.size ?? 0);
      for (const work of await readdir(at('.tmp')).catch(() => []))
        for (const part of [DATABASE, 'data.sql'])
          written += (await realStat(at(`.tmp/${work}/${part}`)).catch(() => null))?.size ?? 0;
      return { bavail: Math.floor(bytes - written), bsize: 1 } as never;
    });
  }

  it('asks for the room of a backup that does not say its size on the disk of Postgres too', async () => {
    await fill(20_000);
    const path = await unsized(await createBackup(config, databaseOnly));
    await sql`DELETE FROM notes WHERE id <> ${NOTE}`;
    vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(config.attachmentsDir);
    vi.mocked(stat).mockImplementation(async (path, ...options) => {
      const info = await realStat(path, ...options);
      return path === config.attachmentsDir ? Object.assign(info, { dev: -1 }) : info;
    });
    vi.mocked(statfs).mockImplementation(async (path) => {
      const attachments = path === config.attachmentsDir;
      return { bavail: attachments ? 80 : 1000, bsize: MB, blocks: attachments ? 2 : 1 } as never;
    });
    vi.mocked(restoreDatabase).mockClear();
    try {
      expect(await namedRoom(restoreBackup(config, path))).toBeGreaterThan(80);
    } finally {
      vi.mocked(stat).mockImplementation(realStat);
    }
    expect(restoreDatabase).not.toHaveBeenCalled();
  }, 30_000);

  it('names room that is enough also for a backup that does not say its size', async () => {
    await fill(10_000);
    const path = await unsized(await createBackup(config, databaseOnly));
    await sql`DELETE FROM notes WHERE id <> ${NOTE}`;
    await sql`VACUUM FULL notes`;
    // Refused before it loads, and while or after it does.
    for (const megabytes of [45, 115]) {
      await rename('later');
      disk(megabytes * MB);
      const needed = await namedRoom(restoreBackup(config, path));
      expect(needed).toBeGreaterThan(megabytes);
      expect(await notes()).toEqual(['later']);
      // One more, as the live database may have grown a little since.
      disk((needed + 1) * MB);
      await restoreBackup(config, path);
      expect(await sql`SELECT 1 FROM notes`).toHaveLength(10_001);
      await sql`DELETE FROM notes WHERE id <> ${NOTE}`;
      await sql`VACUUM FULL notes`;
    }
    // Without room for even the dump, its rows cannot be counted.
    free(31);
    await expect(restoreBackup(config, path)).rejects.toThrow(/needs more than \d+ MB/);
  }, 60_000);

  it('measures the data while it loads, and stops there', async () => {
    // Text to search through takes seconds to load.
    await fillWords(15_000);
    const live = await liveSize();
    const archive = await openArchive(at(await createBackup(config, databaseOnly)));
    const work = await mkdtemp(join(dir, 'work-'));
    const dumpFile = join(work, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    const seen: { stage: string; size: number }[] = [];
    const restoring = restoreDatabase(config.databaseUrl, dumpFile, {
      workDir: work,
      migrationsFolder,
      hasRoom: async (stage, size) => {
        seen.push({ stage, size });
        if (size > live / 4) throw new Error('no more room');
      },
    });
    await expect(restoring).rejects.toThrow('no more room');
    expect(seen.at(-1)!.stage).toBe('loading');
    expect(seen.at(-1)!.size).toBeLessThan(live);
    expect(await scratch()).toEqual([]);
  }, 60_000);

  it('leaves room for the archive beside the dump it is made from', async () => {
    // Fits until the dump is there, and then no longer.
    free(33);
    vi.mocked(statfs).mockResolvedValueOnce({ bavail: 33, bsize: MB, blocks: 1000 } as never);
    free(32);
    await expect(createBackup(config, databaseOnly)).rejects.toThrow(/not enough free space/);
    expect(await listBackups(config)).toEqual([]);
  }, 30_000);

  it('stops a dump that is about to fill the disk', async () => {
    // It would take as long as this is held, and fail with that.
    const writer = await hold('LOCK TABLE tags IN ACCESS EXCLUSIVE MODE');
    vi.mocked(statfs).mockResolvedValueOnce({ bavail: 100, bsize: MB, blocks: 1000 } as never);
    free(31);
    await expect(createBackup(config, databaseOnly))
      .rejects.toThrow(/not enough free space/)
      .finally(() => writer.end());
    expect(await listBackups(config)).toEqual([]);
  }, 30_000);

  describe('before an update', () => {
    const next = () => ({ ...config, appVersion: '0.6.0' });
    const updates = async () =>
      (await listBackups(config)).filter(({ kind }) => kind === 'update').map(({ name }) => name);
    const lastVersionIn = ({ backupsDir }: BackupConfig) =>
      readFile(join(backupsDir, '.last-version'), 'utf8').catch(() => null);
    const hours = (count: number) => Date.now() + count * 60 * 60 * 1000;

    it('backs up again for a second update soon after the first', async () => {
      // The first start of this release: nothing has run here before.
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      await finishUpdate(config);
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      const first = await backUpBeforeUpdate(next(), 9);
      expect(first).toMatch(/-update\.zip$/);
      await finishUpdate(next(), new Date(Date.now() + 1000));
      // Minutes later a fix for it comes, and the data has changed.
      const second = await backUpBeforeUpdate({ ...config, appVersion: '0.6.1' }, 9);
      expect(second).toMatch(/-update/);
      expect((await updates()).sort()).toEqual([first, second].sort());
    }, 60_000);

    it('makes one for an update that cannot start, not one each time it tries', async () => {
      await finishUpdate(config);
      const name = await backUpBeforeUpdate(next(), 9);
      expect(name).not.toBeNull();
      expect(await backUpBeforeUpdate(next(), 9, hours(5))).toBeNull();
      expect(await updates()).toEqual([name]);
      // Tried again days later, with the old version running in between.
      expect(await backUpBeforeUpdate(next(), 9, hours(72))).not.toBeNull();
      // The old version starts instead, and the data changes.
      await finishUpdate(config, new Date(Date.now() + 1000));
      expect(await backUpBeforeUpdate(next(), 9)).not.toBeNull();
    }, 60_000);

    it('backs up again after an older release that notes nothing ran in between', async () => {
      await finishUpdate(config);
      // Gone back to a release that only notes its version. The update to this one then fails.
      await writeFile(at('.last-version'), '0.4.0\n');
      const first = await backUpBeforeUpdate(config, 9, Date.now() + 1000);
      expect(first).toMatch(/-update/);
      // Restarted at once, it is still of the same data. Hours later that release may have run.
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      const second = await backUpBeforeUpdate(config, 9, hours(5));
      expect(second).toMatch(/-update/);
      expect((await updates()).sort()).toEqual([first, second].sort());
    }, 60_000);

    it('backs up for the update after one whose version did not fit on the disk', async () => {
      await finishUpdate(config);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(writeFile).mockImplementation(async (path) => {
        await realWriteFile(path, '');
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      });
      try {
        await finishUpdate(next());
      } finally {
        vi.mocked(writeFile).mockReset();
      }
      expect(warned).toHaveBeenCalled();
      expect(await lastVersionIn(config)).toBe('0.5.0\n');
      expect(await backUpBeforeUpdate({ ...config, appVersion: '0.7.0' }, 9)).toMatch(/-update/);
    }, 60_000);

    it('counts a version that an older release could not write down as another one', async () => {
      await writeFile(at('.last-version'), '');
      expect(await backUpBeforeUpdate(config, 9)).toMatch(/-update/);
      await finishUpdate(config, new Date(Date.now() + 1000));
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
    }, 60_000);

    it('counts an update that ran with these backups turned off', async () => {
      await writeFile(at('.last-version'), '0.5.0\n');
      const first = await backUpBeforeUpdate(next(), 9);
      expect(first).toMatch(/-update/);
      const start = spawnSync('node_modules/.bin/tsx', ['src/db/migrate.ts'], {
        env: {
          ...process.env,
          DATABASE_URL: config.databaseUrl,
          BACKUPS_DIR: config.backupsDir,
          CATCH_VERSION: '0.6.0',
          UPDATE_BACKUPS: 'false',
        },
      });
      expect(start.status).toBe(0);
      expect(await lastVersionIn(config)).toBe('0.6.0\n');
      // Gone back to the older release, then the same update again: that backup is of older data.
      await writeFile(at('.last-version'), '0.5.0\n');
      expect(await backUpBeforeUpdate(next(), 9)).toMatch(/-update/);
      expect(await updates()).toHaveLength(2);
    }, 60_000);

    it('notes a start that nothing says was an update', async () => {
      // An image without a release, whose migrations ran with these backups turned off.
      const unnamed = { ...config, appVersion: null };
      const now = new Date('2026-10-05T08:00:00Z');
      await finishUpdate(unnamed, now);
      expect(JSON.parse(await readFile(at('update.json'), 'utf8'))).toEqual({
        version: 'unreleased',
        made: null,
        finishedAt: now.toISOString(),
      });
    });

    it('makes one a day also for an image without a release, after one that had it', async () => {
      await writeFile(at('.last-version'), '0.8.8\n');
      const unreleased = { ...config, appVersion: null };
      await finishUpdate(unreleased);
      const [latest] = await sql`
        DELETE FROM drizzle.__drizzle_migrations
        WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)
        RETURNING hash, created_at`;
      try {
        expect(await backUpBeforeUpdate(unreleased, 9, Date.now() + 1000)).toMatch(/-update/);
        expect(await backUpBeforeUpdate(unreleased, 9, hours(5))).toBeNull();
        // That release ran again in between.
        await writeFile(at('.last-version'), '0.8.8\n');
        expect(await backUpBeforeUpdate(unreleased, 9, hours(5))).toMatch(/-update/);
      } finally {
        await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${latest!.hash}, ${latest!.created_at})`;
      }
      // A release that comes after it is another version.
      await finishUpdate(unreleased, new Date(Date.now() + 1000));
      expect(await backUpBeforeUpdate(config, 9)).toMatch(/-update/);
    }, 60_000);

    it('takes the one that the update script has just made, once', async () => {
      const [latest] = await sql`
        DELETE FROM drizzle.__drizzle_migrations
        WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)
        RETURNING hash, created_at`;
      try {
        // An image without a release counts by its migrations alone.
        const unreleased = { ...config, appVersion: null };
        await createBackup(unreleased, { kind: 'update', includeAttachments: false });
        expect(await backUpBeforeUpdate(unreleased, 9)).toBeNull();
        await finishUpdate(unreleased, new Date(Date.now() + 1000));
        expect(await backUpBeforeUpdate(unreleased, 9)).toMatch(/-update/);
      } finally {
        await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${latest!.hash}, ${latest!.created_at})`;
      }
    }, 60_000);

    it('notes the version also when nothing has made the directory yet', async () => {
      const fresh = { ...config, backupsDir: at('not/yet/there') };
      await finishUpdate(fresh);
      expect(await lastVersionIn(fresh)).toBe('0.5.0\n');
    });

    it('shares the note of the last version with releases from before', async () => {
      await writeFile(at('.last-version'), '0.5.0\n');
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      expect(await backUpBeforeUpdate(next(), 9)).toMatch(/-update/);
      // It fails, and that release, which would not note it, may have run since.
      expect(await backUpBeforeUpdate(next(), 9, hours(5))).toMatch(/-update/);
      await finishUpdate(next(), new Date(Date.now() + 1000));
      // Gone back to that release for a while, which notes itself there.
      expect(await readFile(at('.last-version'), 'utf8')).toBe('0.6.0\n');
      await writeFile(at('.last-version'), '0.5.0\n');
      expect(await backUpBeforeUpdate(next(), 9)).toMatch(/-update/);
    }, 60_000);
  });
});
