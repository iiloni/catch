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
  getSignedInUser,
  pageAccountGone,
  removedKey,
  SWITCHED_KEY,
} from './auth';
import { clearLocalData } from './collections';
import { editorNote, quickNote, quickNoteMounted } from './dockState';
import { deleteHistoryStorage } from './historyStorage';
import { forgetImport } from './imports';
import { linkCaptureOpen } from './linkCapture';
import { deleteLocalDatabase, deleteOutbox, queuedWriteIds } from './localStore';
import { nativeReminders } from './nativeReminders';
import { nativeWidgets } from './nativeWidgets';
import { dropPushSubscription, leavePush, syncPush } from './push';
import { getServerUrl } from './serverUrl';
import { clearIncomingShares } from './shareInbox';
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

// A sign-out this page's load has outlived: the account is signed in.
{
  const user = getSignedInUser();
  if (user) localStorage.removeItem(removedKey(user.id));
}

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

/**
 * While the session still stands, the server must stop sending this browser the account's
 * reminders. Not for long, though: a connection that never answers must not hold up leaving,
 * and then the browser drops its subscription instead, for the accounts that stay to make
 * again.
 */
async function stopRinging(account: Account) {
  const left = await Promise.race([
    leavePush(account).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!left) await dropPushSubscription().catch(() => undefined);
}

/**
 * Leaves an account that was signed out in another tab. This page holds its notes and
 * outbox, so it loads again as another account, or at sign-in, once it holds no open note
 * or composer whose text the load would drop. A switch in another tab changes nothing here;
 * a reorder there changes only the number in this page's address.
 */
export function followAccountChanges() {
  let waiting: (() => void)[] = [];
  let leaving = false;
  const follow = () => {
    if (leaving || !pageAccountGone()) return;
    if (isUpdateReloadBlocked()) {
      if (waiting.length === 0) waiting = openStores.map((store) => store.subscribe(follow));
      return;
    }
    leaving = true;
    const user = pageUser;
    // The tab that signed it out could not delete a database this one had open.
    const cleared =
      user && localStorage.getItem(removedKey(user.id)) === 'true'
        ? clearLocalData().catch(() => rememberUnfinished(user.id))
        : Promise.resolve();
    // Not a reload: the address names this account, and maybe a note the next does not have.
    void cleared.then(() => window.location.assign('/'));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    followAccountNumber();
    follow();
  };
  window.addEventListener('storage', onStorage);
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
export async function unsyncedChanges({ user }: Pick<Account, 'user'>) {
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
    return 'This device could not be checked for unsynced changes. Signing out deletes any there are.';
  return pending === 1
    ? 'Signing out deletes 1 unsynced change on this device.'
    : `Signing out deletes ${pending} unsynced changes on this device.`;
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

/** Deletes the data of an account that this page has not opened. Returns whether all of it went. */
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
  for (const result of removed) {
    if (result.status === 'rejected') {
      console.warn("Some of a signed-out account's data is still on this device.", result.reason);
    }
  }
  return removed.every(({ status }) => status === 'fulfilled');
}

/**
 * Deletes what earlier sign-outs had to leave behind: a database that did not close, or one that
 * another tab still had open. Nobody could ask for it again, since the account is not listed.
 */
export async function finishSignOuts() {
  for (const userId of unfinishedSignOuts()) {
    // One that signed in again uses that data.
    const isListed = getAccounts().some(({ user }) => user.id === userId);
    if (isListed || (await deleteAccountData(userId))) forgetUnfinished(userId);
  }
}

/** Signs an account out of this device and deletes its data here. */
export async function signOutAccount(account: Account) {
  if (account.user.id === getSignedInUser()?.id) return signOutCurrentAccount();
  if (!(await clearAccountWidgets(account.user.id))) return;
  localStorage.setItem(removedKey(account.user.id), 'true');
  await stopRinging(account);
  await nativeReminders.clear(account.user.id).catch(() => undefined);
  // Offline the server keeps the session until it expires; the device forgets it either way.
  await fetch(`${getServerUrl()}/api/auth/sign-out`, {
    method: 'POST',
    // The browser's own cookie is another account's session.
    credentials: 'omit',
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
  const { id } = account.user;
  if (!(await deleteAccountData(id))) rememberUnfinished(id);
  // What the device remembered for this user: a later sign-in starts as on a new device,
  // with notifications off until they are turned on.
  for (const key of [
    `catch-import-${id}`,
    `catch-push:${id}`,
    `catch-reminder-times:${id}`,
    `catch-reminder-times:${id}:unsent`,
    `catch-snooze:${id}`,
    `catch-snooze:${id}:unsent`,
    `catch-time-zone:${id}`,
  ]) {
    localStorage.removeItem(key);
  }
  forgetAccount(id);
  // The browser's subscription was dropped if the server could not be told; this makes
  // one again for the accounts that stay.
  void syncPush();
}

/** Signs out the account in use, then carries on as another if one is signed in. */
export async function signOutCurrentAccount() {
  const user = getSignedInUser();
  const account = getAccounts().find((other) => other.user.id === user?.id);
  if (!(await clearAccountWidgets(user?.id))) return;
  if (user) localStorage.setItem(removedKey(user.id), 'true');
  // The accounts that stay signed in go on ringing.
  if (account) await stopRinging(account);
  else await dropPushSubscription().catch(() => undefined);
  // The phone keeps reminders and a token of its own to ring with the app closed.
  await nativeReminders.clear(user?.id).catch(() => undefined);
  // Offline the server keeps the session until it expires; the device forgets it either way.
  await authClient.signOut().catch(() => undefined);
  await clearLocalData().catch((error: unknown) => {
    // Staying signed in would keep all of it. What is left goes with a later page.
    console.warn("Some of a signed-out account's data is still on this device.", error);
    if (user) rememberUnfinished(user.id);
  });
  forgetImport();
  clearAuthToken();
  const next = getAccounts()[0];
  if (next) activateAccount(next.user.id);
  // A full reload drops this user's synced notes from memory.
  window.location.assign(next ? accountPath(next.user.id) : '/login');
}
