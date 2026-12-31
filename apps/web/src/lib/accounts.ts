import { toast } from 'sonner';
import { deleteAttachmentFiles } from './attachmentFiles';
import {
  type Account,
  accountPath,
  activateAccount,
  authClient,
  clearAuthToken,
  followAccountNumber,
  forgetAccount,
  getAccounts,
  getAuthToken,
  getSignedInUser,
  pageAccountGone,
  type SignedInUser,
  SWITCHED_KEY,
} from './auth';
import { clearLocalData, resumeOutbox, waitForPendingWritesStored } from './collections';
import { editorNote, quickNote, quickNoteMounted } from './dockState';
import { deleteHistoryStorage } from './historyStorage';
import { forgetImport } from './imports';
import { linkCaptureOpen } from './linkCapture';
import { deleteLocalDatabase, deleteOutbox, isInUse, queuedWriteIds } from './localStore';
import { nativeReminders } from './nativeReminders';
import { nativeWidgets } from './nativeWidgets';
import {
  dropPushSubscription,
  forgetPush,
  leavePush,
  leftPush,
  pausePush,
  resumePush,
  syncPush,
} from './push';
import { getServerUrl } from './serverUrl';
import { clearIncomingShares } from './shareInbox';
import { type GoesOn, signOutSettled, whileSigningOut } from './signOutLock';
import {
  callOffSignOut,
  countHeld,
  hearOthers,
  isHeld,
  isLeaving,
  markLeaving,
  type Unsent,
} from './signOutMark';
import { getPendingWriteIds, isSettledWrite } from './syncStatus';
import { forgetUnfinished, rememberUnfinished, unfinishedSignOuts } from './unfinishedSignOuts';
import { isUpdateReloadBlocked } from './useUpdateReloadBlocked';
import { forgetVault } from './vaultKeyStore';

/**
 * Several accounts can be signed in on one device (ADR 0019). A tab shows one of them: its
 * notes are the ones open and its outbox the one sending, and tabs can show different
 * accounts side by side. An account open in no tab keeps its session and its copy of its
 * notes until it is switched to. Every account's reminders ring.
 */

/**
 * Changes the account this tab shows, opening one of its notes if asked. A full load, so
 * the collections open that account's notes.
 */
export function switchAccount(userId: string, noteId?: string) {
  switchAccountTo(userId, noteId ? `/?note=${encodeURIComponent(noteId)}` : '/');
}

/** Changes the account this tab shows and loads `path` as it, fragment included. */
export function switchAccountTo(userId: string, path: string) {
  if (userId === getSignedInUser()?.id || !activateAccount(userId)) return;
  sessionStorage.setItem(SWITCHED_KEY, 'true');
  const target = new URL(accountPath(userId, path), window.location.href);
  // The phone's addresses carry no number, and a change of fragment alone loads nothing.
  if (target.pathname + target.search === window.location.pathname + window.location.search) {
    window.history.replaceState(window.history.state, '', target);
    window.location.reload();
  } else window.location.assign(target);
}

export type { Unsent };

const openStores = [editorNote, quickNote, quickNoteMounted, linkCaptureOpen];
// Who this page was loaded for, still known after the account has been signed out.
const pageUser = getSignedInUser();

/**
 * Opens a note from its reminder's notification, which rings for every account on the
 * device: the note may be another account's than the one this page shows. The switch waits
 * for an open note or composer to close, since the load would drop what it has not saved.
 */
export function openAccountNote(userId: string, noteId: string) {
  if (!getAccounts().some(({ user }) => user.id === userId)) {
    toast('That reminder is for an account that is no longer signed in here.');
    return;
  }
  if (!isUpdateReloadBlocked()) {
    switchAccount(userId, noteId);
    return;
  }
  toast('Close the open note to see that reminder.');
  const stops = openStores.map((store) =>
    store.subscribe(() => {
      if (isUpdateReloadBlocked()) return;
      for (const stop of stops) stop();
      switchAccount(userId, noteId);
    }),
  );
}

