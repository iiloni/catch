// @vitest-environment node
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./vaultBiometrics', () => ({ forgetBiometricKey: vi.fn(async () => {}) }));

import {
  forgetVault,
  forgetVaultKey,
  isMarkedLocked,
  type KeptVaultKey,
  keepVaultPin,
  loadVaultKey,
  loadVaultPin,
  rememberVaultKey,
} from './vaultKeyStore';

const USER = 'user-1';
const MARK = `catch-vault-locked:${USER}`;
const known = { remembered: true };
const storage = new Map<string, string>();
let kept: KeptVaultKey;

/** The device fails to delete an entry, as one that is out of space or failing can. */
const failToDelete = () =>
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
    throw new DOMException('Broken', 'UnknownError');
  });

beforeEach(async () => {
  storage.clear();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
  kept = {
    deviceKey: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]),
    sealed: 'sealed',
    vault: 'vault-1',
  };
  await rememberVaultKey(USER, kept);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('forgetting the remembered key', () => {
  it('marks the vault as locked at once, until the key is gone', async () => {
    const forgotten = forgetVaultKey(USER, known);
    expect(isMarkedLocked(USER)).toBe(true);
    expect(await forgotten).toBe(true);
    expect(await loadVaultKey(USER)).toBeNull();
    expect(isMarkedLocked(USER)).toBe(false);
  });

  it('says when the device cannot delete it, stays locked, and works on a later try', async () => {
    const failing = failToDelete();
    expect(await forgetVaultKey(USER, known)).toBe(false);
    expect(await loadVaultKey(USER)).not.toBeNull();
    expect(isMarkedLocked(USER)).toBe(true);
    failing.mockRestore();
    expect(await forgetVaultKey(USER, { remembered: false })).toBe(true);
    expect(isMarkedLocked(USER)).toBe(false);
  });

  it('keeps the PIN, and what is marked holds no key', async () => {
    const pin = { ...kept, sealed: 'under the PIN', salt: 's', iterations: 1, length: 4 };
    await keepVaultPin(USER, { ...pin, failures: 0 });
    failToDelete();
    await forgetVaultKey(USER, known);
    expect(await loadVaultPin(USER)).toMatchObject({ sealed: 'under the PIN' });
    expect([...storage.keys()]).toEqual([MARK]);
    expect(storage.get(MARK)).toMatch(/^[\da-f-]{36}$/);
  });

  it('goes on remembering when asked to, except for a vault that was locked before', async () => {
    failToDelete();
    expect(await forgetVaultKey(USER, { ...known, orStay: true })).toBe(false);
    expect(isMarkedLocked(USER)).toBe(false);
    // Another tab locks it.
    await forgetVaultKey(USER, known);
    expect(await forgetVaultKey(USER, { ...known, orStay: true })).toBe(false);
    expect(isMarkedLocked(USER)).toBe(true);
  });

  it('reports a device that cannot be read only if there was a key to forget', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new DOMException('Closed', 'InvalidStateError');
      },
    });
    expect(await forgetVaultKey(USER, { remembered: false })).toBe(true);
    expect(isMarkedLocked(USER)).toBe(false);
    expect(await forgetVaultKey(USER, known)).toBe(false);
    expect(isMarkedLocked(USER)).toBe(true);
    expect(await forgetVaultKey(USER, { remembered: false })).toBe(false);
  });

  it('still deletes the key where nothing can be marked', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
    expect(await forgetVaultKey(USER, known)).toBe(true);
    expect(await loadVaultKey(USER)).toBeNull();
  });

  it('does not clear the mark of a lock made in another tab meanwhile', async () => {
    const forgotten = forgetVaultKey(USER, known);
    storage.set(MARK, 'another tab');
    expect(await forgotten).toBe(true);
    expect(storage.get(MARK)).toBe('another tab');
  });
});

describe('a second try at the same time', () => {
  it('is not taken for the key being gone, here or in another tab', async () => {
    failToDelete();
    const tries = await Promise.all([forgetVaultKey(USER, known), forgetVaultKey(USER, known)]);
    expect(tries).toEqual([false, false]);
    expect(isMarkedLocked(USER)).toBe(true);
  });
});

describe('remembering the key again', () => {
  it('ends an earlier lock, but not one made while it is stored', async () => {
    const failing = failToDelete();
    await forgetVaultKey(USER, known);
    failing.mockRestore();
    await rememberVaultKey(USER, kept);
    expect(isMarkedLocked(USER)).toBe(false);

    const remembered = rememberVaultKey(USER, kept);
    const forgotten = forgetVaultKey(USER, known);
    await Promise.all([remembered, forgotten]);
    expect(await loadVaultKey(USER)).toBeNull();
  });
});

describe('signing out', () => {
  it('leaves nothing behind', async () => {
    storage.set(`catch-vault:${USER}`, 'true');
    await forgetVault(USER);
    expect(storage.size).toBe(0);
    expect(await loadVaultKey(USER)).toBeNull();
  });

  it('leaves the vault locked for signing in again when the device cannot delete the key', async () => {
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation(() => {
      throw new DOMException('Broken', 'UnknownError');
    });
    await forgetVault(USER);
    expect([...storage.keys()]).toEqual([MARK]);
  });
});
