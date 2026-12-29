import type { BackupOverview, BackupSchedule } from '@catch/shared';
import { backupDay, backupDueDate, latestBackupDay } from '@catch/shared';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import type { AuthSession } from '../auth';
import { db } from '../db/client';
import * as schema from '../db/schema';
import { resumePendingPreviews } from '../linkPreviews';
import { forgetVapidKeys } from '../push';
import { backupConfig } from './config';
import { BackupError } from './errors';
import { createBackup, restoreBackup } from './operations';
import { dropLeftScratch } from './postgres';
import {
  backupPath,
  clearStaleWork,
  describeBackup,
  destinationStatus,
  listBackups,
  pruneBackups,
  readSchedule,
  type ScheduleState,
  writeSchedule,
} from './store';

/**
 * The running server's backups: one backup or restore at a time, what the last ones came
 * to, and the daily schedule. The work itself is in `operations.ts`, which the CLI shares.
 */
let running: BackupOverview['running'] = null;
let onEnd = () => {};
let lastBackup: BackupOverview['lastBackup'] = null;
let lastRestore: BackupOverview['lastRestore'] = null;

/** While true the API turns requests away (see `app.ts`): a restore replaces every table. */
export const isRestoring = () => running?.kind === 'restore';
export const isBusy = () => running !== null;

/**
 * Postgres can take a minute to let go of a restore that was cut off, and until then its copy of the
 * data counts as in use. So the server looks for one in the first minutes after a start, and after
 * each restore of its own, whose connection may have been lost before it could clear up.
 */
const LOOKS = 5;
let looksLeft = 0;
let looking: Promise<void> | null = null;
/** Why the last look failed, which a pooler that refuses for good would say each minute. */
let lookFailure = '';

/**
 * An answer from Postgres, other than that it is stopping, starting or full, or from a pooler such as
 * PgBouncer that it is out of reach.
 */
const isRefusal = (error: unknown) =>
  error instanceof postgres.PostgresError && !/^(08|53|57)/.test(error.code);

function lookForLeftScratch() {
  if (running || looking || looksLeft === 0) return;
  looksLeft -= 1;
  looking = dropLeftScratch(backupConfig.databaseUrl)
    .then(() => {
      lookFailure = '';
    })
    .catch((error: unknown) => {
      // Postgres may be away for longer, as after a full disk. What it refuses, it will again.
      if (!isRefusal(error)) looksLeft += 1;
      if (String(error) === lookFailure) return;
      lookFailure = String(error);
      console.error('Could not remove what an interrupted restore left', error);
    })
    .finally(() => {
      looking = null;
    });
}

export const BUSY = 'A backup or restore is already running.';

function begin(kind: 'backup' | 'restore') {
  if (running) throw new BackupError(BUSY);
  running = { kind, startedAt: new Date().toISOString() };
}

function end() {
  running = null;
  onEnd();
}

const reason = (error: unknown) =>
  error instanceof BackupError ? error.message : 'It failed unexpectedly. See the server log.';

/** Ends a scheduled backup that is not to begin after all. Nothing failed. */
const NOT_BEGUN = new BackupError('The scheduled backup did not begin.');

/**
 * Claims the server before its first await, so a caller can tell at once that it started.
 * `first` runs once the server is claimed, and gives the schedule that the backup goes by.
 */
export async function runBackup(
  kind: 'manual' | 'scheduled',
  includeAttachments: boolean,
  first?: () => Promise<BackupSchedule>,
) {
  begin('backup');
  try {
    await looking;
    const schedule = await first?.();
    const name = await createBackup(backupConfig, {
      kind,
      includeAttachments: schedule?.includeAttachments ?? includeAttachments,
    });
    if (schedule) {
      // An admin can have raised it while the backup was made. A lower one waits for the next
      // backup: a file that cannot be read gives the default, which must not remove any.
      const { schedule: latest } = await readSchedule(backupConfig.backupsDir);
      await pruneBackups(backupConfig.backupsDir, kind, Math.max(schedule.keep, latest.keep));
    }
    lastBackup = { finishedAt: new Date().toISOString(), name, error: null };
    return name;
  } catch (error) {
    if (error === NOT_BEGUN) throw error;
    if (!(error instanceof BackupError)) console.error('Backup failed', error);
    lastBackup = { finishedAt: new Date().toISOString(), name: null, error: reason(error) };
    throw error;
  } finally {
    end();
  }
}

/**
 * Restores a backup in the background and records how it went. The session that asked is
 * put back afterwards when its user is in the restored data, so the admin is not signed out
 * by a backup older than their sign-in.
 */
export async function runRestore(name: string, session: AuthSession['session'] | null) {
  begin('restore');
  try {
    await looking;
    const outcome = await restoreBackup(backupConfig, backupPath(backupConfig.backupsDir, name));
    // The data is in: failing to sign the admin in again does not make that a failure.
    if (session) {
      await keepSession(session).catch((error: unknown) =>
        console.error('Could not keep the session after the restore', error),
      );
    }
    lastRestore = {
      finishedAt: new Date().toISOString(),
      name,
      error: null,
      missingAttachments: outcome.missingAttachments,
      safetyBackup: outcome.safetyBackup,
    };
  } catch (error) {
    if (!(error instanceof BackupError)) console.error('Restore failed', error);
    lastRestore = {
      finishedAt: new Date().toISOString(),
      name,
      error: reason(error),
      missingAttachments: 0,
      safetyBackup: null,
    };
  } finally {
    looksLeft = LOOKS;
    end();
  }
  forgetVapidKeys();
  // The restored notes may hold links whose previews were still waiting when it was made.
  resumePendingPreviews().catch((error: unknown) => {
    console.error('Could not resume link previews', error);
  });
}

