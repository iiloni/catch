import { getAccounts, removedKey } from './auth';

/** Held while a tab signs the account out. The browser lets go of it when the tab closes. */
const lockName = (userId: string) => `catch-signing-out:${userId}`;

/**
 * Without Web Locks, as over plain HTTP, nothing says that the tab has closed. The time it began is
 * kept instead, under the lock's name, and a sign-out gets longer than one takes.
 */
const SIGN_OUT_LIMIT_MS = 20_000;

/**
 * Runs a sign-out so that every tab can see it is running. Shared: two tabs signing the same
 * account out must not wait for each other.
 */
export async function whileSigningOut<T>(userId: string, leave: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(lockName(userId), { mode: 'shared' }, leave);
  const began = String(Date.now());
  localStorage.setItem(lockName(userId), began);
  try {
    return await leave();
  } finally {
    // Not that of a tab that began to sign the account out since.
    if (localStorage.getItem(lockName(userId)) === began) localStorage.removeItem(lockName(userId));
  }
}

/** Whether a tab, this one or another, is signing the account out now. */
export async function isSigningOut(userId: string) {
  if (!navigator.locks) {
    const age = Date.now() - Number(localStorage.getItem(lockName(userId)));
    return age >= 0 && age < SIGN_OUT_LIMIT_MS;
  }
  const { held = [] } = await navigator.locks.query();
  // One that is not shared is `unlessSigningOut`.
  return held.some(({ name, mode }) => name === lockName(userId) && mode === 'shared');
}

/** Runs `act` while no tab can begin to sign the account out. Null if one is doing so. */
async function unlessSigningOut<T>(userId: string, act: () => T): Promise<T | null> {
  if (!navigator.locks) return (await isSigningOut(userId)) ? null : act();
  return navigator.locks.request(lockName(userId), { ifAvailable: true }, (lock) =>
    lock ? act() : null,
  );
}

/** Whether nothing of the account may be stored, since it is signing out or has. */
export const isLeaving = (userId: string) => localStorage.getItem(removedKey(userId)) === 'true';

/**
 * How long after a sign-out ended to look at what it left: another tab's last changes to local
 * storage can arrive after its lock has gone.
 */
const SIGN_OUT_SETTLE_MS = 1000;

const settling = new Map<string, Promise<boolean>>();

/**
 * Waits until no tab is signing the account out, and says whether it is still here. One that is had
 * its sign-out cut short, as when the tab was closed midway, and can store changes again. The
 * sign-out is dropped rather than finished: nobody is there to be asked about changes the server
 * does not have. The mark of one that finished stays, or its outbox could be made anew.
 */
export function signOutSettled(userId: string): Promise<boolean> {
  const running = settling.get(userId);
  if (running) return running;
  const settled = settle(userId).finally(() => settling.delete(userId));
  settling.set(userId, settled);
  return settled;
}

async function settle(userId: string) {
  while (true) {
    const running = await isSigningOut(userId);
    await new Promise((resolve) => setTimeout(resolve, SIGN_OUT_SETTLE_MS));
    if (running) continue;
    const stays = await unlessSigningOut(userId, () => {
      const isListed = getAccounts().some(({ user }) => user.id === userId);
      if (isListed) localStorage.removeItem(removedKey(userId));
      return isListed;
    });
    if (stays !== null) return stays;
  }
}
