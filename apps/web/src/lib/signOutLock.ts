// `auth.ts` imports this file too. Neither may use the other while it loads.
import { getAccounts } from './auth';
import { waitsForSignOut } from './signInWait';
import { callOffSignOut, hearOthers, isLeaving, SETTLE_MS } from './signOutMark';

/** Held while a tab signs the account out. The browser lets go of it when the tab closes. */
const lockName = (userId: string) => `catch-signing-out:${userId}`;

/**
 * Longer than a sign-out takes. A sign-in waits no longer than this for one, whose tab may be asleep.
 *
 * Without Web Locks, as over plain HTTP, nothing says that the tab has closed. The time it began is
 * kept instead, under the lock's name, and counts for as long.
 */
const SIGN_OUT_LIMIT_MS = 20_000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Whether a sign-out may delete more. Not once the account has signed in again, which has not
 * waited for it any longer: what is on the device by then may be the new session's. Ask before
 * each step.
 */
export type GoesOn = () => Promise<boolean>;

/**
 * Runs a sign-out so that every tab can see it is running. Shared: two tabs signing the same
 * account out must not wait for each other.
 */
export async function whileSigningOut<T>(
  userId: string,
  /** `isJoined` says whether another tab is signing the account out as well. */
  leave: (goesOn: GoesOn, isJoined: () => Promise<boolean>) => Promise<T>,
): Promise<T> {
  // Without locks this says so only until this one has begun.
  const isBehind = !navigator.locks && (await isSigningOut(userId));
  const isJoined = async () => isBehind || (await signingOutTabs(userId)) > 1;
  const run = () => {
    const start = Date.now();
    let looked = start;
    let isOver = false;
    const goesOn = async () => {
      // Before the limit or the end, only a sign-in that has waited since before this began goes ahead,
      // which is rare. After either, this tab may just have woken up.
      const now = Date.now();
      const isAlone = !isOver && now - start < SIGN_OUT_LIMIT_MS;
      const isLate = now - looked >= SETTLE_MS;
      if (!isAlone && isLate) await wait(SETTLE_MS);
      // It may have slept through that wait, or for less than would have led to one.
      if (!isAlone || isLate) await hearOthers(userId);
      looked = Date.now();
      return isLeaving(userId);
    };
    return leave(goesOn, isJoined).finally(() => {
      isOver = true;
    });
  };
  if (navigator.locks) {
    const mode = 'shared';
    const atOnce = await navigator.locks.request(
      lockName(userId),
      { mode, ifAvailable: true },
      async (lock) => (lock ? { result: await run() } : null),
    );
    if (atOnce) return atOnce.result;
    // Behind a sign-in, whose new session this tab may not see yet.
    return navigator.locks.request(lockName(userId), { mode }, async () => {
      await wait(SETTLE_MS);
      await hearOthers(userId);
      return run();
    });
  }
  const began = String(Date.now());
  localStorage.setItem(lockName(userId), began);
  try {
    return await run();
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
  return (await signingOutTabs(userId)) > 0;
}

async function signingOutTabs(userId: string) {
  const { held = [] } = (await navigator.locks?.query()) ?? {};
  // One that is not shared is `unlessSigningOut`.
  return held.filter(({ name, mode }) => name === lockName(userId) && mode === 'shared').length;
}

/** Runs `act` while no tab can begin to sign the account out. Null if one is doing so. */
async function unlessSigningOut<T>(userId: string, act: () => T): Promise<T | null> {
  if (!navigator.locks) return (await isSigningOut(userId)) ? null : act();
  return navigator.locks.request(lockName(userId), { ifAvailable: true }, (lock) =>
    lock ? act() : null,
  );
}

/** Takes the account's lock as `options` ask for it. Returns what gives it back, or null without it. */
function takeLock(userId: string, options: LockOptions) {
  return new Promise<(() => void) | null>((resolve) => {
    navigator.locks
      .request(lockName(userId), options, (lock) =>
        lock ? new Promise<void>((release) => resolve(release)) : resolve(null),
      )
      .catch(() => resolve(null));
  });
}

/**
 * Waits until no tab is signing the account out, or for the longest that one takes. Returns what gives
 * the account's lock back, or null without it.
 */
async function signOutOver(userId: string) {
  if (navigator.locks) return takeLock(userId, { signal: AbortSignal.timeout(SIGN_OUT_LIMIT_MS) });
  const deadline = Date.now() + SIGN_OUT_LIMIT_MS;
  while (Date.now() < deadline && (await isSigningOut(userId))) await wait(250);
  return null;
}

/**
 * Stores a new session with `store` once no tab is signing its account out. That sign-out deletes
 * all that the device has of the account, step by step, and would take what the new session stored.
 * One that takes too long is not waited for: `GoesOn` then keeps it from what is stored here.
 *
 * Whoever waits for the lock behind this gives the new session time to be seen (`whileSigningOut`).
 */
export async function afterSignOut(userId: string, store: () => void) {
  let release = navigator.locks ? await takeLock(userId, { ifAvailable: true }) : null;
  try {
    const isRunning = !release && (await isSigningOut(userId));
    if (isRunning || (!release && navigator.locks)) {
      // It may be another sign-in that has the lock.
      waitsForSignOut.set(isRunning);
      release = await signOutOver(userId);
      // At once if it is stuck: another one that waited behind this begins now.
      if (release || !navigator.locks) await wait(SETTLE_MS);
      // The list of accounts that `store` adds to may have changed while this tab was asleep.
      await hearOthers(userId);
    }
    store();
  } finally {
    waitsForSignOut.set(false);
    // Another tab of the account may be about to delete its data too (`followAccountChanges`).
    if (release) setTimeout(release, SETTLE_MS);
  }
}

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
    await wait(SETTLE_MS);
    if (running) continue;
    const stays = await unlessSigningOut(userId, () => {
      const isListed = getAccounts().some(({ user }) => user.id === userId);
      if (isListed) callOffSignOut(userId);
      return isListed;
    });
    if (stays !== null) return stays;
  }
}
