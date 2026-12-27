import { type BiometricSeal, forgetBiometricKey } from './vaultBiometrics';

/**
 * The vault key as a device keeps it between visits (ADR 0020), in a database named after
 * the user. Signing out deletes it.
 *
 * A device asked to remember the vault keeps the key sealed under a key of the device's own,
 * which the browser stores as an object scripts can use but never read the bytes of. A device
 * given a PIN keeps it sealed under the PIN as well, in an entry of its own, and a phone that
 * opens it with a fingerprint keeps the copy its Keystore sealed in a third. An older client
 * reads only the remembered entry, so it ignores the others and asks for the password; had
 * the PIN's copy been in that entry, it would have taken that copy for the key itself.
 */
export type KeptVaultKey = { deviceKey: CryptoKey; sealed: string; vault: string };

/** The vault key sealed under a PIN, and how many wrong PINs were tried since the right one. */
export type KeptVaultPin = KeptVaultKey & {
  salt: string;
  iterations: number;
  /** How many digits the PIN has, so the form can try it once they are all typed. */
  length: number;
  failures: number;
};

/** The vault key as the phone's Keystore sealed it, for opening with a fingerprint. */
export type KeptVaultBiometric = BiometricSeal & { vault: string };

const databaseName = (userId: string) => `catch-vault-${userId}`;
const STORE = 'keys';
const REMEMBERED = 'vault';
const PIN = 'pin';
const BIOMETRIC = 'biometric';

