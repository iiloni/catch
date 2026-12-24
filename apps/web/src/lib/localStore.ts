import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { PersistedCollectionPersistence } from '@tanstack/db-sqlite-persistence-core';
import {
  IndexedDBAdapter,
  type OnlineDetector,
  type StorageAdapter,
  WebOnlineDetector,
} from '@tanstack/offline-transactions';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';

/**
 * The device's copy of one user's synced data, a SQLite database that collections persist
 * to. Each user gets their own, because Electric identifies a shape by its URL alone and
 * every user syncs the same URLs.
 */
export type LocalDatabase = {
  persistence: PersistedCollectionPersistence;
  /** Closes and deletes the database. The page must reload afterwards. */
  destroy: () => Promise<void>;
};

const databaseName = (userId: string) => `catch-${userId}`;
const outboxName = (userId: string) => `catch-outbox-${userId}`;

/** Opens the user's database, or returns null when this device cannot keep one. */
export async function openLocalDatabase(userId: string): Promise<LocalDatabase | null> {
  try {
    const database = Capacitor.isNativePlatform()
      ? await openNativeDatabase(databaseName(userId))
      : await openBrowserDatabase(databaseName(userId));
    // Ask the browser not to evict the database under storage pressure. Installed PWAs are
    // usually granted this; elsewhere it is a hint.
    void navigator.storage?.persist?.().catch(() => false);
    return database;
  } catch (error) {
    // Without a database the app still works online, as it did before offline support.
    console.warn('Local storage is unavailable; notes will not be kept offline.', error);
    return null;
  }
}

/**
 * Where the outbox of writes that have not reached the server is kept: IndexedDB, per user.
 * Signed out there is nothing to write, so it stays in memory.
 */
export function createOutboxStorage(userId: string | null): OutboxStorage {
  return userId ? new IndexedDBOutbox(outboxName(userId), 'transactions') : new MemoryStorage();
}

type OutboxStorage = StorageAdapter & {
  /** Rejects when the store cannot be opened. */
  open: () => Promise<void>;
};

/**
 * The library's store keeps a connection the browser has closed, as it can under storage
 * pressure, and answers a read that fails with nothing. Changes that wait in the outbox must not
 * pass for sent, so this one opens it again, and rejects when it still cannot be read.
 */
class IndexedDBOutbox extends IndexedDBAdapter {
  constructor(dbName: string, storeName: string) {
    super(dbName, storeName);
    // Calls that overlap share one connection: one nobody kept could never be closed, and would
    // hold up deleting the outbox.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const openDB = this['openDB'].bind(this);
    let opening: Promise<IDBDatabase> | null = null;
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['openDB'] = () => {
      opening ??= openDB().finally(() => {
        opening = null;
      });
      return opening;
    };
    // Private, but every read and write goes through it.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const getStore = this['getStore'].bind(this);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['getStore'] = async (mode?: IDBTransactionMode) => {
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const connection = await this['openDB']();
      try {
        return await getStore(mode);
      } catch {
        // biome-ignore lint/complexity/useLiteralKeys: private.
        if (this['db'] === connection) this['db'] = null;
        return getStore(mode);
      }
    };
  }

  async open() {
    // Kept open for the reads that follow.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    await this['getStore']('readonly');
  }

  override async get(key: string) {
    return (await this.read<string | undefined>((store) => store.get(key))) ?? null;
  }

  override keys() {
    return this.read((store) => store.getAllKeys() as IDBRequest<string[]>);
  }

  private read<T>(ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const attempt = async () => {
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const request = ask(await this['getStore']('readonly'));
      return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    };
    // Once more for a connection that closes while it answers.
    return attempt().catch(attempt);
  }
}

export function deleteOutbox(userId: string) {
  // Finishes once the outbox's connection closes, at the latest when the page reloads.
  indexedDB.deleteDatabase(outboxName(userId));
}

/**
 * The ids of the writes in an account's outbox, read from its store without starting it: for
 * an account this page has not opened, or whose outbox another tab keeps. Rejects when the
 * store cannot be read, which is not the same as having nothing in it.
 */