/** How long signing out waits for the server in all: for its reminders, then its session. */
const SERVER_WAIT_MS = 5000;
/** How long the phone gets to forget an account. It takes no more than a moment. */
const PHONE_WAIT_MS = 1000;
const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The server must stop sending this browser the account's reminders, or the browser drops its
 * subscription instead, for the accounts that stay to make again. The phone keeps reminders and
 * a token of its own, to ring with the app closed. It only holds them back for now: if the
 * sign-out is cut short, nobody else could give it those of an account that is not in use.
 */
async function stopRinging(
  userId: string | undefined,
  account: Account | undefined,
  goesOn: GoesOn,
) {
  const left = account
    ? await Promise.race([
        leavePush(account, goesOn).then(
          () => true,
          () => false,
        ),
        after(SERVER_WAIT_MS).then(() => false),
      ])
    : false;
  await Promise.allSettled([
    left ? undefined : dropPushSubscription(goesOn, userId),
    userId ? nativeReminders.hold(userId) : undefined,
  ]);
}

/**
 * The phone forgets the account's reminders and token. The last step before the device forgets
 * the account: from then on, a sign-out that is cut short leaves nothing to give back.
 */
async function clearPhone(userId: string | undefined) {
  const cleared = nativeReminders.clear(userId).catch((error: unknown) => {
    console.error('The phone could not be told that an account signed out', error);
  });
  await Promise.race([cleared, after(PHONE_WAIT_MS)]);
}

/**
 * Ends an account's session on the server, as far as it answers in time, reminders first: that
 * takes the session. Without an answer the server keeps the session until it expires, and the
 * device forgets it either way. `endSession` is asked even with no time left, and has to outlive
 * the page.
 */
async function leaveServer(
  userId: string | undefined,
  account: Account | undefined,
  goesOn: GoesOn,
  endSession: () => Promise<unknown>,
) {
  const timeUp = after(SERVER_WAIT_MS);
  // A server that does not answer takes up all the time, and the browser and the phone then
  // need a moment for their part.
  await Promise.race([stopRinging(userId, account, goesOn), after(SERVER_WAIT_MS + 1000)]);
  await Promise.race([endSession().catch(() => undefined), timeUp]);
}

const listed = (userId: string) => getAccounts().find(({ user }) => user.id === userId);
const isListed = (userId: string) => listed(userId) !== undefined;

const resolving = new Set<string>();

/**
 * Drops a sign-out that did not finish, as when its tab was closed midway: the account is still
 * signed in. It can store changes again (`signOutSettled`), and its notifications go back on,
 * since nobody turned them off.
 */
async function resolveSignOut(userId: string) {
  const isCutShort = isHeld(userId) || leftPush(userId);
  // The phone may still hold reminders back for an account whose marks are gone.
  if (resolving.has(userId) || !(isCutShort || nativeReminders.available)) return;
  resolving.add(userId);
  try {
    if (!(await signOutSettled(userId))) return;
    if (!isCutShort) return await nativeReminders.release(userId);
    if (userId === pageUser?.id)
      await resumeOutbox().catch((error: unknown) =>
        console.warn('The changes on this device could not be stored again.', error),
      );
    await resumePush(userId);
  } catch (error) {
    // What marks it stays, and the next page tries again.
    console.warn('A sign-out that was cut short could not be dropped.', error);
  } finally {
    resolving.delete(userId);
  }
}

/**
 * Signs an account out with `leave`, where every tab can see that it is running. Does nothing
 * for one that has left meanwhile, or has signed in again.
 *
 * Its user agreed to lose `agreed` unsent changes, or any number if that is null. They are counted
 * again once no tab stores or sends any. If there are more by then, the account stays as it was, and
 * this returns how many.
 */
