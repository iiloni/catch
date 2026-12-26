import { existsSync } from 'node:fs';
import { access, constants, mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackupKind } from '@catch/shared';
import {
  type AttachmentFile,
  absentAttachments,
  DATABASE,
  extractAttachments,
  extractFile,
  listAttachmentFiles,
  type Manifest,
  verifyArchive,
  writeArchive,
} from './archive';
import { directoryBesideDatabase } from './databaseDisk';
import { BackupError, RolledBackError } from './errors';
import {
  databaseInfo,
  dropLeftScratch,
  dumpDatabase,
  hasCatchData,
  latestKnownMigration,
  type RestoreStage,
  ROOM,
  restoreDatabase,
  rowsAsText,
} from './postgres';
import {
  type BackupConfig,
  clearStaleWork,
  deleteBackup,
  freeBackupName,
  pruneBackups,
  requireRoom,
  workDir,
} from './store';

// The database of a moment ago is kept before each restore; these are for undoing one.
const SAFETY_BACKUPS_KEPT = 3;

const totalSize = (files: readonly AttachmentFile[]) =>
  files.reduce((sum, file) => sum + file.size, 0);

/**
 * What rows of this much text take in the database at most: 10 MB when it is empty, and short notes
 * with their search index twice their text, as measured. An earlier release's backup does not say
 * how large its data is, and this is all that is known of it before it is loaded. Only text in which
 * hardly a word comes twice takes more, up to 5.6 times.
 */
const mostLoaded = (text: number) => 12 * 1024 * 1024 + 2.5 * text;

type Need = { dir: string; bytes: number };

/**
 * Refuses a restore that would fill a disk. A Postgres without room stops for everyone. `whole` is
 * what a restore needs from its start: the least and the most of it when only those are known, and
 * the least alone when it is `atLeast`.
 */
const requireRestoreRoom = (rest: Need[], whole: Need[][], atLeast = false) =>
  requireRoom(
    rest.map((need, index) => ({ ...need, named: whole.map((needs) => needs[index]!.bytes) })),
    (named) => {
      const [least, most = least] = named.map((bytes) => Math.ceil(bytes / 1024 / 1024));
      const about = atLeast ? 'more than' : 'about';
      const amount = most === least ? `${about} ${least}` : `between ${least} and ${most}`;
      return `Restoring needs ${amount} MB of free space for a while, and the server has less.`;
    },
  );

type CreateOptions = {
  kind: Exclude<BackupKind, 'upload'>;
  /** Without them the backup holds the database alone. */
  includeAttachments: boolean;
};

/**
 * Backs up the server while it runs. pg_dump reads one consistent snapshot; attachment files
 * never change once uploaded, so they are copied as they are. Returns the backup's name.
 */