export function queuedWriteIds(userId: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(outboxName(userId));
    let missing = false;
    // No outbox yet. Opening must not leave an empty database for the outbox to find.
    request.onupgradeneeded = (event) => {
      missing = event.oldVersion === 0;
      request.transaction?.abort();
    };
    request.onerror = () => (missing ? resolve([]) : reject(request.error));
    request.onsuccess = () => {
      const outbox = request.result;
      try {
        const keys = outbox.transaction('transactions').objectStore('transactions').getAllKeys();
        // The library keeps each write under `tx:<id>`.
        keys.onsuccess = () => resolve(keys.result.map((key) => String(key).replace(/^tx:/, '')));
        keys.onerror = () => reject(keys.error);
      } catch (error) {
        reject(error);
      } finally {
        // Closing waits for the read, then lets go of the outbox so it can be deleted.
        outbox.close();
      }
    };
  });
}

/** Deletes the database of an account this page has not opened: one that is not in use. */
export async function deleteLocalDatabase(userId: string) {
  const name = databaseName(userId);
  if (Capacitor.isNativePlatform()) await (await openNativeDatabase(name)).destroy();
  else await removeBrowserDatabase(name);
}

/** The VFS keeps a database and its journals as files named after it. */
async function removeBrowserDatabase(name: string) {
  const root = await navigator.storage.getDirectory();
  for await (const entryName of root.keys()) {
    if (entryName.startsWith(name)) await root.removeEntry(entryName, { recursive: true });
  }
}

class MemoryStorage implements OutboxStorage {
  open = async () => {};
  private readonly entries = new Map<string, string>();
  get = async (key: string) => this.entries.get(key) ?? null;
  set = async (key: string, value: string) => void this.entries.set(key, value);
  delete = async (key: string) => void this.entries.delete(key);
  keys = async () => [...this.entries.keys()];
  clear = async () => this.entries.clear();
}

/** How long a tab that starts waits for others to open their databases. */
const OPEN_TURN_MS = 3000;

/**
 * Opens a database while no other tab is opening one. Before it opens any, wa-sqlite deletes
 * the temporary directories (`.ahp-*`) closed tabs left behind. Two workers can list the same
 * one, and the second to delete it fails, which would leave its tab without a database. The
 * directories are shared by every account's database, and so is this lock. It covers only the
 * worker's start.
 */
async function openInTurn<T>(open: () => Promise<T>): Promise<T> {
  const start = async () => {
    try {
      return await open();
    } catch (error) {
      // A tab on an older build takes no turns. The worker reports a failure of the file system
      // as INTERNAL, without the original error's name.
      if (!(error instanceof Error && 'code' in error && error.code === 'INTERNAL')) throw error;
      return open();
    }
  };
  if (!navigator.locks) return start();
  const signal = AbortSignal.timeout(OPEN_TURN_MS);
  try {
    return await navigator.locks.request('catch-open-database', { signal }, start);
  } catch (error) {
    // A tab that is stuck must not keep the others from starting. Aborting takes this one out
    // of the line, so it has not opened anything yet.
    if (signal.aborted && error === signal.reason) return start();
    throw error;
  }
}