async function signingOut(
  userId: string,
  agreed: number | null,
  leave: (goesOn: GoesOn) => Promise<void>,
): Promise<Unsent | null> {
  const token = listed(userId)?.token;
  const isSame = () => token !== undefined && listed(userId)?.token === token;
  try {
    return await whileSigningOut(userId, async (goesOn, isJoined) => {
      const unsent = await oneAtATime(userId, async () => {
        // This tab may have slept until its turn. A new session must not be marked as leaving.
        await hearOthers(userId);
        if (!isSame()) return null;
        // Another tab was told to as well, and has begun: nothing is stored or sent any more.
        if (isLeaving(userId) && (await isJoined())) return null;
        if (agreed !== null)
          return countHeld(userId, agreed, () => unsyncedChanges({ user: { id: userId } }));
        markLeaving(userId);
        return null;
      });
      if (!isSame()) return null;
      if (unsent) return unsent;
      // Not before: an account that stays keeps its widgets.
      if (await clearAccountWidgets(userId)) await leave(goesOn);
      else callOffSignOut(userId);
      return null;
    });
  } finally {
    // It failed or was given up, and the account stays.
    if (isListed(userId)) void resolveSignOut(userId);
  }
}

/** Longer than a count takes. A tab that takes longer is asleep. */
const COUNT_WAIT_MS = 8000;

/**
 * Runs `count` while no other tab counts the account's changes, or marks it as leaving, which either
 * would undo for the other. Without Web Locks nothing says that another does.
 */
function oneAtATime(userId: string, count: () => Promise<Unsent | null>): Promise<Unsent | null> {
  if (!navigator.locks) return count();
  const signal = AbortSignal.timeout(COUNT_WAIT_MS);
  return navigator.locks
    .request(`catch-counting:${userId}`, { signal }, count)
    .catch((error: unknown) => {
      if (error === signal.reason) return { pending: null };
      throw error;
    });
}

/**
 * Deletes what the tab that signed this page's account out could not: a database this one had open.
 * Returns whether the account has left, and deletes nothing if it is back.
 */
async function clearAfterSignOut() {
  if (!pageUser || !isLeaving(pageUser.id)) return pageAccountGone();
  const { id } = pageUser;
  return whileSigningOut(id, async (goesOn) => {
    if (!pageAccountGone()) return false;
    await clearLocalData(goesOn).catch(() => rememberUnfinished(id));
    return true;
  });
}

/**
 * Leaves an account that was signed out in another tab. This page holds its notes and
 * outbox, so it loads again as another account, or at sign-in, once it holds no open note
 * or composer whose text the load would drop. If the account has signed in again by then, the page
 * loads as it: the sign-out may have deleted the database under this one. A switch in another tab
 * changes nothing here; a reorder there changes only the number in this page's address.
 */
export function followAccountChanges() {
  let waiting: (() => void)[] = [];
  let hasLeft = false;
  let leaving = false;
  const follow = () => {
    hasLeft ||= pageAccountGone();
    if (leaving || !hasLeft) return;
    if (isUpdateReloadBlocked()) {
      if (waiting.length === 0) waiting = openStores.map((store) => store.subscribe(follow));
      return;
    }
    leaving = true;
    void loadAgain();
  };
  const loadAgain = async () => {
    // Not a reload: the address names this account, and maybe a note the next does not have.
    if (await clearAfterSignOut()) return window.location.assign('/');
    // What this page has yet to send goes to the new session, also what the sign-out deleted from the
    // outbox. A page that cannot store it stays, and sends it.
    const isStored = await resumeOutbox()
      .then(waitForPendingWritesStored)
      .then(
        () => true,
        () => false,
      );
    if (isStored && !isUpdateReloadBlocked() && !pageAccountGone()) return window.location.reload();
    leaving = false;
    if (isStored) follow();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    followAccountNumber();
    follow();
    if (pageUser) void resolveSignOut(pageUser.id);
  };
  window.addEventListener('storage', onStorage);
  // The phone has one page for every account, and rings for those that are not in use too.
  const resolved = nativeReminders.available ? getAccounts().map(({ user }) => user) : [pageUser];
  for (const user of resolved) if (user) void resolveSignOut(user.id);
  return () => {
    window.removeEventListener('storage', onStorage);
    for (const stop of waiting) stop();
  };
}