export async function createBackup(config: BackupConfig, options: CreateOptions) {
  // Said plainly up front: a bind mount owned by another user is the usual way this fails.
  await mkdir(config.backupsDir, { recursive: true, mode: 0o700 }).catch(() => {});
  await access(config.backupsDir, constants.W_OK).catch(() => {
    throw new BackupError(
      `The server cannot write to its backups directory, ${config.backupsDir}. ` +
        'Make it writable by the user the server runs as (UID 1000 in the Docker image).',
    );
  });
  await clearStaleWork(config.backupsDir);
  const work = await workDir(config.backupsDir);
  try {
    const database = await databaseInfo(config.databaseUrl);
    const listFiles = async () =>
      options.includeAttachments ? listAttachmentFiles(config.attachmentsDir) : [];
    const room = (bytes: number) => requireRoom([{ dir: config.backupsDir, bytes }]);
    await room(totalSize(await listFiles()));

    const dumpFile = join(work, DATABASE);
    await dumpDatabase(config.databaseUrl, dumpFile, () => room(0));
    // Listed again after the dump, so that none it names is left out.
    const files = await listFiles();
    // The archive has the dump again, beside the files.
    await room((await stat(dumpFile)).size + totalSize(files));
    const createdAt = new Date();
    const archive = join(work, 'archive.zip');
    await writeArchive(archive, {
      kind: options.kind,
      createdAt,
      appVersion: config.appVersion,
      secret: config.secret,
      database,
      dumpFile,
      attachments: options.includeAttachments ? { dir: config.attachmentsDir, files } : null,
    });
    const name = await freeBackupName(config.backupsDir, options.kind, createdAt);
    await rename(archive, join(config.backupsDir, name));
    return name;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export type RestoreOutcome = {
  manifest: Manifest;
  /** The database as it was just before, or null on a server that had none. */
  safetyBackup: string | null;
  /** Attachments the restored notes list whose files are not on this server. */
  missingAttachments: number;
};

/**
 * Puts the server back to a backup, or fails and leaves its data as it was. Attachment files go
 * in before the rows and only add to the directory: whenever this is stopped, the rows that are
 * there have theirs. Nothing may write to the database meanwhile: the server refuses requests
 * during a restore, and the CLI runs with it stopped.
 */
export async function restoreBackup(config: BackupConfig, path: string): Promise<RestoreOutcome> {
  const archive = await verifyArchive(path);
  const { manifest } = archive;
  const known = await latestKnownMigration(config.migrationsFolder);
  if ((manifest.database.latestMigration ?? 0) > known) {
    throw new BackupError(
      'This backup was made by a newer version of Catch. Update Catch, then restore it.',
    );
  }

  // Whole copies of the database, which would take the room this one needs.
  await dropLeftScratch(config.databaseUrl).catch((error: unknown) =>
    console.error('Could not remove what an interrupted restore left', error),
  );

  const hasData = await hasCatchData(config.databaseUrl);
  let migrated = false;
  let liveSize = 0;
  if (hasData) {
    // A restore fills the tables that are there. Under a database a newer Catch has
    // migrated, that would leave this version's rows in that version's schema, with its
    // data migrations never applied to them.
    const { latestMigration, size } = await databaseInfo(config.databaseUrl);
    liveSize = size;
    migrated = latestMigration === known;
    if ((latestMigration ?? 0) > known) {
      throw new BackupError(
        'This server’s database was migrated by a newer version of Catch than the one ' +
          'running. Restore with that version, or start this one on an empty database first ' +
          '(see “Going back after a bad update” in docs/backups.md).',
      );
    }
  }

  let files: AttachmentFile[] = [];
  if (manifest.attachments.included) {
    await mkdir(config.attachmentsDir, { recursive: true });
    files = await absentAttachments(archive, config.attachmentsDir);
  }
  const dumpSize = manifest.files[DATABASE]!.size;

  let safetyBackup: string | null = null;
  let missingAttachments = 0;
  const work = await workDir(config.backupsDir);
  try {
    const { backupsDir, attachmentsDir } = config;
    // The disk with the backups is often the database's too, and is taken for it if nothing says
    // otherwise. A Postgres on a disk that this server does not see has to have the room itself.
    const beside = await directoryBesideDatabase(config.databaseUrl, [
      backupsDir,
      ...(existsSync(attachmentsDir) ? [attachmentsDir] : []),
    ]);
    const { size } = manifest.database;
    const together = beside === backupsDir;
    let text = 0;
    /** What the restore still takes of each disk from this stage on, always in the same order. */
    const needs = (stage: RestoreStage, data: number, dump = 0): Need[] => {
      const times = ROOM[stage];
      // An earlier release's backup does not say how large its data is, and this server's own says
      // nothing about it. The rows as text do: Postgres takes no less than half of that for nearly
      // all data, and a small disk can fill sooner than the loading is stopped.
      const guess = stage === 'start' && size === undefined ? Math.max(text / 2, dumpSize) : 0;
      const likely = Math.max(data, guess);
      const atLeast = (together ? times.all : times.files) * likely;
      const toWrite = stage === 'written' ? 0 : text;
      const beyondText = together ? times.database : ROOM.written.files;
      return [
        // The safety backup is no larger than the data it is of.
        {
          dir: backupsDir,
          bytes: dump + Math.max(atLeast, toWrite + beyondText * data) + liveSize,
        },
        ...(beside && !together ? [{ dir: beside, bytes: times.database * likely }] : []),
        ...(files.length > 0 ? [{ dir: attachmentsDir, bytes: totalSize(files) }] : []),
      ];
    };
    /** All that has to be free to start again, for the message, once this much is there. */
    const whole = (stage: RestoreStage, data: number) => {
      const least = needs('start', Math.max(data, size ?? 0), dumpSize);
      const certain = size !== undefined || stage === 'loaded' || stage === 'written';
      if (certain) return [least];
      return [least, needs('start', Math.max(data, mostLoaded(text)), dumpSize)];
    };
    // Unpacked first, so that a refusal can name all that the rows take.
    const asked = needs('start', size ?? 0, dumpSize);
    const toUnpack = asked.map((need, index) => ({ ...need, bytes: index === 0 ? dumpSize : 0 }));
    await requireRestoreRoom(toUnpack, [asked], true);
    const dumpFile = join(work, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    // The dump is compressed, and may hold a hundred times its own size.
    text = await rowsAsText(config.databaseUrl, dumpFile);
    await requireRestoreRoom(needs('start', size ?? 0), whole('start', 0));
    await restoreDatabase(config.databaseUrl, dumpFile, {
      workDir: work,
      migrationsFolder: config.migrationsFolder,
      migrated,
      // What is there already is not part of the rest.
      hasRoom: (stage, data) => requireRestoreRoom(needs(stage, data), whole(stage, data)),
      // Only once the backup has proved good: one that fails must not push out the copies from
      // before the restores that worked.
      beforeReplace: async (attachments) => {
        await extractAttachments(archive, files, config.attachmentsDir);
        for (const id of attachments) {
          const file = await stat(join(config.attachmentsDir, id)).catch(() => null);
          if (!file?.isFile()) missingAttachments += 1;
        }
        if (hasData) {
          safetyBackup = await createBackup(config, {
            kind: 'pre-restore',
            includeAttachments: false,
          });
        }
      },
    });
  } catch (error) {
    // That copy is of what is still there, and would count against those from earlier restores.
    // Where the tables were migrated on the way, it is the only one from before that.
    if (safetyBackup && migrated && error instanceof RolledBackError) {
      await deleteBackup(config.backupsDir, safetyBackup).catch(() => {});
    }
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  // Only now: the backup that was restored may itself be the oldest of these. The data is in, so
  // an old copy that cannot be removed does not make the restore a failure.
  await pruneBackups(config.backupsDir, 'pre-restore', SAFETY_BACKUPS_KEPT).catch(
    (error: unknown) => console.error('Could not remove older backups', error),
  );
  return { manifest, safetyBackup, missingAttachments };
}
