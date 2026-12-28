import { type BackupItem, DEFAULT_BACKUP_SCHEDULE } from '@catch/shared';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { db } from '../db/client';
import { BackupError } from './errors';
import { createBackup, type RestoreOutcome, restoreBackup } from './operations';
import { dropLeftScratch } from './postgres';
import {
  backupOverview,
  isBusy,
  runBackup,
  runDueBackup,
  runRestore,
  saveSchedule,
  startBackupSchedule,
} from './service';
import {
  destinationStatus,
  listBackups,
  pruneBackups,
  readSchedule,
  type ScheduleState,
  writeSchedule,
} from './store';

vi.mock('../linkPreviews', () => ({ resumePendingPreviews: vi.fn(async () => undefined) }));
vi.mock('./operations', () => ({ createBackup: vi.fn(), restoreBackup: vi.fn() }));
vi.mock('./postgres', () => ({ dropLeftScratch: vi.fn(async () => {}) }));
vi.mock('./store', async (actual) => ({
  ...(await actual<typeof import('./store')>()),
  listBackups: vi.fn(),
  pruneBackups: vi.fn(async () => {}),
  destinationStatus: vi.fn(),
  readSchedule: vi.fn(async () => ({
    schedule: DEFAULT_BACKUP_SCHEDULE,
    lastRunDate: null,
    ran: false,
  })),
  writeSchedule: vi.fn(async () => {}),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const NAME = 'catch-backup-2026-10-01_03-04-05-manual.zip';
const destination = { freeBytes: 1, sameDiskAsData: true, persistent: true };

beforeEach(() => {
  vi.mocked(destinationStatus).mockResolvedValue(destination);
});

describe('backupOverview', () => {
  it('still says a backup is running when it finishes while the disk is read', async () => {
    const archive = deferred<string>();
    vi.mocked(createBackup).mockReturnValueOnce(archive.promise);
    const backup = runBackup('manual', true);

    // The listing is read before the archive is in place, and the backup ends meanwhile.
    const listing = deferred<BackupItem[]>();
    vi.mocked(listBackups).mockReturnValueOnce(listing.promise);
    const polled = backupOverview();
    archive.resolve(NAME);
    await backup;
    expect(isBusy()).toBe(false);
    listing.resolve([]);

    const during = await polled;
    expect(during.backups).toEqual([]);
    expect(during.running).toMatchObject({ kind: 'backup' });
    expect(during.lastBackup).toBeNull();

    // The next poll sees it done, with its archive listed.
    vi.mocked(listBackups).mockResolvedValueOnce([{ name: NAME } as BackupItem]);
    const done = await backupOverview();
    expect(done.running).toBeNull();
    expect(done.lastBackup).toMatchObject({ name: NAME, error: null });
    expect(done.backups.map(({ name }) => name)).toEqual([NAME]);
  });

  it('still says a restore is running when it finishes while the disk is read', async () => {
    const outcome = deferred<RestoreOutcome>();
    vi.mocked(restoreBackup).mockReturnValueOnce(outcome.promise);
    const restore = runRestore(NAME, null);

    const place = deferred<typeof destination>();
    vi.mocked(listBackups).mockResolvedValueOnce([]);
    vi.mocked(destinationStatus).mockReturnValueOnce(place.promise);
    const polled = backupOverview();
    // The safety backup it made is not in the listing above.
    outcome.resolve({
      manifest: {} as RestoreOutcome['manifest'],
      safetyBackup: 'catch-backup-2026-10-02_03-04-05-pre-restore.zip',
      missingAttachments: 0,
    });
    await restore;
    expect(isBusy()).toBe(false);
    place.resolve(destination);

    const during = await polled;
    expect(during.running).toMatchObject({ kind: 'restore' });
    expect(during.lastRestore).toBeNull();
  });
});

it('does not call a restore that is done a failure when the admin cannot stay signed in', async () => {
  vi.mocked(restoreBackup).mockResolvedValueOnce({
    manifest: {} as RestoreOutcome['manifest'],
    safetyBackup: null,
    missingAttachments: 0,
  });
  vi.spyOn(db, 'select').mockImplementationOnce(() => {
    throw new Error('The connection was lost');
  });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  await runRestore(NAME, { userId: 'ada' } as never);
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
  vi.mocked(listBackups).mockResolvedValueOnce([]);
  expect((await backupOverview()).lastRestore).toMatchObject({ error: null });
});

describe('the daily schedule', () => {
  const schedule = { ...DEFAULT_BACKUP_SCHEDULE, enabled: true, time: '23:30' };

  it('starts the next time its time comes, and never twice in a day', async () => {
    const saved = async (
      before: Partial<typeof schedule>,
      lastRunDate: string | null,
      at: string,
      ran = true,
    ) => {
      vi.mocked(readSchedule).mockResolvedValueOnce({
        schedule: { ...schedule, ...before },
        lastRunDate,
        ran,
      });
      await saveSchedule(schedule, new Date(at));
      return vi.mocked(writeSchedule).mock.lastCall![1].lastRunDate;
    };
    // Turned on in the morning: due tonight, and not for the night before.
    expect(await saved({ enabled: false }, null, '2026-10-05T08:00:00Z')).toBe('2026-10-04');
    expect(await saved({ enabled: false }, '2026-01-01', '2026-10-05T23:45:00Z')).toBe(
      '2026-10-05',
    );
    // Moved to tonight after today's has run.
    expect(await saved({ time: '03:00' }, '2026-10-05', '2026-10-05T08:00:00Z')).toBe('2026-10-05');
    // Turned on at 08:00 with a time that had passed, then moved to tonight: none has run today.
    expect(await saved({ time: '03:00' }, '2026-10-05', '2026-10-05T08:01:00Z', false)).toBe(
      '2026-10-04',
    );
    // Another change leaves last night's, which was missed, due.
    expect(await saved({ keep: 3 }, '2026-10-03', '2026-10-05T08:00:00Z')).toBe('2026-10-03');
  });

  it('tries a day once, also when it cannot note that', async () => {
    vi.mocked(readSchedule).mockResolvedValue({ schedule, lastRunDate: '2026-10-03', ran: true });
    vi.mocked(writeSchedule).mockRejectedValue(new Error('EROFS: read-only file system'));
    vi.mocked(createBackup).mockReset();
    vi.mocked(createBackup).mockRejectedValue(new BackupError('The server cannot write there.'));
    await expect(runDueBackup(new Date('2026-10-05T07:00:00Z'))).rejects.toThrow(/cannot write/);
    await runDueBackup(new Date('2026-10-05T07:01:00Z'));
    expect(createBackup).toHaveBeenCalledTimes(1);
    vi.mocked(listBackups).mockResolvedValueOnce([]);
    expect((await backupOverview()).lastBackup?.error).toBe('The server cannot write there.');
    await expect(runDueBackup(new Date('2026-10-05T23:30:00Z'))).rejects.toThrow(/cannot write/);
  });
});

describe('clearing up after a restore that was cut off', () => {
  const outcome: RestoreOutcome = {
    manifest: {} as RestoreOutcome['manifest'],
    safetyBackup: null,
    missingAttachments: 0,
  };
  const looks = () => vi.mocked(dropLeftScratch).mock.calls.length;
  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(dropLeftScratch).mockReset().mockResolvedValue();
    vi.mocked(createBackup).mockReset();
    vi.mocked(restoreBackup).mockReset();
    vi.mocked(writeSchedule).mockReset().mockResolvedValue();
    vi.mocked(readSchedule).mockResolvedValue({
      schedule: DEFAULT_BACKUP_SCHEDULE,
      lastRunDate: null,
      ran: false,
    });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('looks again in the minutes after a start, and then no more', async () => {
    startBackupSchedule();
    expect(looks()).toBe(1);
    await minutes(2);
    expect(looks()).toBe(3);
    await minutes(60);
    expect(looks()).toBe(5);
  });

  it('does not count the times that Postgres could not be asked', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(dropLeftScratch).mockRejectedValue(new Error('connect ECONNREFUSED'));
    startBackupSchedule();
    await minutes(10);
    expect(looks()).toBe(11);
    // Said once, not each minute.
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
    vi.mocked(dropLeftScratch).mockResolvedValue();
    await minutes(60);
    expect(looks()).toBe(16);
  });

  it('counts the times that Postgres refused, which it would each minute from then on', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const answer = (code: string) =>
      Object.assign(Object.create(postgres.PostgresError.prototype), { code }) as Error;
    // Still starting, or out of reach of a pooler, and then a session that this user may not end.
    for (const code of ['57P03', '08P01'])
      vi.mocked(dropLeftScratch).mockRejectedValueOnce(answer(code));
    vi.mocked(dropLeftScratch).mockRejectedValue(answer('42501'));
    startBackupSchedule();
    await minutes(60);
    expect(looks()).toBe(7);
    logged.mockRestore();
  });

  it('looks again after a restore here, which may have lost its connection', async () => {
    startBackupSchedule();
    await minutes(60);
    const before = looks();
    vi.mocked(restoreBackup).mockRejectedValueOnce(new BackupError('The connection was lost.'));
    await runRestore(NAME, null);
    await minutes(60);
    expect(looks()).toBe(before + 5);
  });

  it('does not look while a backup or a restore runs', async () => {
    startBackupSchedule();
    const backup = deferred<string>();
    vi.mocked(createBackup).mockReturnValueOnce(backup.promise);
    const backingUp = runBackup('manual', false);
    await minutes(10);
    expect(looks()).toBe(1);
    backup.resolve(NAME);
    await backingUp;

    const restore = deferred<RestoreOutcome>();
    vi.mocked(restoreBackup).mockReturnValueOnce(restore.promise);
    const restoring = runRestore(NAME, null);
    await minutes(10);
    expect(looks()).toBe(1);
    restore.resolve(outcome);
    await restoring;
    await minutes(1);
    expect(looks()).toBe(2);
  });

  it('is done before a scheduled backup of the same minute begins', async () => {
    vi.setSystemTime(new Date('2026-10-07T12:00:00Z'));
    vi.mocked(readSchedule).mockResolvedValue({
      schedule: { ...DEFAULT_BACKUP_SCHEDULE, enabled: true, time: '03:00', timeZone: 'UTC' },
      lastRunDate: '2026-10-06',
      ran: true,
    });
    vi.mocked(createBackup).mockRejectedValue(new BackupError('No.'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const look = deferred<void>();
    vi.mocked(dropLeftScratch).mockReturnValueOnce(look.promise);
    startBackupSchedule();
    await minutes(0);
    expect(isBusy()).toBe(true);
    expect(createBackup).not.toHaveBeenCalled();
    look.resolve();
    await minutes(0);
    expect(createBackup).toHaveBeenCalledTimes(1);
    expect(isBusy()).toBe(false);
    logged.mockRestore();
  });

  it('is done before the next look or a restore begins', async () => {
    const look = deferred<void>();
    vi.mocked(dropLeftScratch).mockReturnValueOnce(look.promise);
    startBackupSchedule();
    await minutes(3);
    expect(looks()).toBe(1);

    vi.mocked(restoreBackup).mockResolvedValueOnce(outcome);
    const restoring = runRestore(NAME, null);
    // Claimed at once all the same: requests are turned away, and nothing else can start.
    expect(isBusy()).toBe(true);
    await minutes(1);
    expect(restoreBackup).not.toHaveBeenCalled();
    look.resolve();
    await restoring;
    expect(restoreBackup).toHaveBeenCalledTimes(1);
  });
});

describe('stopping the server', () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** What `schedule.json` holds, which is all that the next start goes by. */
  let file: ScheduleState;
  // Due since long ago. The time differs in each test, as a run is tried only once.
  const due = (time: string): ScheduleState => ({
    schedule: { ...DEFAULT_BACKUP_SCHEDULE, enabled: true, time },
    lastRunDate: '2026-01-01',
    ran: true,
  });
  let logged: MockInstance<typeof console.error>;

  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    file = { schedule: DEFAULT_BACKUP_SCHEDULE, lastRunDate: null, ran: false };
    vi.mocked(dropLeftScratch).mockReset().mockResolvedValue();
    vi.mocked(readSchedule)
      .mockReset()
      .mockImplementation(async () => file);
    vi.mocked(writeSchedule)
      .mockReset()
      .mockImplementation(async (_dir, state) => {
        file = state;
      });
    vi.mocked(createBackup).mockReset();
    vi.mocked(pruneBackups).mockClear();
    vi.mocked(listBackups).mockReset().mockResolvedValue([]);
  });
  afterEach(async () => {
    await vi.waitFor(() => expect(isBusy()).toBe(false));
    logged.mockRestore();
  });

  /** Has the next write of the schedule wait, and says when it has begun. */
  function holdWrite() {
    const hold = deferred<void>();
    const begun = deferred<void>();
    vi.mocked(writeSchedule).mockImplementationOnce(async (_dir, state) => {
      begun.resolve();
      await hold.promise;
      file = state;
    });
    return { begun: begun.promise, release: () => hold.resolve() };
  }

  /** Has a scheduled backup wait to begin. */
  async function holdStart(isDue = true) {
    const look = deferred<void>();
    vi.mocked(dropLeftScratch).mockReturnValueOnce(look.promise);
    const schedule = startBackupSchedule();
    await pause();
    expect(isBusy()).toBe(isDue);
    return { schedule, begin: () => look.resolve() };
  }

  it('waits for a backup under way', async () => {
    const schedule = startBackupSchedule();
    const archive = deferred<string>();
    vi.mocked(createBackup).mockReturnValueOnce(archive.promise);
    const backup = runBackup('manual', true);
    const stopped = vi.fn();
    const stopping = schedule.stop().then(stopped);
    await pause();
    expect(stopped).not.toHaveBeenCalled();
    archive.resolve(NAME);
    await backup;
    await stopping;
  });

  it('starts no scheduled backup any more, also not one it was about to', async () => {
    const state = deferred<ScheduleState>();
    vi.mocked(readSchedule).mockReturnValueOnce(state.promise);
    const schedule = startBackupSchedule();
    await schedule.stop();
    // Recorded as run and then cut off, it would be lost.
    state.resolve(due('00:00'));
    await pause();
    expect(createBackup).not.toHaveBeenCalled();
    expect(writeSchedule).not.toHaveBeenCalled();
  });

  it('gives up a scheduled backup that still waits to begin', async () => {
    file = due('00:01');
    const before = (await backupOverview()).lastBackup;
    const { schedule, begin } = await holdStart();
    const stopping = schedule.stop();
    begin();
    await stopping;
    await pause();
    expect(createBackup).not.toHaveBeenCalled();
    expect(file).toEqual(due('00:01'));
    // Nothing went wrong, so nothing says so, in Settings either.
    expect(logged).not.toHaveBeenCalled();
    expect((await backupOverview()).lastBackup).toBe(before);
  });

  it('takes back that the day had its backup when it stops just then', async () => {
    file = due('00:02');
    const note = holdWrite();
    const schedule = startBackupSchedule();
    await note.begun;
    const stopping = schedule.stop();
    note.release();
    await stopping;
    expect(createBackup).not.toHaveBeenCalled();
    expect(file).toEqual(due('00:02'));
    expect(logged).not.toHaveBeenCalled();
  });

  it('keeps a schedule that one of the last requests saves while it takes that back', async () => {
    file = due('00:03');
    const note = holdWrite();
    const takenBack = holdWrite();
    const schedule = startBackupSchedule();
    await note.begun;
    schedule.startNoMore();
    note.release();
    await takenBack.begun;
    const saving = saveSchedule({ ...due('00:03').schedule, keep: 3 });
    await pause();
    takenBack.release();
    await saving;
    await schedule.stop();
    // The admin's change, and the day still due.
    const saved = due('00:03');
    expect(file).toEqual({ ...saved, schedule: { ...saved.schedule, keep: 3 } });
  });

  it('keeps a schedule that is saved while a backup waits to begin, also without a stop', async () => {
    file = due('00:04');
    const { begin } = await holdStart();
    await saveSchedule({ ...due('00:04').schedule, keep: 3 });
    begin();
    await vi.waitFor(() => expect(createBackup).toHaveBeenCalledTimes(1));
    expect(file).toMatchObject({ schedule: { keep: 3 }, ran: true });
    // The day has had its backup.
    expect(file.lastRunDate).not.toBe('2026-01-01');
  });

  it('keeps the note of the day when a schedule is saved as that is made', async () => {
    file = due('00:05');
    const note = holdWrite();
    startBackupSchedule();
    await note.begun;
    const saving = saveSchedule({ ...due('00:05').schedule, keep: 3 });
    await pause();
    note.release();
    await saving;
    expect(file).toMatchObject({ schedule: { keep: 3 }, ran: true });
    expect(file.lastRunDate).not.toBe('2026-01-01');
  });

  describe('when an admin saves the schedule while the backup waits to begin', () => {
    const at = (time: string, day = '05') => new Date(`2026-10-${day}T${time}:00Z`);
    const NOON = at('12:00');
    const made = () => vi.mocked(createBackup).mock.calls.length;
    const save = (change: Partial<ScheduleState['schedule']>, now = NOON) =>
      saveSchedule({ ...file.schedule, ...change }, now);

    /** Runs `saves` while the backup of `time` waits, which is due since that day. */
    async function whileItWaits(
      time: string,
      saves: () => Promise<void>,
      now?: Date,
      timeZone = 'UTC',
    ) {
      const { begin } = await holdStart(false);
      const { schedule, ran } = due(time);
      file = { schedule: { ...schedule, timeZone }, lastRunDate: '2026-10-04', ran };
      const running = runDueBackup(now);
      await pause();
      expect(isBusy()).toBe(true);
      await saves();
      begin();
      await running;
    }

    it('makes it by the new schedule', async () => {
      const change = { keep: 30, includeAttachments: false };
      await whileItWaits('03:00', () => save(change), NOON);
      expect(file).toEqual({
        schedule: { ...due('03:00').schedule, ...change },
        lastRunDate: '2026-10-05',
        ran: true,
      });
      expect(made()).toBe(1);
      expect(vi.mocked(createBackup).mock.lastCall?.[1].includeAttachments).toBe(false);
      expect(vi.mocked(pruneBackups).mock.lastCall?.[2]).toBe(30);
    });

    it('makes none when it was turned off', async () => {
      const before = (await backupOverview()).lastBackup;
      await whileItWaits('03:01', () => save({ enabled: false }), NOON);
      expect(file.schedule).toEqual({ ...due('03:01').schedule, enabled: false });
      expect(made()).toBe(0);
      expect(logged).not.toHaveBeenCalled();
      expect((await backupOverview()).lastBackup).toBe(before);
    });

    it('writes nothing over one that cannot be read by then', async () => {
      const unread = { schedule: DEFAULT_BACKUP_SCHEDULE, lastRunDate: null, ran: false };
      await whileItWaits(
        '03:02',
        async () => {
          file = unread;
        },
        NOON,
      );
      expect(writeSchedule).not.toHaveBeenCalled();
    });

    it.each<[string, string, string, () => Promise<void>]>([
      ['moved to tonight', '03:03', '23:33', () => save({ time: '23:33' })],
      [
        'turned off, and on again for tonight',
        '03:04',
        '23:34',
        async () => {
          await save({ enabled: false });
          await save({ enabled: true, time: '23:34' });
        },
      ],
      [
        'moved twice',
        '03:05',
        '23:35',
        async () => {
          await save({ time: '02:00' });
          await save({ time: '23:35' });
        },
      ],
    ])('makes one that day, at the new time, when it was %s', async (_, time, tonight, saves) => {
      await whileItWaits(time, saves, NOON);
      expect(file.schedule).toEqual(due(tonight).schedule);
      expect(made()).toBe(0);
      await runDueBackup(at(tonight));
      await runDueBackup(at('23:59'));
      expect(made()).toBe(1);
      expect(file).toMatchObject({ lastRunDate: '2026-10-05', ran: true });
    });

    it('makes one that day when it is moved to tonight just as the day is noted', async () => {
      startBackupSchedule();
      await pause();
      file = { ...due('03:06'), lastRunDate: '2026-10-04' };
      const note = holdWrite();
      const running = runDueBackup(NOON);
      await note.begun;
      const saving = save({ time: '23:36' });
      await pause();
      note.release();
      await saving;
      await running;
      expect(file.schedule).toEqual(due('23:36').schedule);
      await runDueBackup(at('23:59'));
      expect(made()).toBe(1);
    });

    it.each([
      ['moved to a time that has passed', '03:07', 'UTC', '01:07', NOON],
      // The day it was due for is yet to come there.
      ['moved to another time zone', '03:08', 'Pacific/Auckland', '03:08', at('20:00')],
    ])('makes the next one a day later when it was %s', async (_, time, zone, moved, now) => {
      await whileItWaits(time, () => save({ time: moved, timeZone: 'UTC' }, now), now, zone);
      await runDueBackup(at('23:59'));
      expect(made()).toBe(0);
      await runDueBackup(at(moved, '06'));
      expect(made()).toBe(1);
    });

    it('makes none for a time that passed at midnight, while it waited', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-05T23:59:50Z') });
      try {
        await whileItWaits('03:09', () => {
          vi.setSystemTime(new Date('2026-10-06T00:00:20Z'));
          return save({ time: '00:00' }, new Date());
        });
        await runDueBackup();
        expect(made()).toBe(0);
        expect(file).toMatchObject({ lastRunDate: '2026-10-06', ran: false });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each<[string, string, number, () => Promise<void>]>([
      ['more are to be kept since', '03:10', 7, () => save({ keep: 30 })],
      ['fewer are to be kept since', '03:11', 30, () => save({ keep: 3 })],
      [
        'the schedule cannot be read any more',
        '03:12',
        30,
        async () => {
          file = { schedule: DEFAULT_BACKUP_SCHEDULE, lastRunDate: null, ran: false };
        },
      ],
    ])('removes none too many once it is made when %s', async (_, time, keep, saves) => {
      startBackupSchedule();
      await pause();
      file = { ...due(time), lastRunDate: '2026-10-04' };
      file.schedule.keep = keep;
      const archive = deferred<string>();
      vi.mocked(createBackup).mockReturnValueOnce(archive.promise);
      const running = runDueBackup(NOON);
      await vi.waitFor(() => expect(made()).toBe(1));
      await saves();
      archive.resolve(NAME);
      await running;
      expect(vi.mocked(pruneBackups).mock.lastCall?.[2]).toBe(30);
    });
  });

  it('still makes a backup that one of the last requests starts by hand', async () => {
    const schedule = startBackupSchedule();
    schedule.startNoMore();
    vi.mocked(createBackup).mockResolvedValueOnce(NAME);
    expect(await runBackup('manual', true)).toBe(NAME);
    await schedule.stop();
  });

  it('is not held up without one', async () => {
    await startBackupSchedule().stop();
  });
});