/** Whether this page load is the one a switch asked for. True once. */
export function arrivedBySwitching() {
  const switched = sessionStorage.getItem(SWITCHED_KEY) === 'true';
  sessionStorage.removeItem(SWITCHED_KEY);
  return switched;
}

/**
 * How many of an account's changes on this device have not reached the server. Rejects when
 * that cannot be read: signing out deletes them, so not knowing is a reason to ask.
 */
export async function unsyncedChanges({ user }: { user: Pick<SignedInUser, 'id'> }) {
  const queued = await queuedWriteIds(user.id);
  if (user.id !== getSignedInUser()?.id) return queued.length;
  // Another tab may keep this account's outbox, and this page's own writes may not be in it.
  // One the server has taken stays there until it streams back, which is not a loss.
  return new Set([...queued.filter((id) => !isSettledWrite(id)), ...getPendingWriteIds()]).size;
}

/** What signing out would delete that the server does not have, or null for nothing. */
export function unsyncedWarning(pending: number | null) {
  if (pending === 0) return null;
  if (pending === null)
    return 'This device could not be checked for changes that have not reached the server. Signing out deletes any there are.';
  return pending === 1
    ? 'Signing out deletes 1 change that has not reached the server.'
    : `Signing out deletes ${pending} changes that have not reached the server.`;
}

async function clearAccountWidgets(userId?: string) {
  try {
    await nativeWidgets.clear(userId);
    return true;
  } catch (error) {
    console.error('Widget previews could not be cleared before sign-out', error);
    toast.error('Could not clear widget previews. Try signing out again.');
    return false;
  }
}

/** Deletes the data of an account that this page has not opened. Returns why some of it is left. */
async function deleteAccountData(id: string) {
  // Asked for before anything is waited for. The account may sign in again meanwhile, and the
  // outbox it opens then comes after this deletion, with changes that nobody else has.
  deleteOutbox(id);
  const removed = await Promise.allSettled([
    deleteLocalDatabase(id),
    deleteHistoryStorage(id),
    deleteAttachmentFiles(id),
    clearIncomingShares(id),
    forgetVault(id),
  ]);
  return removed.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
}

function reportLeft(errors: readonly unknown[]) {
  for (const error of errors)
    console.warn("Some of a signed-out account's data is still on this device.", error);
}

/**
 * How long to wait before trying again to delete a file that is in use: the browser lets go of a
 * closed tab's files a moment after the tab is gone.
 */
const TRY_AGAIN_MS = [100, 400, 1500];

/**
 * Deletes what earlier sign-outs had to leave behind: a database that did not close, or one that
 * another tab still had open. Nobody could ask for it again, since the account is not listed.
 */
export async function finishSignOuts() {
  for (const userId of unfinishedSignOuts()) {
    // It may be signing in now, which then waits until this is done.
    await whileSigningOut(userId, async (goesOn) => {
      for (const wait of [...TRY_AGAIN_MS, null]) {
        // One that signed in again uses that data, also after its session has ended.
        const isBack = !(await goesOn()) || isListed(userId);
        const left = isBack ? [] : await deleteAccountData(userId);
        if (left.length === 0) return forgetUnfinished(userId);
        if (wait === null || !left.some(isInUse)) return reportLeft(left);
        await after(wait);
      }
    });
  }
}

/**
 * Signs an account out of this device and deletes its data here, unless it has more unsent changes by
 * now than the `agreed` ones that its user was told of. Then nothing has happened to it, its user has
 * to be asked again, and this returns how many there are. Null agrees to any number.
 */