async function openBrowserDatabase(name: string): Promise<LocalDatabase> {
  const {
    BrowserCollectionCoordinator,
    createBrowserWASQLitePersistence,
    openBrowserWASQLiteOPFSDatabase,
  } = await import('@tanstack/browser-db-sqlite-persistence');
  const database = await openInTurn(() =>
    openBrowserWASQLiteOPFSDatabase({ databaseName: `${name}.sqlite` }),
  );
  const persistence = createBrowserWASQLitePersistence({ database });
  type CoordinatorAdapter = NonNullable<
    ConstructorParameters<typeof BrowserCollectionCoordinator>[0]['adapter']
  >;
  const adapters = new Map<string, CoordinatorAdapter>();
  function adapterFor(collectionId: string) {
    const adapter = adapters.get(collectionId);
    if (!adapter) throw new Error(`No persistence adapter for ${collectionId}`);
    return adapter;
  }
  // Tabs share the database: one leader writes to it and relays changes to the others.
  // The package otherwise gives the coordinator the last-created schema adapter, which
  // resets unrelated collections when their schema versions differ. Route by collection.
  const coordinator = new BrowserCollectionCoordinator({
    dbName: name,
    adapter: {
      loadSubset: (id, options, context) => adapterFor(id).loadSubset(id, options, context),
      applyCommittedTx: (id, transaction) => adapterFor(id).applyCommittedTx(id, transaction),
      ensureIndex: (id, signature, spec) => adapterFor(id).ensureIndex(id, signature, spec),
      getStreamPosition: async (id) =>
        (await adapterFor(id).getStreamPosition?.(id)) ?? {
          latestTerm: 0,
          latestSeq: 0,
          latestRowVersion: 0,
        },
      pullSince: async (id, version) =>
        (await adapterFor(id).pullSince?.(id, version)) ?? {
          latestRowVersion: 0,
          requiresFullReload: true,
        },
    },
  });
  return {
    persistence: {
      ...persistence,
      coordinator,
      resolvePersistenceForCollection: (options) => {
        const resolved = persistence.resolvePersistenceForCollection?.(options) ?? persistence;
        adapters.set(options.collectionId, resolved.adapter);
        return { ...resolved, coordinator };
      },
    },
    destroy: async () => {
      coordinator.dispose();
      await database.close?.();
      await removeBrowserDatabase(name);
    },
  };
}

async function openNativeDatabase(name: string): Promise<LocalDatabase> {
  const [{ CapacitorSQLite, SQLiteConnection }, { createCapacitorSQLitePersistence }] =
    await Promise.all([
      import('@capacitor-community/sqlite'),
      import('@tanstack/capacitor-db-sqlite-persistence'),
    ]);
  const sqlite = new SQLiteConnection(CapacitorSQLite);
  // Live reload re-runs this module while the native connection stays open.
  const consistent = (await sqlite.checkConnectionsConsistency()).result;
  const existing = consistent && (await sqlite.isConnection(name, false)).result;
  const connection = existing
    ? await sqlite.retrieveConnection(name, false)
    : await sqlite.createConnection(name, false, 'no-encryption', 1, false);
  if (!(await connection.isDBOpen()).result) await connection.open();
  return {
    persistence: createCapacitorSQLitePersistence({ database: connection }),
    destroy: async () => {
      await connection.delete();
      await sqlite.closeConnection(name, false);
    },
  };
}

/**
 * Whether the device has a network connection. The Android app asks the OS through the
 * Network plugin rather than trusting the WebView's `navigator.onLine`.
 */
export function createOnlineDetector(): OnlineDetector & { isConnected: () => boolean } {
  const network = Capacitor.isNativePlatform()
    ? new NativeOnlineDetector()
    : new WebOnlineDetector();
  let blocked = Boolean(getSyncStatus().incompatibility);
  const unsubscribe = subscribeToSyncStatus(() => {
    const next = Boolean(getSyncStatus().incompatibility);
    if (next === blocked) return;
    blocked = next;
    network.notifyOnline();
  });
  return {
    isOnline: () => network.isOnline() && !blocked,
    isConnected: () => network.isOnline(),
    subscribe: (listener) => network.subscribe(listener),
    notifyOnline: () => network.notifyOnline(),
    dispose: () => {
      unsubscribe();
      network.dispose();
    },
  };
}

class NativeOnlineDetector extends WebOnlineDetector {
  private connected = navigator.onLine;

  constructor() {
    super();
    void Network.getStatus().then((status) => this.update(status.connected));
    void Network.addListener('networkStatusChange', (status) => this.update(status.connected));
  }

  private update(connected: boolean) {
    if (connected === this.connected) return;
    this.connected = connected;
    // Listeners check `isOnline`, so telling them about a lost connection is harmless.
    this.notifyOnline();
  }

  override isOnline() {
    return this.connected;
  }
}
