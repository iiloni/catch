// `auth.ts` imports this file too, by way of `signOutLock.ts`. Neither may use the other while it loads.
import { removedKey } from './auth';

/**
 * How the tabs of a device know that an account is signing out: a mark in local storage. It stays once
 * the account has left, or its outbox could be made anew, until it signs in again.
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

/** From here on no tab stores or sends a change for the account. */
export const markLeaving = (userId: string) => setMark(userId, LEAVING);

/** The account stays after all: its tabs store and send again, at once. */
export const callOffSignOut = (userId: string) => setMark(userId, null);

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