function open(userId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName(userId), 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(
  userId: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await open(userId);
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      // The browser otherwise waits for the page to hear the answer before it finishes, and undoes
      // the change if the page is gone by then (ADR 0007). Webviews from before 2019 cannot do this.
      transaction.commit?.();
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

const isKept = (kept: Partial<KeptVaultKey> | undefined): kept is KeptVaultKey =>
  kept?.deviceKey instanceof CryptoKey &&
  typeof kept.sealed === 'string' &&
  typeof kept.vault === 'string';

const load = (userId: string, entry: string) =>
  run<Partial<KeptVaultPin> | undefined>(userId, 'readonly', (store) => store.get(entry));

async function remove(userId: string, entry: string) {
  await run(userId, 'readwrite', (store) => store.delete(entry));
}

/**
 * Where a device notes that the vault was locked, until the remembered key is gone. Deleting the key
 * takes a moment, in which the page may reload or close, and can fail. This is stored at once, and a
 * key found beside it opens nothing. It says nothing about the PIN, the fingerprint or the password,
 * which open the vault as ever.
 *
 * Each lock has a value of its own, so that a deletion one tab asked for earlier does not clear the
 * mark of another tab's later lock.
 */
const lockedKey = (userId: string) => `catch-vault-locked:${userId}`;

function lockMark(userId: string) {
  try {
    return localStorage.getItem(lockedKey(userId));
  } catch {
    return null;
  }
}

/** Marks the vault as locked and returns the mark, or null when the browser cannot store one. */
function markLocked(userId: string) {
  try {
    const mark = crypto.randomUUID();
    localStorage.setItem(lockedKey(userId), mark);
    return mark;
  } catch {
    return null;
  }
}

function clearLockMark(userId: string, mark: string | null) {
  if (mark !== null && lockMark(userId) === mark) localStorage.removeItem(lockedKey(userId));
}

/** Whether the vault was locked here while the device may still hold the key it remembered. */
export const isMarkedLocked = (userId: string) => lockMark(userId) !== null;

export async function rememberVaultKey(userId: string, kept: KeptVaultKey) {
  const mark = lockMark(userId);
  await run(userId, 'readwrite', (store) => store.put(kept, REMEMBERED));
  // Last: a page that goes in between asks for the password once more, and no old key opens.
  clearLockMark(userId, mark);
}

/** The remembered key, or null when there is none or this browser cannot keep one. */
export async function loadVaultKey(userId: string): Promise<KeptVaultKey | null> {
  try {
    const kept = await load(userId, REMEMBERED);
    return isKept(kept) ? kept : null;
  } catch {
    return null;
  }
}

/**
 * Forgets the remembered key; a PIN set on the device stays. From the moment this is called the key
 * opens nothing at the next start, however long deleting it takes. Never rejects. Returns whether the
 * key is gone.
 *
 * `remembered` says that the device is known to have had one: if it can then neither delete the key
 * nor be read, the key may still be there. With `orStay` a device that fails to delete it goes on
 * remembering the vault.
 */
export async function forgetVaultKey(
  userId: string,
  { remembered, orStay = false }: { remembered: boolean; orStay?: boolean },
): Promise<boolean> {
  const before = lockMark(userId);
  const mark = markLocked(userId);
  let gone = true;
  try {
    await remove(userId, REMEMBERED);
  } catch {
    // Since then remembered again, or locked by another tab, which sees to the key itself.
    if (mark !== null && lockMark(userId) !== mark) return true;
    try {
      gone = (await load(userId, REMEMBERED)) === undefined;
    } catch {
      gone = !remembered && before === null;
    }
  }
  // One that was locked before stays so: that lock may have been another tab's.
  if (gone || (orStay && before === null)) clearLockMark(userId, mark);
  return gone;
}

export async function keepVaultPin(userId: string, kept: KeptVaultPin) {
  await run(userId, 'readwrite', (store) => store.put(kept, PIN));
}

/**
 * The key as the device's PIN seals it, or null when no PIN is set here. Throws when the
 * device cannot be read, which must not be mistaken for there being no PIN.
 */
export async function loadVaultPin(userId: string): Promise<KeptVaultPin | null> {
  const kept = await load(userId, PIN);
  if (!isKept(kept)) return null;
  const { salt, iterations, length, failures } = kept as Partial<KeptVaultPin>;
  return typeof salt === 'string' &&
    typeof iterations === 'number' &&
    typeof length === 'number' &&
    typeof failures === 'number'
    ? { ...kept, salt, iterations, length, failures }
    : null;
}

/** Throws when the device could not delete it, so a PIN turned off cannot come back. */
export const forgetVaultPin = (userId: string) => remove(userId, PIN);

export async function keepVaultBiometric(userId: string, kept: KeptVaultBiometric) {
  await run(userId, 'readwrite', (store) => store.put(kept, BIOMETRIC));
}

/**
 * The key as the phone's Keystore sealed it, or null when fingerprint unlock is off here.
 * Throws when the device cannot be read, which must not be mistaken for it being off.
 */
export async function loadVaultBiometric(userId: string): Promise<KeptVaultBiometric | null> {
  const kept = await run<Partial<KeptVaultBiometric> | undefined>(userId, 'readonly', (store) =>
    store.get(BIOMETRIC),
  );
  return typeof kept?.iv === 'string' &&
    typeof kept.sealed === 'string' &&
    typeof kept.vault === 'string'
    ? { iv: kept.iv, sealed: kept.sealed, vault: kept.vault }
    : null;
}

/** Throws when the device could not delete it, so fingerprint unlock turned off stays off. */
export const forgetVaultBiometric = (userId: string) => remove(userId, BIOMETRIC);

/** Where a device notes that it has seen the user's vault (see `hasSeenVault`). */
export const vaultSeenKey = (userId: string) => `catch-vault:${userId}`;

/** Everything a device keeps about a user's vault besides its synced rows, for signing out. */
export function forgetVault(userId: string) {
  localStorage.removeItem(vaultSeenKey(userId));
  return forgetVaultDevice(userId);
}

/**
 * Forgets every copy of the key this device keeps: remembered, sealed under a PIN, and sealed
 * by the Keystore, whose key goes too so that no copy of it left behind opens again.
 */
export async function forgetVaultDevice(userId: string): Promise<void> {
  // It stays if the device fails to delete the key, so that signing in again does not open the vault.
  const mark = markLocked(userId);
  const keystoreKey = forgetBiometricKey(userId).catch(() => {});
  await new Promise<void>((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(databaseName(userId));
      request.onsuccess = () => {
        clearLockMark(userId, mark);
        resolve();
      };
      request.onerror = () => resolve();
      // Another tab holds it open; the deletion goes through once that tab lets go.
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
  await keystoreKey;
}