export async function signOutAccount(
  account: Account,
  agreed: number | null,
): Promise<Unsent | null> {
  if (account.user.id === getSignedInUser()?.id) return signOutCurrentAccount(agreed);
  const unsent = await signingOut(account.user.id, agreed, (goesOn) => leaveOther(account, goesOn));
  // No page load follows to do it.
  if (unfinishedSignOuts().includes(account.user.id)) void finishSignOuts();
  return unsent;
}

async function leaveOther(account: Account, goesOn: GoesOn) {
  await leaveServer(account.user.id, account, goesOn, () =>
    fetch(`${getServerUrl()}/api/auth/sign-out`, {
      method: 'POST',
      // The browser's own cookie is another account's session.
      credentials: 'omit',
      headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
      body: '{}',
      keepalive: true,
    }),
  );
  const { id } = account.user;
  if (!(await goesOn())) return;
  const left = await deleteAccountData(id);
  reportLeft(left);
  if (left.length > 0) rememberUnfinished(id);
  // The last time it is asked: all that follows is a moment's work, and the phone cannot give back
  // what it forgets.
  if (!(await goesOn())) return;
  // What the device remembered for this user: a later sign-in starts as on a new device,
  // with notifications off until they are turned on.
  for (const key of [
    `catch-import-${id}`,
    `catch-reminder-times:${id}`,
    `catch-reminder-times:${id}:unsent`,
    `catch-snooze:${id}`,
    `catch-snooze:${id}:unsent`,
    `catch-time-zone:${id}`,
  ]) {
    localStorage.removeItem(key);
  }
  await clearPhone(id);
  forgetPush(id);
  forgetAccount(id);
  // The browser's subscription was dropped if the server could not be told; this makes
  // one again for the accounts that stay.
  void syncPush();
}

/**
 * Signs out the account in use, then carries on as another if one is signed in. `agreed` is as for
 * `signOutAccount`.
 */
export async function signOutCurrentAccount(agreed: number | null): Promise<Unsent | null> {
  const user = getSignedInUser();
  const account = getAccounts().find((other) => other.user.id === user?.id);
  if (user) return signingOut(user.id, agreed, (goesOn) => leaveCurrent(user, account, goesOn));
  // Nobody is known to sign in again.
  if (await clearAccountWidgets()) await leaveCurrent(null, undefined, async () => true);
  return null;
}

async function leaveCurrent(
  user: SignedInUser | null,
  account: Account | undefined,
  goesOn: GoesOn,
) {
  // Read now: by the time a late request is sent, this device can have forgotten it.
  const token = getAuthToken() ?? '';
  await leaveServer(user?.id, account, goesOn, () =>
    authClient.signOut({ fetchOptions: { auth: { type: 'Bearer', token }, keepalive: true } }),
  );
  // Nothing is deleted yet, and this page can go on as the account's new session.
  if (!(await goesOn())) return resumeOutbox();
  await clearLocalData(goesOn).catch((error: unknown) => {
    // Staying signed in would keep all of it. What is left goes with a later page.
    console.warn("Some of a signed-out account's data is still on this device.", error);
    if (user) rememberUnfinished(user.id);
  });
  if (user && !(await goesOn())) {
    // This page has no outbox any more.
    window.location.assign(accountPath(user.id));
    return;
  }
  forgetImport();
  await clearPhone(user?.id);
  if (user) forgetPush(user.id);
  clearAuthToken();
  const next = getAccounts()[0];
  if (next) activateAccount(next.user.id);
  // A full reload drops this user's synced notes from memory.
  window.location.assign(next ? accountPath(next.user.id) : '/login');
}

/** Leaves for the sign-in page after the session has ended. */
export function signInAgain() {
  // Keeps the device's notes and outbox: signing in as the same user picks them up again.
  const paused = pausePush(getSignedInUser()?.id).catch(() => undefined);
  void Promise.race([paused, after(PHONE_WAIT_MS)]).finally(() => {
    clearAuthToken();
    window.location.assign('/login');
  });
}
