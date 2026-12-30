import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { SQLiteConnection } from '@capacitor-community/sqlite';
import type {
  PersistedCollectionPersistence,
  PersistedTx,
  PersistenceAdapter,
} from '@tanstack/db-sqlite-persistence-core';
import {
  IndexedDBAdapter,
  type OnlineDetector,
  type StorageAdapter,
  WebOnlineDetector,
} from '@tanstack/offline-transactions';
import { onServerBack, serverGivesRows } from './compatibility';
import { finishedWrites } from './finishedWrites';
import {
  isPast,
  type LogPosition,
  logPosition,
  RESUME_KEY,
  resumeState,
  startOverFrom,
} from './shapeLog';
import type { GoesOn } from './signOutLock';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';
import type { SavedRows, TakenStore } from './takenWrites';

/**
 * The device's copy of one user's synced data, a SQLite database that collections persist
 * to. Each user gets their own, because Electric identifies a shape by its URL alone and
 * every user syncs the same URLs.
 */
export type LocalDatabase = {
  persistence: PersistedCollectionPersistence;
  rows: SavedRows;
  /** Closes the database, and deletes it if the sign-out `goesOn`. The page must reload afterwards. */
  destroy: (goesOn: GoesOn) => Promise<void>;
};

const databaseName = (userId: string) => `catch-${userId}`;
export const outboxName = (userId: string) => `catch-outbox-${userId}`;

/**
 * Opens the user's database, or returns null when this device cannot keep one. `onUnread` is called
 * for a collection whose rows it then cannot read. That one has to start over, which it does as if
 * the device had none.
 */