async function keepSession(session: AuthSession['session']) {
  const [owner] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.id, session.userId));
  if (owner) await db.insert(schema.session).values(session).onConflictDoNothing();
}

export async function backupOverview(): Promise<BackupOverview> {
  // Taken before the disk is read. Work that finishes meanwhile is still running here, and
  // work said to be done has its files in the listing: never a finished backup without them.
  const status = { running, lastBackup, lastRestore };
  return {
    backups: await listBackups(backupConfig),
    destination: await destinationStatus(backupConfig),
    schedule: (await readSchedule(backupConfig.backupsDir)).schedule,
    ...status,
  };
}

/** A backup that exists and that this server can restore. */
export async function restorableBackup(name: string) {
  const item = await describeBackup(backupConfig, name);
  if (item.problem) throw new BackupError(item.problem);
  return item;
}

let scheduleFree: Promise<unknown> = Promise.resolve();

/**
 * Runs what changes `schedule.json`, one at a time and from what the file holds by then: an admin
 * can save the schedule while a scheduled backup notes its day.
 */
function changeSchedule<T>(change: (state: ScheduleState) => Promise<T>) {
  const changed = scheduleFree.then(async () =>
    change(await readSchedule(backupConfig.backupsDir)),
  );
  scheduleFree = changed.catch(() => {});
  return changed;
}

export const saveSchedule = (schedule: BackupSchedule, now = new Date()) =>
  changeSchedule((previous) =>
    writeSchedule(backupConfig.backupsDir, withSchedule(previous, schedule, now)),
  );

function withSchedule(previous: ScheduleState, schedule: BackupSchedule, now: Date): ScheduleState {
  const before = previous.schedule;
  const moved =
    (schedule.enabled && !before.enabled) ||
    schedule.time !== before.time ||
    schedule.timeZone !== before.timeZone;
  // Turning the schedule on, or moving its time, starts it the next time that time comes rather
  // than at once. Any other change leaves a backup that is still due due.
  const latest = latestBackupDay(schedule, now);
  // Today's has run already when its time moves to later today.
  const ranToday = previous.ran && previous.lastRunDate === backupDay(schedule, now).date;
  const state = moved && !ranToday ? { lastRunDate: latest, ran: false } : previous;
  return { ...state, schedule };
}

/** Set once the server stops: a backup started then would be cut off, and its day lost. */
let ending = false;
/** The run last tried, for when a directory that cannot be written to cannot keep it either. */
let attempted = '';

/** The run that is due at `now`, or null. */
function dueRun({ schedule, lastRunDate }: ScheduleState, now: Date) {
  const date = backupDueDate(schedule, lastRunDate, now);
  return date && { date, id: `${date} ${schedule.time} ${schedule.timeZone}` };
}

/**
 * Notes that the day has its backup, and gives the schedule that this goes by. It has waited for a
 * look at what a restore left, so the server may be stopping by now, or an admin may have moved the
 * schedule or turned it off. Then there is no backup, and the file stays as it is for the next one.
 */
const noteRun = (now: Date) =>
  changeSchedule(async (state) => {
    const run = dueRun(state, now);
    // What is wrong with the directory is for the backup itself to say.
    const note = (next: ScheduleState) =>
      writeSchedule(backupConfig.backupsDir, next).catch(() => {});
    if (!ending && run) {
      attempted = run.id;
      await note({ ...state, lastRunDate: run.date, ran: true });
      if (!ending) return state.schedule;
      // Nobody has changed the file since: that waits for its turn.
      await note(state);
    }
    attempted = '';
    throw NOT_BEGUN;
  });

/** `at` stands in for the clock, which can pass midnight while the backup waits. */
export async function runDueBackup(at?: Date) {
  const state = await readSchedule(backupConfig.backupsDir);
  const run = dueRun(state, at ?? new Date());
  if (ending || !run || run.id === attempted || isBusy()) return;
  attempted = run.id;
  try {
    // Noted first, so a backup that fails is reported once rather than retried each minute,
    // and only once the server is claimed, so a manual backup cannot take the day's turn.
    const name = await runBackup('scheduled', state.schedule.includeAttachments, () =>
      noteRun(at ?? new Date()),
    );
    console.log(`Scheduled backup saved as ${name}`);
  } catch (error) {
    if (error !== NOT_BEGUN) throw error;
  }
}

/** Checks the schedule each minute. A missed day is caught up when the server next runs. */
export function startBackupSchedule() {
  const tick = () => {
    // A restore killed by a restart left its copy of the data only just before this start.
    if (!isBusy()) clearStaleWork(backupConfig.backupsDir).catch(() => {});
    lookForLeftScratch();
    return runDueBackup().catch((error: unknown) =>
      console.error('Scheduled backup failed', error),
    );
  };
  looksLeft = LOOKS;
  ending = false;
  const timer = setInterval(tick, 60_000).unref();
  void tick();
  const startNoMore = () => {
    ending = true;
    clearInterval(timer);
  };
  return {
    /** For while the last requests are answered, which can still start one by hand. */
    startNoMore,
    /**
     * Waits for a backup or restore under way too. One that takes longer than the server has left
     * is cut off, which leaves the data as docs/backups.md says.
     */
    async stop() {
      startNoMore();
      if (running) await new Promise<void>((resolve) => (onEnd = resolve));
    },
  };
}
