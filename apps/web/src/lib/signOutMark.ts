// `auth.ts` imports this file too, by way of `signOutLock.ts`. Neither may use the other while it loads.
import { removedKey } from './auth';

/**
 * How the tabs of a device know that an account is signing out: a mark in local storage. It stays once
 * the account has left, or its outbox could be made anew, until it signs in again. Any other mark is
 * that of a sign-out which still counts the changes, as nobody has agreed to lose those yet.
 */
const LEAVING = 'true';

const ownListeners = new Set<() => void>();

const readMark = (userId: string) => localStorage.getItem(removedKey(userId));

function setMark(userId: string, mark: string | null) {
  if (mark === null) localStorage.removeItem(removedKey(userId));
  else localStorage.setItem(removedKey(userId), mark);
  // The browser tells only the other tabs.
  for (const listener of [...ownListeners]) listener();
}

/** Whether nothing of the account may be stored or sent, since it is signing out or has. */
export const isLeaving = (userId: string) => readMark(userId) === LEAVING;

/** Whether a new change may not be stored now, nor one that waits be sent: see `countHeld` too. */
export const isHeld = (userId: string) => readMark(userId) !== null;

/** From here on no tab stores or sends a change for the account. */
export const markLeaving = (userId: string) => setMark(userId, LEAVING);

/** The account stays after all: its tabs store and send again, at once. */
export const callOffSignOut = (userId: string) => setMark(userId, null);

/** How long another tab's last changes to local storage can take to arrive here. */
export const SETTLE_MS = 1000;
/** How long the device may take to say how many changes wait. */
const COUNT_LIMIT_MS = 5000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Lets in what other tabs did while this one was asleep. A timer that is overdue as a tab wakes can run
 * before the tab hears of that. The browser's answer to this waits for no timer, and came after it
 * whenever that was measured in Chromium, though no standard promises it. Nobody holds this lock alone,
 * so it is free at once.
 */
export async function hearOthers(userId: string) {
  const mode = 'shared';
  await navigator.locks?.request(`catch-hearing:${userId}`, { mode }, () => {}).catch(() => {});
}

/** Held, shared with the others, by each tab that may store a change for the account. */
const savingLock = (userId: string) => `catch-saving:${userId}`;

/**
 * Lets a sign-out know when this page stores no more changes for the account: it has heard of the
 * mark, and `stored` those made before. For as long as the page is open.
 */
export async function tellWhenHeld(userId: string, stored: () => Promise<void>) {
  const { locks } = navigator;
  if (!locks) return;
  for (;;) {
    await untilSignOutMark(userId, () => !isHeld(userId));
    await locks.request(savingLock(userId), { mode: 'shared' }, async () => {
      await untilSignOutMark(userId, () => isHeld(userId));
      await stored();
    });
  }
}

/** Why an account did not sign out: how many unsent changes it has now, or null if that is unknown. */
export type Unsent = { pending: number | null };

/** When this tab last let an account go on whose changes it had counted, by the account's user. */
const letGoAt = new Map<string, number>();

/**
 * Holds the account's changes in every tab while `count` counts them, and then marks it as leaving if
 * there are no more than its user `agreed` to lose. If there are, or that cannot be told in time, all
 * tabs go on, and it returns how many. Takes 7 seconds at most, for one tab at a time.
 */
export async function countHeld(
  userId: string,
  agreed: number,
  count: () => Promise<number>,
): Promise<Unsent | null> {
  const start = Date.now();
  const mark = `counting ${start}`;
  let pending: number | null = null;
  setMark(userId, mark);
  try {
    // A tab that has yet to hear that the last count is over does not say that it may store again.
    const last = letGoAt.get(userId) ?? Number.NEGATIVE_INFINITY;
    const left = last + SETTLE_MS - performance.now();
    if (left > 0) await wait(left);
    // A tab that does not answer in that time, as one the browser has frozen, has the mark by then.
    await navigator.locks
      ?.request(savingLock(userId), { signal: AbortSignal.timeout(SETTLE_MS) }, () => {})
      .catch(() => {});
    pending = await Promise.race([
      count().catch(() => null),
      wait(COUNT_LIMIT_MS).then(() => null),
    ]);
  } finally {
    // This tab was asleep: a sign-in may have gone ahead, which it has yet to see.
    if (Date.now() - start > 3 * SETTLE_MS + COUNT_LIMIT_MS) await wait(SETTLE_MS);
    await hearOthers(userId);
    if (readMark(userId) === mark) {
      const leaves = pending !== null && pending <= agreed;
      setMark(userId, leaves ? LEAVING : null);
    }
    if (!isLeaving(userId)) letGoAt.set(userId, performance.now());
  }
  return isLeaving(userId) ? null : { pending };
}

/** Calls `listener` when the mark of the account has changed, in this tab or another. */
export function onSignOutMark(userId: string, listener: () => void) {
  let last = readMark(userId);
  const look = () => {
    const mark = readMark(userId);
    if (mark === last) return;
    last = mark;
    listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage) look();
  };
  window.addEventListener('storage', onStorage);
  ownListeners.add(look);
  return () => {
    window.removeEventListener('storage', onStorage);
    ownListeners.delete(look);
  };
}

/** Settles once `test`, which reads the account's mark, is true. */
export function untilSignOutMark(userId: string, test: () => boolean) {
  return new Promise<void>((resolve) => {
    if (test()) return resolve();
    const stop = onSignOutMark(userId, () => {
      if (!test()) return;
      stop();
      resolve();
    });
  });
}