export async function openLocalDatabase(
  userId: string,
  onUnread: (collectionId: string) => void = () => {},
): Promise<LocalDatabase | null> {
  try {
    const database = Capacitor.isNativePlatform()
      ? await openNativeDatabase(databaseName(userId), onUnread)
      : await openBrowserDatabase(databaseName(userId), onUnread);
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
 * Signed out there is nothing to write, so it stays in memory. `signOutSettled` waits for a
 * sign-out to finish, or to be found cut short, by when `isSigningOut` says which.
 */
export function createOutboxStorage(
  userId: string | null,
  isSigningOut = () => false,
  hold: Partial<SignOutHold> = {},
): OutboxStorage {
  if (!userId) return new MemoryStorage();
  return new IndexedDBOutbox(outboxName(userId), 'transactions', isSigningOut, {
    isHeld: isSigningOut,
    isEarlier: () => false,
    settled: async () => {},
    ...hold,
  });
}

/** How a sign-out holds up new writes. */
type SignOutHold = {
  /** Whether a new write has to wait: also while the sign-out counts those it would delete. */
  isHeld: () => boolean;
  /** Whether the write with this id was made before that, so that the count waits for it. */
  isEarlier: (id: string) => boolean;
  /** Settles once the sign-out has finished, or has been called off. */
  settled: () => Promise<void>;
};

type OutboxStorage = StorageAdapter & {
  /** Whether new writes wait for a sign-out to settle. */
  isWaiting: () => boolean;
  /** Rejects when the store cannot be opened. */
  open: () => Promise<void>;
  /**
   * Takes a queued write out and puts it back, both or neither, so it is never missing. Rejects when
   * the device can do neither.
   */
  rehearseRemoval: (id: string) => Promise<void>;
  /** The writes the server has taken, kept in the same store. Null where nothing is. */
  taken: TakenStore | null;
};

/** How the library names a queued write, and this app one that the server has taken. */
const QUEUED = 'tx:';
const TAKEN = 'taken:';

/**
 * Has the browser finish a transaction by itself. It otherwise ends one only after the page has heard
 * the last answer, and undoes it, with all that wait behind it, if the page goes away before that.
 * A page that is busy drawing a change hears late. Webviews from before 2019 cannot do this.
 */
const commitNow = ({ transaction }: IDBObjectStore) => transaction.commit?.();

/**
 * How long a new write waits for a sign-out to settle. One takes some ten seconds at most, but the
 * browser may have put its tab to sleep, and what is not stored must not pass for safe for long.
 */
export const SIGN_OUT_WAIT_MS = 30_000;

/**
 * The library's store keeps a connection the browser has closed, as it can under storage
 * pressure, and answers a read that fails with nothing. Changes that wait in the outbox must not
 * pass for sent, so this one opens it again, and rejects when it still cannot be read.
 */
class IndexedDBOutbox extends IndexedDBAdapter {
  /** Queued writes that have left. One stored again, with its rows corrected, would be resent. */
  private readonly gone = new Set<string>();
  /** Those this page has stored or read. */
  private readonly known = new Set<string>();
  /** New writes wait here for a sign-out to settle. */
  private waiting: Promise<void> | null = null;

  constructor(
    dbName: string,
    storeName: string,
    private readonly isSigningOut: () => boolean,
    private readonly hold: SignOutHold,
  ) {
    super(dbName, storeName);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const waitForWrite = this['waitForWrite'].bind(this);
    // A change is on the screen by now, so a reload must not lose it.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['waitForWrite'] = (asked: IDBObjectStore, write: () => void) =>
      waitForWrite(asked, () => {
        write();
        commitNow(asked);
      });
    // Calls that overlap share one connection: one nobody kept could never be closed, and would
    // hold up deleting the outbox.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const openDB = this['openDB'].bind(this);
    let opening: Promise<IDBDatabase> | null = null;
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['openDB'] = () => {
      opening ??= this.openAfterSignOut(openDB).finally(() => {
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

  private async openAfterSignOut(openDB: () => Promise<IDBDatabase>) {
    // Another tab may have deleted it, and reading would make it anew too.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    if (this['db'] === null) this.refuseWhileSigningOut();
    const connection = await openDB();
    // Another tab that signs the account out deletes the outbox. Kept open, this connection would
    // hold that up, and with it signing in again, and what is queued here since would go with it.
    connection.onversionchange = () => {
      connection.close();
      // biome-ignore lint/complexity/useLiteralKeys: private.
      if (this['db'] === connection) this['db'] = null;
    };
    return connection;
  }

  async open() {
    // Kept open for the reads that follow.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    commitNow(await this['getStore']('readonly'));
  }

  override async get(key: string) {
    const value = (await this.read<string | undefined>((store) => store.get(key))) ?? null;
    if (value !== null) this.known.add(key);
    return value;
  }

  override keys() {
    return this.read((store) => store.getAllKeys() as IDBRequest<string[]>);
  }

  override async set(key: string, value: string) {
    // One it has already stays as it is. If this failed, the library would set no time for the next
    // try, and the write would still wait if the sign-out was cut short.
    if (this.isSigningOut() && this.known.has(key)) return;
    // The account stays if its sign-out is cut short, and then this must not be lost. Another tab
    // can find that first: what is written then still goes after what waits here.
    if (this.isSigningOut() || (this.isLater(key) && (this.hold.isHeld() || this.waiting)))
      await this.waitForSignOut();
    this.refuseWhileSigningOut();
    if (this.gone.has(key)) return;
    await super.set(key, value);
    this.known.add(key);
  }

  override async delete(key: string) {
    if (key.startsWith(QUEUED)) this.gone.add(key);
    // The library's own would say that it went well when the store cannot be opened.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const store = await this['getStore']('readwrite');
    // biome-ignore lint/complexity/useLiteralKeys: private.
    await this['waitForWrite'](store, () => store.delete(key));
  }

  async rehearseRemoval(id: string) {
    this.refuseWhileSigningOut();
    const key = QUEUED + id;
    const value = await this.get(key);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const store = await this['getStore']('readwrite');
    // One that has left meanwhile must not come back.
    if (value === null || this.gone.has(key)) return commitNow(store);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    await this['waitForWrite'](store, () => {
      store.delete(key);
      store.put(value, key);
    });
  }

  readonly taken: TakenStore = {
    take: async (id, value) => {
      this.refuseWhileSigningOut();
      this.gone.add(QUEUED + id);
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const store = await this['getStore']('readwrite');
      // biome-ignore lint/complexity/useLiteralKeys: private.
      await this['waitForWrite'](store, () => {
        store.put(value, TAKEN + id);
        store.delete(QUEUED + id);
      });
    },
    all: async () => {
      const keys = (await this.keys()).filter((key) => key.startsWith(TAKEN));
      const kept = await Promise.all(
        keys.map(async (key) => ({ id: key.slice(TAKEN.length), value: await this.get(key) })),
      );
      return kept.flatMap(({ id, value }) => (value === null ? [] : [{ id, value }]));
    },
    get: (id) => this.get(TAKEN + id),
    revise: (id, revise) => this.revise(TAKEN + id, revise),
    forget: (id, value) =>
      this.revise(TAKEN + id, (kept) => (value === undefined || kept === value ? null : kept)),
  };

  /**
   * Stores what `revise` makes of an entry, or deletes it for null. Not one that is not there.
   * One transaction could do this too, but it would wait for this page to hear what it read. A change
   * made meanwhile would wait behind it, in another tab as well, and be lost if its page went away.
   * So the two parts are committed as they are made, and a lock keeps other tabs out in between. Each
   * entry has its own, since a tab that is busy keeps it until it has heard both answers.
   */
  private async revise(key: string, revise: (value: string) => string | null) {
    const run = async () => {
      this.refuseWhileSigningOut();
      const kept = await this.get(key);
      if (kept === null) return;
      const next = revise(kept);
      if (next === kept) return;
      // The account may have started to sign out since.
      this.refuseWhileSigningOut();
      await (next === null ? this.delete(key) : super.set(key, next));
    };
    // Without locks there is one page only, as in the app with live reload. A browser over plain HTTP
    // has none either, but keeps no rows there, and so no taken writes.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const name = `${this['dbName']}:${key}`;
    await (navigator.locks ? navigator.locks.request(name, run) : run());
  }

  isWaiting() {
    return this.waiting !== null;
  }

  /** Whether a write is not one of those that a sign-out counts. */
  private isLater(key: string) {
    return !this.known.has(key) && !this.hold.isEarlier(key.slice(QUEUED.length));
  }

  private waitForSignOut() {
    this.waiting ??= Promise.race([this.hold.settled(), wait(SIGN_OUT_WAIT_MS)]).finally(() => {
      this.waiting = null;
    });
    return this.waiting;
  }

  /** The outbox may be deleted by then, and opening it again would make it anew. */
  private refuseWhileSigningOut() {
    if (this.isSigningOut()) throw new Error('This account is signing out.');
  }

  private read<T>(ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const attempt = async () => {
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const store = await this['getStore']('readonly');
      const request = ask(store);
      // Changes wait for the reads before them.
      commitNow(store);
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
 * The ids of the writes in an account's outbox that are not sent, read from its store without
 * starting it: for an account this page has not opened, or whose outbox another tab keeps. Rejects
 * when the store cannot be read, which is not the same as having nothing in it.
 */
export async function queuedWriteIds(userId: string): Promise<string[]> {
  // Before the outbox is read, or one that leaves it in between would count.
  const finished = await finishedWrites(outboxName(userId));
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
        const store = outbox.transaction('transactions').objectStore('transactions');
        const keys = store.getAllKeys();
        // The tab that keeps the outbox may be waiting to store a change.
        commitNow(store);
        keys.onsuccess = () =>
          resolve(
            keys.result
              .map(String)
              // Not those the server has taken.
              .filter((key) => key.startsWith(QUEUED))
              .map((key) => key.slice(QUEUED.length))
              .filter((id) => !finished.has(id)),
          );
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
  if (Capacitor.isNativePlatform()) await removeNativeDatabase(name);
  else await removeBrowserDatabase(name);
}

const browserFile = (name: string) => `${name}.sqlite`;

/**
 * The VFS keeps a database and its journals as files named after it. Rejects if any is left, as one
 * that a tab still has open is, once it has deleted what it can.
 */
async function removeBrowserDatabase(name: string) {
  // Without a file system, as over plain HTTP, there never was a database.
  const root = await navigator.storage?.getDirectory?.();
  if (!root) return;
  const files: string[] = [];
  // With the dot, or an account whose id starts with this one's would lose its database.
  for await (const entryName of root.keys())
    if (entryName.startsWith(`${name}.`)) files.push(entryName);
  const errors: unknown[] = [];
  // The database sorts before its journals. While it is there they stay too: its account may sign in
  // again and open it, and one cut off in the middle of a save is broken without its journal.
  for (const entryName of files.sort()) {
    try {
      await root.removeEntry(entryName, { recursive: true });
    } catch (error) {
      if (entryName === browserFile(name)) throw error;
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

/** Whether a database was not deleted because a tab, maybe one that is closing, has it open. */
export const isInUse = (error: unknown) =>
  error instanceof DOMException && error.name === 'NoModificationAllowedError';

class MemoryStorage implements OutboxStorage {
  isWaiting = () => false;
  open = async () => {};
  rehearseRemoval = async () => {};
  readonly taken = null;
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

/** Runs a collection's saves one at a time, in every page that has the database open. */
type SaveQueue = (collectionId: string, save: () => Promise<void>) => Promise<void>;

/** The collections of which this page has more than the device, by why. */
type Unsaved = {
  /** It streamed rows that were not saved, and may go on once they are. */
  behind: Set<string>;
  /** The device did not give its rows. The page has the server's, and saves none of them. */
  unread: Set<string>;
};

/** Who wants to know where the rows are that a page starts with, by collection. */
type Starts = Map<string, Set<(position: LogPosition | null) => void>>;

/** How many statements the database has answered, for every collection: it takes one at a time. */
type Answers = { count: number };

/** A database's function that runs a statement, with each answer counted. An error is one too. */
const counted =
  <A extends unknown[], T>(answers: Answers, run: (...asked: A) => Promise<T>) =>
  async (...asked: A) => {
    try {
      return await run(...asked);
    } finally {
      answers.count++;
    }
  };

/** How long the database may answer nothing before a page stops counting on it. */
const SILENT_MS = 10_000;
const TICK_MS = 1000;

/**
 * Calls back each time the database has answered nothing for `SILENT_MS`. One that is slow, or busy
 * with other collections, is not silent. It counts ticks rather than looks at a clock: a device that
 * slept, or a page that was busy, has not listened for that long. Returns how to stop.
 */
function onSilence(answers: Answers, onSilent: () => void) {
  let heard = answers.count;
  let silentFor = 0;
  const timer = setInterval(() => {
    silentFor = answers.count === heard ? silentFor + TICK_MS : 0;
    heard = answers.count;
    if (silentFor < SILENT_MS) return;
    silentFor = 0;
    onSilent();
  }, TICK_MS);
  return () => clearInterval(timer);
}

/**
 * Settles as the read does, but rejects one of a silent database while the server can give the rows of
 * this collection instead. Offline, behind a proxy that refuses them, or while sync is paused, the
 * device's are all there is, so it waits on.
 */
function readOrGiveUp<T>(id: string, reading: Promise<T>, answers: Answers) {
  return new Promise<T>((resolve, reject) => {
    let asking = false;
    const stop = onSilence(answers, async () => {
      if (asking) return;
      asking = true;
      const heard = answers.count;
      const givesRows = await serverGivesRows(id);
      asking = false;
      // The database may have answered while the server was asked.
      if (!givesRows || answers.count !== heard) return;
      stop();
      reject(new Error('The database does not answer.'));
    });
    reading.then(resolve, reject).finally(stop);
  });
}

/** Settles as the work does, or resolves once the database is silent. */
function whileAnswering(answers: Answers, work: Promise<void>, onSilent = () => {}) {
  return new Promise<void>((resolve, reject) => {
    const stop = onSilence(answers, () => {
      stop();
      onSilent();
      resolve();
    });
    work.then(resolve, reject).finally(stop);
  });
}

/** The collection whose rows a page needs first. */
const FIRST = 'notes';

/**
 * Has an adapter's calls wait for their turn. `end` says that a collection's rows were read, or given
 * up on.
 *
 * The notes go first until their rows are there. The database takes one statement at a time, and with
 * a dozen collections in line they would come after most of the others.
 *
 * The calls that come while an adapter answers its first wait for that. The package sets up its tables
 * before it answers any, and would do so again for each that comes before it is done: at the start
 * that was half of all statements.
 */
function readInTurn() {
  let isOver = false;
  let end = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  /** What is read of the notes now. */
  let reading: Promise<unknown> | null = null;
  async function turnOf(id: string) {
    while (id !== FIRST && reading) {
      const current = reading;
      await current;
      // The next one for them comes right after it, if there is one.
      await wait(0);
      if (reading === current) reading = null;
    }
  }
  return {
    /** A read for the collection has begun, which may wait for a lock before it asks the database. */
    begin: (id: string, work: Promise<unknown>) => {
      if (id === FIRST && !isOver) reading = Promise.race([work.catch(() => {}), ended]);
    },
    end: (id: string) => {
      if (id !== FIRST) return;
      isOver = true;
      end();
    },
    /** For the calls of one adapter. */
    forAdapter: () => {
      let first: Promise<unknown> | null = null;
      return <A extends unknown[], T>(ask: (id: string, ...asked: A) => Promise<T>) =>
        async (id: string, ...asked: A) => {
          await turnOf(id);
          if (first) await first;
          const answer = ask(id, ...asked);
          // Only one that runs. The notes would wait for ever for one that still waits for them.
          first ??= answer.catch(() => {});
          return answer;
        };
    },
  };
}

type StreamPosition = Awaited<ReturnType<NonNullable<PersistenceAdapter['getStreamPosition']>>>;

/** Whether the device has every row up to the saved offset. */
function isGapless(saved: ReturnType<typeof resumeState>, position: StreamPosition | undefined) {
  if (saved?.kind !== 'resume' || saved.gapless === undefined) return false;
  return saved.gapless === position?.latestRowVersion;
}

/** The save's metadata, with a log that was given up on still saying where the rows from it are. */
function keepPlace(
  { collectionMetadataMutations }: PersistedTx,
  savedAt: LogPosition | null,
): PersistedTx['collectionMetadataMutations'] {
  return collectionMetadataMutations?.map((mutation) =>
    mutation.type === 'set' && savedAt && resumeState([mutation])?.kind === 'reset'
      ? { ...mutation, value: { ...(mutation.value as object), savedAt } }
      : mutation,
  );
}

/** The save's metadata, whose offset then says that no row before it is missing. */
function markGapless({ collectionMetadataMutations }: PersistedTx, rowVersion: number) {
  return collectionMetadataMutations?.map((mutation) =>
    mutation.type === 'set' && resumeState([mutation])?.kind === 'resume'
      ? { ...mutation, value: { ...(mutation.value as object), gapless: rowVersion } }
      : mutation,
  );
}

/**
 * Makes an adapter keep a collection's saved rows those of the offset saved with them, whichever
 * tabs save.
 * Every tab saves what it streams. Left to itself the package drops a save that another tab
 * numbered alike, and lets a slow tab put older rows back. The next offset saved would then
 * claim rows the device does not have, and Electric would never send them again.
 *
 * A build from before this may have saved such an offset, or a tab still open on one may do so at
 * any time. So an offset with no row missing before it is marked with the version of the rows,
 * which every save raises. One without the mark, or with an earlier version, is not resumed from:
 * the rows show until a new snapshot replaces them.
 *
 * It relies on the collections syncing eagerly, so that every full snapshot truncates, and on each
 * save naming the offset of its own rows (`ShapeLogs.fetchFor`).
 */
function saveInOrder(
  adapter: PersistenceAdapter,
  inTurn: SaveQueue,
  { behind, unread }: Unsaved,
  starts: Starts,
  answers: Answers,
  turns: ReturnType<typeof readInTurn>,
  onUnread: (collectionId: string) => void,
) {
  const inOrder = turns.forAdapter();
  const apply = inOrder(adapter.applyCommittedTx.bind(adapter));
  const load =
    adapter.loadCollectionMetadata && inOrder(adapter.loadCollectionMetadata.bind(adapter));
  const streamPosition =
    adapter.getStreamPosition && inOrder(adapter.getStreamPosition.bind(adapter));
  const loadRows = inOrder(adapter.loadSubset.bind(adapter));
  /** How far along the log the collection's saved rows are. */
  const savedPosition = async (id: string) => logPosition(resumeState(await load?.(id)));
  /** Collections whose rows this page has read. */
  const read = new Set<string>();

  async function save(id: string, transaction: PersistedTx) {
    const next = resumeState(transaction.collectionMetadataMutations);
    const saved = next && resumeState(await load?.(id));
    // Asked after what is saved: a tab on an older build does not wait for its turn.
    const position = await streamPosition?.(id);
    const gapless = isGapless(saved, position);
    // A page that starts over from a snapshot says so before it has one. Of rows with tags no
    // page ever resumes, so nothing is gained by saving that, and the tab that kept them up to
    // date could not go on if this page closed first. Nor does any resume where rows may be missing,
    // and a page that opens offline needs to know where those it has are (`TakenWrites`).
    if (
      next?.kind === 'reset' &&
      saved?.kind === 'resume' &&
      (saved.requiresTagState !== false || !gapless) &&
      transaction.mutations.length === 0 &&
      !transaction.truncate
    )
      return;
    if (next?.kind === 'resume') {
      const sameLog = saved?.kind === 'resume' && saved.handle === next.handle;
      // Nothing may have changed since the rows were saved, but some of them can be missing. An older
      // snapshot is of no use: a tab that has saved more would go on over it, and leave a gap.
      const repairs = sameLog && transaction.truncate && !gapless && next.offset === saved.offset;
      if (sameLog && !repairs && !isPast(next.offset, saved.offset)) {
        behind.delete(id);
        return;
      }
      if (!transaction.truncate && (!sameLog || behind.has(id))) {
        behind.add(id);
        return;
      }
    }
    const rowVersion = (position?.latestRowVersion ?? 0) + 1;
    await apply(id, {
      ...transaction,
      ...(position && {
        term: Math.max(position.latestTerm, 1),
        seq: position.latestSeq + 1,
        rowVersion,
      }),
      ...((transaction.truncate || gapless) && {
        collectionMetadataMutations: markGapless(transaction, rowVersion),
      }),
      ...(next?.kind === 'reset' &&
        !transaction.truncate && {
          collectionMetadataMutations: keepPlace(transaction, logPosition(saved)),
        }),
    });
    if (transaction.truncate) behind.delete(id);
  }

  adapter.applyCommittedTx = async (id, transaction) => {
    if (unread.has(id)) return;
    try {
      await inTurn(id, () => save(id, transaction));
    } catch (error) {
      // They are on screen all the same, and the next start streams them again.
      behind.add(id);
      console.warn('Could not keep rows on this device.', error);
    }
  };
  /** What a collection asks as it starts. Without the device it starts as on a new one. */
  async function start<T>(id: string, ask: () => Promise<T>, nothing: T) {
    if (unread.has(id)) return nothing;
    try {
      const asking = ask();
      turns.begin(id, asking);
      return await readOrGiveUp(id, asking, answers);
    } catch (error) {
      giveUp(id, error);
      return nothing;
    }
  }
  function giveUp(id: string, error: unknown) {
    unread.add(id);
    turns.end(id);
    console.warn(`This page takes all of ${id} from the server.`, error);
  }
  if (streamPosition)
    adapter.getStreamPosition = (id) =>
      start(id, () => streamPosition(id), { latestTerm: 0, latestSeq: 0, latestRowVersion: 0 });
  // Also asked as a collection starts again in an open page: it goes on from the saved offset
  // then, with nothing missing before it, or takes a new snapshot.
  if (load)
    adapter.loadCollectionMetadata = (id) => {
      const ask = async () => {
        let metadata: Awaited<ReturnType<typeof load>> = [];
        await inTurn(id, async () => {
          metadata = await load(id);
          const saved = resumeState(metadata);
          if (saved?.kind === 'resume' && !isGapless(saved, await streamPosition?.(id)))
            metadata = metadata.map((each) =>
              each.key === RESUME_KEY ? { ...each, value: startOverFrom(saved) } : each,
            );
          behind.delete(id);
        });
        return metadata;
      };
      return start(id, ask, []);
    };
  adapter.loadSubset = async (id, ...asked) => {
    if (unread.has(id)) return [];
    if (read.has(id)) return loadRows(id, ...asked);
    const ask = async () => {
      const rows = await loadRows(id, ...asked);
      // After the rows, since other tabs save too: read before, it could fall short of them. If this
      // fails the rows are of use all the same, and whoever wants to know asks again.
      const waiting = starts.get(id);
      if (waiting?.size)
        await savedPosition(id).then(
          (position) => {
            const all = [...waiting];
            waiting.clear();
            // The rows are in the collection by then.
            setTimeout(() => {
              for (const tell of all) tell(position);
            });
          },
          () => {},
        );
      return rows;
    };
    try {
      const asking = ask();
      turns.begin(id, asking);
      const rows = await readOrGiveUp(id, asking, answers);
      read.add(id);
      turns.end(id);
      return rows;
    } catch (error) {
      // The stream goes on from the device's offset by now, which needs its rows.
      giveUp(id, error);
      onUnread(id);
      return [];
    }
  };

  return savedPosition;
}

/** The collections' adapters, each made to save in order. The packages make one per schema version. */
function orderedAdapters(
  persistence: PersistedCollectionPersistence,
  inTurn: SaveQueue,
  answers: Answers,
  onUnread: (collectionId: string) => void,
) {
  type Position = () => Promise<LogPosition | null>;
  const ordered = new Map<PersistenceAdapter, ReturnType<typeof saveInOrder>>();
  const positions = new Map<string, Position>();
  const unsaved: Unsaved = { behind: new Set(), unread: new Set() };
  const starts: Starts = new Map();
  const turns = readInTurn();
  const resolve = (
    options: Parameters<
      NonNullable<PersistedCollectionPersistence['resolvePersistenceForCollection']>
    >[0],
  ) => {
    const resolved = persistence.resolvePersistenceForCollection?.(options) ?? persistence;
    const { adapter } = resolved;
    const position =
      ordered.get(adapter) ??
      saveInOrder(adapter, inTurn, unsaved, starts, answers, turns, onUnread);
    ordered.set(adapter, position);
    positions.set(options.collectionId, () => position(options.collectionId));
    return resolved;
  };
  const savedPosition = async (id: string) => {
    if (unsaved.unread.has(id)) throw new Error(`The device did not give the rows of ${id}.`);
    return (await positions.get(id)?.()) ?? null;
  };
  const rows: SavedRows = {
    savedPosition,
    startingPosition: (id, hydrated) =>
      new Promise((resolve, reject) => {
        // A tab that takes the outbox over as it starts asks twice.
        const waiting = starts.get(id) ?? new Set();
        starts.set(id, waiting.add(resolve));
        hydrated.then(() => {
          if (waiting.delete(resolve)) savedPosition(id).then(resolve, reject);
        }, reject);
      }),
    whileAnswering: (work) =>
      whileAnswering(answers, work, () =>
        console.warn('This page goes on without a database that does not answer.'),
      ),
    isBehind: (id) => unsaved.behind.has(id) || unsaved.unread.has(id),
  };
  return { resolve, rows };
}

/** How long a sign-out waits for the database to close. */
const CLOSE_MS = 5000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function openBrowserDatabase(
  name: string,
  onUnread: (collectionId: string) => void,
): Promise<LocalDatabase> {
  const {
    BrowserCollectionCoordinator,
    createBrowserWASQLitePersistence,
    openBrowserWASQLiteOPFSDatabase,
  } = await import('@tanstack/browser-db-sqlite-persistence');
  const database = await openInTurn(() =>
    openBrowserWASQLiteOPFSDatabase({ databaseName: browserFile(name) }),
  );
  const answers: Answers = { count: 0 };
  const persistence = createBrowserWASQLitePersistence({
    database: {
      execute: <T>(sql: string, params?: readonly unknown[]) =>
        counted(answers, () => database.execute<T>(sql, params))(),
    },
  });
  type CoordinatorAdapter = NonNullable<
    ConstructorParameters<typeof BrowserCollectionCoordinator>[0]['adapter']
  >;
  const adapters = new Map<string, CoordinatorAdapter>();
  function adapterFor(collectionId: string) {
    const adapter = adapters.get(collectionId);
    if (!adapter) throw new Error(`No persistence adapter for ${collectionId}`);
    return adapter;
  }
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
  // Every tab follows the server's rows by itself. Told what another tab saved, it would put
  // older rows over newer ones, and it could not tell which of its rows are newer than a change
  // it sent. A tab on an older build still tells, so what comes in is ignored too.
  coordinator.publish = () => {};
  const subscribe = coordinator.subscribe.bind(coordinator);
  coordinator.subscribe = (collectionId) => subscribe(collectionId, () => {});
  let letGo = () => {};
  const closed = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  /**
   * What closing the database cuts off never ends. It gives up its turn all the same, or a tab that is
   * stuck after that would keep the collection from the account's next session.
   */
  const inTurn: SaveQueue = (id, save) =>
    new Promise((resolve, reject) => {
      const work = () => {
        const saving = save();
        saving.then(resolve, reject);
        return Promise.race([saving, closed]);
      };
      navigator.locks.request(`${name}:${id}:save`, work).catch(reject);
    });
  const { resolve, rows } = orderedAdapters(persistence, inTurn, answers, onUnread);
  return {
    rows,
    persistence: {
      ...persistence,
      coordinator,
      resolvePersistenceForCollection: (options) => {
        const resolved = resolve(options);
        adapters.set(options.collectionId, resolved.adapter);
        return { ...resolved, coordinator };
      },
    },
    destroy: async (goesOn) => {
      coordinator.dispose();
      // One that does not answer would keep the account from ever leaving. Its files cannot be
      // deleted then, which a later page does (`finishSignOuts`).
      await Promise.race([
        // Only then can this page save nothing more, also if closing failed: its worker has ended.
        Promise.resolve(database.close?.()).finally(letGo),
        wait(CLOSE_MS),
      ]);
      if (await goesOn()) await removeBrowserDatabase(name);
    },
  };
}

let connections: Promise<SQLiteConnection> | null = null;

/**
 * The page's connections to the app's databases. One object for the whole page: a second knows
 * none of the first's connections, and its check would close them.
 */
function nativeConnections() {
  connections ??= (async () => {
    const { CapacitorSQLite, SQLiteConnection } = await import('@capacitor-community/sqlite');
    const sqlite = new SQLiteConnection(CapacitorSQLite);
    // Native connections outlive a page load, and so does a transaction that the earlier page left
    // half done. Closing its connection would keep that open, and the database locked until the
    // app's process ends. Rejects for a database without a connection, and where there is none.
    const { values = [] } = await CapacitorSQLite.getDatabaseList().catch(() => ({ values: [] }));
    await Promise.allSettled(
      values.map((file) =>
        CapacitorSQLite.rollbackTransaction({ database: String(file).replace(/SQLite\.db$/, '') }),
      ),
    );
    // Closes what the earlier page had open.
    await sqlite.checkConnectionsConsistency();
    return sqlite;
  })();
  // Rejects for whoever is waiting; the next one to ask tries again.
  connections.catch(() => {
    connections = null;
  });
  return connections;
}

async function openNativeConnection(name: string) {
  const sqlite = await nativeConnections();
  const connection = (await sqlite.isConnection(name, false)).result
    ? await sqlite.retrieveConnection(name, false)
    : await sqlite.createConnection(name, false, 'no-encryption', 1, false);
  if (!(await connection.isDBOpen()).result) await connection.open();
  return connection;
}

/** Deletes a database, open or not. */
async function removeNativeDatabase(name: string) {
  const sqlite = await nativeConnections();
  // Opening one that is gone would make it.
  const connected = (await sqlite.isConnection(name, false)).result;
  if (!connected && !(await sqlite.isDatabase(name)).result) return;
  const connection = await openNativeConnection(name);
  await connection.delete();
  await sqlite.closeConnection(name, false);
}

async function openNativeDatabase(
  name: string,
  onUnread: (collectionId: string) => void,
): Promise<LocalDatabase> {
  const { createCapacitorSQLitePersistence } = await import(
    '@tanstack/capacitor-db-sqlite-persistence'
  );
  const connection = await openNativeConnection(name);
  const answers: Answers = { count: 0 };
  const persistence = createCapacitorSQLitePersistence({
    database: Object.assign(Object.create(connection) as typeof connection, {
      execute: counted(answers, connection.execute.bind(connection)),
      query: counted(answers, connection.query.bind(connection)),
      run: counted(answers, connection.run.bind(connection)),
    }),
  });
  // The app is one page, so saves only wait for one another here. Live reload serves it from an
  // origin without Web Locks.
  const saving = new Map<string, Promise<void>>();
  const inTurn: SaveQueue = (id, save) => {
    const saved = (saving.get(id) ?? Promise.resolve()).then(save, save);
    saving.set(id, saved);
    return saved;
  };
  const { resolve, rows } = orderedAdapters(persistence, inTurn, answers, onUnread);
  return {
    persistence: { ...persistence, resolvePersistenceForCollection: resolve },
    rows,
    // As in the browser.
    destroy: () =>
      Promise.race([
        removeNativeDatabase(name),
        wait(CLOSE_MS).then(() => {
          throw new Error('The database does not close.');
        }),
      ]),
  };
}

/**
 * Whether the device has a network connection. The Android app asks the OS through the
 * Network plugin rather than trusting the WebView's `navigator.onLine`.
 */
export function createOnlineDetector(): OnlineDetector & {
  isConnected: () => boolean;
  /** As `subscribe`, but not when only the outbox is woken, as it is when the server is back. */
  onConnection: (listener: () => void) => () => void;
  /** Has the outbox send at once what waits for its next try, by then up to 78 seconds away. */
  wakeOutbox: () => void;
} {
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
  let onlyOutbox = false;
  const wakeOutbox = () => {
    onlyOutbox = true;
    network.notifyOnline();
    onlyOutbox = false;
  };
  const stopListening = onServerBack(wakeOutbox);
  return {
    isOnline: () => network.isOnline() && !blocked,
    isConnected: () => network.isOnline(),
    subscribe: (listener) => network.subscribe(listener),
    onConnection: (listener) =>
      network.subscribe(() => {
        if (!onlyOutbox) listener();
      }),
    wakeOutbox,
    notifyOnline: () => network.notifyOnline(),
    dispose: () => {
      unsubscribe();
      stopListening();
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
