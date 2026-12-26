import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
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
import { dropLeftScratch, restoreDatabase } from './postgres';
import { type BackupConfig, listBackups } from './store';

vi.mock('./databaseDisk', async (actual) => {
  const module = await actual<typeof import('./databaseDisk')>();
  return { ...module, directoryBesideDatabase: vi.fn(module.directoryBesideDatabase) };
});
vi.mock('./lockTimeout', () => ({ LOCK_TIMEOUT_MS: 2000 }));
vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>();
  return { ...fs, statfs: vi.fn(fs.statfs), stat: vi.fn(fs.stat) };
});

/**
 * Backs up and restores real databases with the real pg_dump, pg_restore and psql. It needs
 * a Postgres server to make databases on, which `./scripts/dev.sh check` has.
 */
const serverUrl = process.env.BACKUP_TEST_DATABASE_URL ?? '';
const available = serverUrl !== '' && spawnSync('pg_dump', ['--version']).status === 0;

const { stat: realStat } =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

const NOTE = '0199a0a0-0000-7000-8000-00000000000a';
const ROOT = '0199a0a0-0000-7000-8000-00000000000c';
const CHILD = '0199a0a0-0000-7000-8000-00000000000d';
const FILE = '0199a0a0-0000-7000-8000-00000000000b';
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
  });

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
    expect(await sql`SELECT id FROM session`).toHaveLength(0);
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
  });

  afterEach(() => void vi.mocked(statfs).mockReset());
  afterAll(async () => {
    await sql?.end();
    for (const name of databases)
      await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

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
      // Already in its place: once the rows are in, nobody may be left to put it there.
      expect(await content()).toBe('photo');
    } finally {
      process.kill(-restore.pid!, 'SIGKILL');
      await ended;
      await reader.end();
    }
    expect(await notes()).toEqual(['later']);
    expect(await scratch()).toHaveLength(2);

    expect((await restoreBackup(config, at(name))).missingAttachments).toBe(0);
    expect(await scratch()).toEqual([]);
    expect(await notes()).toEqual(['kept']);
    expect(await content()).toBe('photo');
  }, 90_000);

  it('has Postgres let go of the tables soon after a restore whose container is gone', async () => {
    const name = await createBackup(config, databaseOnly);
    // Only a lost network shows it, so this reads what the session that holds the locks has set.
    await sql.unsafe(`
      CREATE FUNCTION say_keepalive() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'idle for %s', current_setting('tcp_keepalives_idle'); END $$;
      CREATE TRIGGER say BEFORE INSERT ON notes FOR EACH ROW EXECUTE FUNCTION say_keepalive()`);
    try {
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/idle for 20s/);
    } finally {
      await sql`DROP FUNCTION say_keepalive() CASCADE`;
    }
  }, 30_000);

  it('clears up after a killed restore at the next start, but not one still under way', async () => {
    const [left, used] = ['a', 'b'].map((id) => `catch_restore_${id}${suffix.slice(1)}`);
    for (const name of [left, used]) {
      await admin.unsafe(`CREATE ROLE "${name}"`);
      await admin.unsafe(`CREATE DATABASE "${name}" OWNER "${name}"`);
    }
    const url = new URL(config.databaseUrl);
    // Every connection of this server says so, whatever it is for.
    url.searchParams.set('application_name', left!);
    // As another server's restore on the same Postgres is seen.
    const restoring = postgres(serverUrl, { max: 1, connection: { application_name: used! } });
    try {
      await restoring`SELECT 1`;
      await dropLeftScratch(url.toString());
      expect(await scratch()).toEqual([used, used]);
    } finally {
      await restoring.end();
    }
    await expect
      .poll(async () => {
        await dropLeftScratch(config.databaseUrl);
        return scratch();
      })
      .toEqual([]);
  }, 30_000);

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
    // Seven times the size is refused at the start, with the margin that always stays free: the
    // copies, the log and the spill files take six, and the safety backup up to one.
    vi.mocked(statfs).mockResolvedValue({ bavail: 7 * size! + 32 * MB, bsize: 1 } as never);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    expect(await scratch()).toEqual([]);
    // Checked again once the scratch database is there, of more than 8 MB: beside the safety backup
    // the rest takes four times that.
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

  it('stops when the rows take so much room as text that the rest would not fit', async () => {
    // Postgres keeps such text compressed, so the size of the database does not tell.
    await rename('lorem '.repeat(11 * MB));
    const name = await createBackup(config, databaseOnly);
    await rename('later');
    const used = async () => {
      const [work] = await readdir(at('.tmp'));
      const file = work && (await stat(at(`.tmp/${work}/data.sql`)).catch(() => null));
      return file ? file.size : 0;
    };
    vi.mocked(statfs).mockImplementation(
      async () => ({ bavail: 130 * MB - (await used()), bsize: 1 }) as never,
    );
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    expect(await scratch()).toEqual([]);
    expect(await safetyBackups()).toEqual([]);
    expect(await notes()).toEqual(['later']);
  }, 60_000);

  it('restores a backup from a release that did not note the size of its database', async () => {
    const archive = await openArchive(at(await createBackup(config, databaseOnly)));
    const { size, ...database } = archive.manifest.database;
    expect(size).toBeGreaterThan(MB);
    const dumpFile = join(dir, 'older.dump');
    await extractFile(archive, DATABASE, dumpFile);
    const path = join(dir, 'older.zip');
    await writeArchive(path, {
      kind: 'manual',
      createdAt: new Date(),
      appVersion: '0.8.8',
      secret: 'a-secret',
      database,
      dumpFile,
      attachments: null,
    });
    await rename('later');
    await restoreBackup(config, path);
    expect(await notes()).toEqual(['kept']);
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
        made: null,
        finishedAt: now.toISOString(),
      });
    });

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
