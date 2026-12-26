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
import { BackupError, RolledBackError } from './errors';
import {
  databaseInfo,
  dropLeftScratch,
  dumpDatabase,
  hasCatchData,
  latestKnownMigration,
  restoreDatabase,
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
 * Refuses a restore that would fill a disk. The disk with the backups is often the database's too,
 * and a Postgres without room stops for everyone.
 */
const requireRestoreRoom = (
  config: BackupConfig,
  bytes: number,
  files: readonly AttachmentFile[],
) =>
  requireRoom(
    [
      { dir: config.backupsDir, bytes },
      ...(files.length > 0 ? [{ dir: config.attachmentsDir, bytes: totalSize(files) }] : []),
    ],
    (needed) =>
      `Restoring needs about ${Math.ceil(needed / 1024 / 1024)} MB of free space for a while, and the server has less.`,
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
  // The backup's data is there in the scratch database, as text, and in the tables, whose old rows
  // stay until the end. As text, some takes up to twice the room. The safety backup is on top.
  const dumpSize = manifest.files[DATABASE]!.size;
  // An earlier release's backup does not say how large it gets. This server's own data is a guide.
  const size = manifest.database.size ?? Math.max(liveSize, 3 * dumpSize);

  let safetyBackup: string | null = null;
  let missingAttachments = 0;
  const work = await workDir(config.backupsDir);
  try {
    await requireRestoreRoom(config, dumpSize + 4 * size + liveSize, files);
    const dumpFile = join(work, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    await restoreDatabase(config.databaseUrl, dumpFile, {
      workDir: work,
      migrationsFolder: config.migrationsFolder,
      migrated,
      // Now that its size is known for certain. The scratch database is there already.
      onLoaded: (loaded) => requireRestoreRoom(config, 3 * loaded + liveSize, files),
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
