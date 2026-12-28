import {
  type CreateOfflineTransactionOptions,
  type LeaderElection,
  type OfflineConfig,
  type OfflineExecutor,
  type OfflineTransaction,
  OfflineTransactionAPI,
} from '@tanstack/offline-transactions';
import type { PendingMutation, Transaction } from '@tanstack/react-db';
import type { FinishedWrites } from './finishedWrites';
import { overlayId } from './takenWrites';

/** How long a tab that kept the outbox has to come back to it, as it does after a reload. */
export const RELOAD_MS = 10_000;
/**
 * How often a tab looks in that time whether the other one is back. Browsers slow down the timers
 * of a hidden page from the fifth in a row.
 */
export const RELOAD_CHECKS = 4;
/** Tabs in line hold the lock for an instant each. One that has the outbox keeps it for longer. */
const CLAIMS = 3;
const CLAIM_PAUSE_MS = 50;

/**
 * Lets one tab per user keep the outbox, by a Web Lock named after it. The library's own
 * election asks for the lock once, so when that tab closed, its queued writes waited until
 * some other tab loaded again. Here every other tab stays in line for the lock, and the next
 * one takes the outbox over and sends what is left. It gives a tab that only reloads the time
 * to take it back first: that tab's queued writes are on its screen, and offline a tab without
 * the outbox can neither show them nor save more. A tab with something to write ends that time
 * (`takeOver`).
 */
export class OutboxLeader implements LeaderElection {
  private leading = false;
  private readonly listeners = new Set<(isLeader: boolean) => void>();
  private readonly stop = new AbortController();
  private release: (() => void) | null = null;
  /** The time left for a reload: how to end it, and when it is known which tab has the outbox. */
  private vacancy: { end: () => void; settled: Promise<void> } | null = null;

  constructor(private readonly lockName: string) {}

  static isSupported() {
    return typeof navigator !== 'undefined' && 'locks' in navigator;
  }

  async requestLeadership(): Promise<boolean> {
    const leads = await this.claim();
    if (!leads) this.waitInLine();
    return leads;
  }

  /** Whether the tab with the outbox has gone, and this one leaves it the time to come back. */
  isVacant() {
    return this.vacancy !== null;
  }

  /** Has the outbox now rather than after the wait, unless another tab has it already. */
  async takeOver() {
    this.vacancy?.end();
    await this.vacancy?.settled;
  }

  /** Takes the lock if no tab has it, and keeps it. */
  private claim(): Promise<boolean> {
    return new Promise((resolve) => {
      navigator.locks
        .request(this.lockName, { ifAvailable: true }, (lock) => {
          if (!lock || this.stop.signal.aborted) {
            resolve(false);
            return;
          }
          this.leading = true;
          resolve(true);
          return this.hold();
        })
        .catch(() => resolve(false));
    });
  }

  /** As `claim`, but not put off by another tab in line that has the lock just then. */
  private async claimFromLine() {
    for (let left = CLAIMS; left > 0; left--) {
      if (await this.claim()) return true;
      if (left > 1) await new Promise((resolve) => setTimeout(resolve, CLAIM_PAUSE_MS));
    }
    return false;
  }

  private waitInLine() {
    const { signal } = this.stop;
    if (signal.aborted) return;
    navigator.locks
      // Its turn comes when the tab with the outbox closes or reloads. Holding the lock through
      // the wait would keep that tab from having it back.
      .request(this.lockName, { signal }, () => {
        let end = () => {};
        const ended = new Promise<boolean>((resolve) => {
          end = () => resolve(true);
        });
        const settled = Promise.race([ended, this.staysFree()])
          .then((free) => free && this.claimFromLine())
          .then((leads) => {
            this.vacancy = null;
            if (leads) this.notify();
            else this.waitInLine();
          });
        this.vacancy = { end, settled };
      })
      // Released before its turn came.
      .catch(() => {});
  }

  /** Whether no tab came back for the outbox in the time a reload takes. */
  private async staysFree() {
    for (let check = 0; check < RELOAD_CHECKS; check++) {
      await new Promise((resolve) => setTimeout(resolve, RELOAD_MS / RELOAD_CHECKS));
      // Asking for the lock instead could keep the other tab from having it back.
      const { held = [] } = await navigator.locks.query().catch(() => ({ held: [] }));
      if (held.some(({ name }) => name === this.lockName)) return false;
    }
    return true;
  }

  private hold() {
    return new Promise<void>((resolve) => {
      this.release = resolve;
      if (this.stop.signal.aborted) resolve();
    });
  }

  private notify() {
    for (const listener of this.listeners) listener(this.leading);
  }

  releaseLeadership() {
    this.stop.abort();
    this.release?.();
    if (!this.leading) return;
    this.leading = false;
    this.notify();
  }

  isLeader() {
    return this.leading;
  }

  onLeadershipChange(listener: (isLeader: boolean) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Keeps new writes behind the ones a tab finds in the outbox when it takes it over. The
 * library lets them go while it still reads the older ones, and after it failed to, so an
 * edit could reach the server before the edit it replaces and lose to it. Call it as soon as
 * the executor is made: it wraps two private methods, the only place to learn of the read.
 * `open` rejects when the outbox cannot be opened.
 *
 * What it holds would wait there, unseen, for as long as it is not read. So a read that failed is
 * tried again when the connection returns, when the app comes back and for a new write.
 *
 * The older writes also show under those this page made since, which keep what the older ones
 * changed in the same rows. So do the writes the server has `taken`, under all of them: they are
 * read first, since the oldest of the others is sent as soon as it is read.
 */
export function readOutboxFirst(
  executor: OfflineExecutor,
  open: () => Promise<void>,
  taken: { restore: () => Promise<void>; shown: () => Transaction[] } = {
    restore: async () => {},
    shown: () => [],
  },
) {
  const register = executor.registerRestorationTransaction.bind(executor);
  executor.registerRestorationTransaction = (id, restored) => {
    register(id, restored);
    // A write that is refused rolls back all that are pending on its rows. This one is still queued.
    const rollback = restored.rollback.bind(restored);
    restored.rollback = (config) => (config?.isSecondaryRollback ? restored : rollback(config));
    const queued = queuedWrites(executor).find((transaction) => transaction.id === id);
    if (queued) showInOrder(restored, queued.createdAt);
    for (const transaction of taken.shown()) showUnderNewer(transaction);
  };
  let unread: Promise<void> | null = null;
  /** Whether the last read failed. */
  let failed = false;
  /** Whether the queue itself was read, also when what followed then failed. */
  let queueRead = false;
  /** The queued writes that others took the place of. */
  let replaced: string[] = [];
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const config: OfflineConfig = executor['config'];
  const { beforeRetry } = config;
  // The library calls it with what it read, and queues what it returns in the same task.
  config.beforeRetry = (queued) => {
    const kept = beforeRetry?.(queued) ?? queued;
    replaced = queued.filter((each) => !kept.some(({ id }) => id === each.id)).map(({ id }) => id);
    queueRead = true;
    return kept;
  };
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const loadQueued = executor['loadAndReplayTransactions'].bind(executor);
  const load = async () => {
    await taken.restore();
    // Not twice: it is being sent by then, and a write that leaves meanwhile would go again.
    if (!queueRead) await loadQueued();
    // The library could not remove them all. Left there, the next page would send them. With
    // `keepTrying` that does not fail, and `finished` has them.
    else await Promise.all(replaced.map((id) => executor.removeFromOutbox(id)));
    await keepTaken(executor, taken.shown());
  };
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const persist = executor['persistTransaction'].bind(executor);
  const read = () => {
    failed = false;
    const reading = open().then(load);
    unread = reading;
    reading.then(
      () => {
        if (unread === reading) unread = null;
      },
      () => {
        if (unread === reading) failed = true;
      },
    );
    return reading;
  };
  // The app starts without the outbox, as it does without its database. Writes wait below.
  const tryToRead = () =>
    read().catch((error) => console.warn('The outbox could not be read.', error));
  // biome-ignore lint/complexity/useLiteralKeys: private.
  executor['loadAndReplayTransactions'] = () => {
    queueRead = false;
    return tryToRead();
  };
  executor.getOnlineDetector().subscribe(() => {
    if (failed) void tryToRead();
  });
  // biome-ignore lint/complexity/useLiteralKeys: private.
  executor['persistTransaction'] = async (transaction: OfflineTransaction) => {
    const unqueued = unqueuedWrites(executor);
    unqueued.set(transaction, null);
    try {
      // A read that failed is tried again. If that fails too the write is refused, and reported,
      // rather than sent ahead of those that could not be read.
      const reading = unread;
      // Of several writes that waited for the failed read, one reads again for them all.
      await reading?.catch(() => (unread === reading ? read() : unread));
      const storing = persist(transaction);
      unqueued.set(transaction, storing);
      await storing;
    } finally {
      unqueued.delete(transaction);
    }
  };
}

/**
 * Has the outbox go on when the device cannot store how a try went, as when it is full. The library
 * would otherwise stop there and set no time for the next try, so that this write, or those behind it,
 * wait until something else has the outbox send. A page that opens then finds the write as it was stored
 * before, and sends that. Call it as soon as the executor is made: a write that an earlier page left is
 * sent while the app still starts.
 *
 * What is done but still stored is `finished`, which takes it out later, and before any newer write.
 */
export function keepTrying(
  executor: OfflineExecutor,
  finished: FinishedWrites,
  isSigningOut: () => boolean,
) {
  finishedOf.set(executor, finished);
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const load = executor['loadAndReplayTransactions'].bind(executor);
  let isWrapped = false;
  // Nothing is sent before this, and the library has made its store by then.
  // biome-ignore lint/complexity/useLiteralKeys: private.
  executor['loadAndReplayTransactions'] = () => {
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const outbox = executor['outbox'];
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const sender = executor['executor'];
    if (outbox && sender && !isWrapped) {
      isWrapped = true;
      // Only as the sender sees it: others that remove a write need to know if that failed.
      // biome-ignore lint/complexity/useLiteralKeys: private.
      sender['outbox'] = goingOn(outbox, finished, isSigningOut);
    }
    return load();
  };
}

type Outbox = NonNullable<OfflineExecutor['outbox']>;

/** The outbox's store for the part of the library that sends, which stops at any error of it. */
function goingOn(outbox: Outbox, finished: FinishedWrites, isSigningOut: () => boolean): Outbox {
  return Object.assign(Object.create(outbox), {
    /** Takes out those that a newer one replaces (`mergeQueuedWrites`). They are never sent. */
    removeMany: async (ids: string[]) =>
      void (await finished.finishTogether(ids, () => outbox.removeMany(ids))),
    /** Notes that a try failed. */
    update: async (id: string, changes: Partial<OfflineTransaction>) => {
      // Stored without what the server has of it, it would no longer undo an older one sent again.
      // While the account signs out the outbox leaves it as it is.
      if (isSigningOut() || ((await finished.clear()) && !finished.isOutdated(id))) {
        try {
          await outbox.update(id, changes);
          finished.noteStored(id);
          return;
        } catch (error) {
          // One that is gone was deleted by a sign-out, and is not sent on (`resumeOutbox`).
          const isGone = await outbox.get(id).then(
            (kept: OfflineTransaction | null) => !kept,
            () => false,
          );
          if (isGone || isSigningOut()) throw error;
          finished.noteTrouble('The device could not store that a change was not sent.', error);
        }
      }
      finished.storeLater(id);
    },
    /** Takes out a write that is done, also one that `pushWrites` has taken out already. */
    remove: async (id: string) => {
      const isOut = await finished.finish(id);
      // Nothing more is sent then (`resumeOutbox`).
      if (!isOut && isSigningOut()) throw new Error('This account is signing out.');
    },
  });
}

/** What takes the writes that are done out of an outbox, and stores others again in turn. */
const finishedOf = new WeakMap<OfflineExecutor, FinishedWrites>();

/**
 * The writes on their way to the outbox, which the library does not know as queued until they are
 * stored, by when that is. One that still waits for the outbox to be read has none.
 */
const unqueued = new WeakMap<OfflineExecutor, Map<OfflineTransaction, Promise<void> | null>>();

function unqueuedWrites(executor: OfflineExecutor) {
  const writes = unqueued.get(executor) ?? new Map<OfflineTransaction, Promise<void> | null>();
  unqueued.set(executor, writes);
  return writes;
}

/** The writes that this tab sends, in order, as they are in memory. */
export function queuedWrites(executor: OfflineExecutor): OfflineTransaction[] {
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to them.
  const queued: OfflineTransaction[] = executor['scheduler'].getAllPendingTransactions();
  return [...new Set([...queued, ...unqueuedWrites(executor).keys()])];
}

/**
 * The library restores a write as if it were made now, and the newest write to a row is the one
 * that shows. This puts it back where it was made, which is also the order they are sent in.
 */
function showInOrder(restored: Transaction, createdAt: Date) {
  const states = new Set<PendingMutation['collection']['_state']>(
    restored.mutations.map(({ collection }) => collection._state),
  );
  // Out and in again, since writes are sorted as they go in.
  for (const state of states) state.transactions.delete(restored.id);
  restored.createdAt = createdAt;
  for (const state of states) state.transactions.set(restored.id, restored);
  showUnderNewer(restored);
}

function showUnderNewer(older: Transaction) {
  for (const mutation of older.mutations) keepUnderNewer(older, mutation);
  for (const { collection } of older.mutations) collection._state.recomputeOptimisticState(true);
}

/**
 * Has the queued writes keep what the server has taken since, or before they were read, in the same
 * rows. They are stored so as well: the next page may find that change saved and only them left,
 * and would show the row as they had it.
 */
export async function keepTaken(executor: OfflineExecutor, taken: readonly Transaction[]) {
  const rows = new Set<string>();
  for (const transaction of taken) {
    showUnderNewer(transaction);
    for (const { globalKey } of transaction.mutations) rows.add(globalKey);
  }
  const corrected = queuedWrites(executor).filter(({ mutations }) =>
    mutations.some(({ type, globalKey }) => type === 'update' && rows.has(globalKey)),
  );
  try {
    await storeAgain(executor, corrected);
  } catch (error) {
    console.warn('What the server has could not be stored with the changes after it.', error);
  }
}

/**
 * Stores what this tab has queued once more, for when a sign-out that was cut short had deleted it,
 * or kept a correction from being stored.
 */
export const storeQueue = (executor: OfflineExecutor) =>
  storeAgain(executor, queuedWrites(executor));

/**
 * Stores writes as they are now, but not before the older ones that are done have left: one that the
 * server has a part of would no longer undo those if they were sent again. If the device cannot, it is
 * done later.
 */
async function storeAgain(executor: OfflineExecutor, queued: Iterable<OfflineTransaction>) {
  const finished = finishedOf.get(executor);
  if (finished) await finished.store([...queued].map(({ id }) => id));
  else await storeNow(executor, queued);
}

/** Stores those of these writes that are still queued. Rejects if the device cannot. */
export const storeQueued = (executor: OfflineExecutor, ids: ReadonlySet<string>) =>
  storeNow(
    executor,
    queuedWrites(executor).filter(({ id }) => ids.has(id)),
  );

const storeNow = (executor: OfflineExecutor, queued: Iterable<OfflineTransaction>) =>
  Promise.all(
    [...queued].map(async (transaction) => {
      const storing = unqueuedWrites(executor).get(transaction);
      // It is stored as it is by then.
      if (storing === null) return;
      const isStored = await storing?.then(
        () => true,
        () => false,
      );
      // biome-ignore lint/complexity/useLiteralKeys: private.
      if (isStored !== false) await executor['outbox']?.add(transaction);
    }),
  );

/**
 * An update shows, and for some collections is sent, as the whole row its page had. This page made
 * its own before it saw the older one, so they get the fields that one changed, as if it had.
 * Otherwise a pin would hide the text left unsent by the other tab, and typing over the text
 * that shows instead would replace it. A row the older ones deleted stays off the screen: an
 * update does not bring it back.
 */
function keepUnderNewer(restored: Transaction, older: PendingMutation) {
  const changedSince: Record<string, unknown> = {};
  let newer = false;
  let deleted = false;
  for (const transaction of older.collection._state.transactions.values()) {
    if (transaction.state !== 'pending' && transaction.state !== 'persisting') continue;
    for (const mutation of transaction.mutations) {
      if (mutation.globalKey !== older.globalKey) continue;
      if (mutation.type !== 'update') deleted = mutation.type === 'delete';
      else if (deleted) mutation.optimistic = false;
      if (!newer || older.type !== 'update') continue;
      if (mutation.type !== 'update') return;
      mutation.original = { ...mutation.original, ...older.changes, ...changedSince };
      Object.assign(changedSince, mutation.changes);
      mutation.modified = { ...mutation.modified, ...older.changes, ...changedSince };
    }
    if (transaction === restored) newer = true;
  }
}

/**
 * Takes what a refused write changed back out of the queued ones that follow it. Each holds the
 * whole row as it was when it was made, so it would show the refused values, and where rows are
 * sent whole, bring them back or be refused for them in turn. Call it before the refused write
 * leaves the outbox: none of the others is sent until then, and a page that closes in between
 * finds both. The server has the changes to the rows it `accepted`, so those stay.
 */
export async function dropRefused(
  executor: OfflineExecutor,
  id: string,
  accepted: ReadonlySet<string> = new Set(),
) {
  const queue = queuedWrites(executor);
  const place = queue.findIndex((transaction) => transaction.id === id);
  // One sent without the outbox.
  if (place < 0) return;
  const [refused, ...later] = queue.slice(place);
  const corrected = new Set<OfflineTransaction>();
  for (const update of refused?.mutations ?? []) {
    if (accepted.has(update.globalKey)) continue;
    if (update.type === 'insert') hideEdits(update, later);
    if (update.type !== 'update') continue;
    // What the server has, as far as this device knows: also what it took and has not streamed.
    const { syncedData, transactions } = update.collection._state;
    const taken = transactions.get(overlayId(update.globalKey))?.mutations[0];
    const row: Record<string, unknown> = {
      ...update.original,
      ...syncedData.get(update.key),
      ...taken?.modified,
    };
    for (const value of waitingRows(update)) Object.assign(row, value);
    // What is still shown as taken has not streamed, so it is newer than those.
    Object.assign(row, taken?.changes);
    const before = Object.fromEntries(
      Object.keys(update.changes).map((field) => [field, row[field]]),
    );
    for (const transaction of setBefore(update, before, later)) corrected.add(transaction);
  }
  await storeAgain(executor, corrected);
}

/**
 * Gives a row other values under the later changes to it, up to those that set their own. Returns
 * the writes that hold these changes.
 */
function setBefore(
  { globalKey }: PendingMutation,
  values: Record<string, unknown>,
  later: readonly OfflineTransaction[],
) {
  const before = { ...values };
  const corrected: OfflineTransaction[] = [];
  for (const transaction of later) {
    const mutation = transaction.mutations.find((each) => each.globalKey === globalKey);
    if (!mutation) continue;
    if (mutation.type !== 'update') break;
    mutation.original = { ...mutation.original, ...before };
    // From here on the row has their own value.
    for (const field of Object.keys(mutation.changes)) delete before[field];
    mutation.modified = { ...mutation.modified, ...before };
    corrected.push(transaction);
  }
  return corrected;
}

/**
 * Takes out of the queued writes after a discarded one what they built on the rows it would have
 * made (`creations`): the server would refuse all of it, change by change. `left` says what is left
 * of a change once some rows are gone, and `anew` what a change makes of a row that is gone where the
 * server takes that, which leaves the row in place with what was set since. Returns the changes that went, and the writes that have
 * nothing left in them. Call it after `dropRefused`, and before the discarded write leaves the
 * outbox.
 */
export async function dropDependants(
  executor: OfflineExecutor,
  id: string,
  creations: readonly PendingMutation[],
  left: (
    mutation: PendingMutation,
    isGone: (collectionId: string, key: unknown) => boolean,
    others: readonly PendingMutation[],
  ) => Record<string, unknown> | null,
  anew: (mutation: PendingMutation) => Record<string, unknown> | null = () => null,
) {
  const queue = queuedWrites(executor);
  const place = queue.findIndex((transaction) => transaction.id === id);
  const dropped: PendingMutation[] = [];
  const emptied: string[] = [];
  if (place < 0 || creations.length === 0) return { dropped, emptied };
  const later = queue.slice(place + 1);
  const nameOf = (collectionId: string, key: unknown) => JSON.stringify([collectionId, key]);
  const gone = new Set(creations.map(({ collection, key }) => nameOf(collection.id, key)));
  const isGone = (collectionId: string, key: unknown) => gone.has(nameOf(collectionId, key));
  const corrected = new Set<OfflineTransaction>();
  for (const [index, transaction] of later.entries()) {
    const after = later.slice(index + 1);
    const out = new Set<string>();
    // All of them first: what goes from one can depend on what another had.
    const rests = transaction.mutations.map((mutation) => {
      const name = nameOf(mutation.collection.id, mutation.key);
      const row = mutation.type === 'update' && gone.has(name) ? anew(mutation) : null;
      if (row) {
        makeInsert(mutation, row, after);
        corrected.add(transaction);
      }
      // One that makes the row anew.
      if (mutation.type === 'insert') gone.delete(name);
      const rest = left(mutation, isGone, transaction.mutations);
      if (mutation.type === 'insert' && rest === null) gone.add(name);
      return { mutation, rest };
    });
    for (const { mutation, rest } of rests) {
      const had = mutation.type === 'insert' ? mutation.modified : mutation.changes;
      if (rest === had) continue;
      corrected.add(transaction);
      const isOut = rest === null || (mutation.type === 'update' && isEmpty(rest));
      if (isOut) {
        out.add(mutation.globalKey);
        dropped.push(mutation);
      }
      if (mutation.type === 'insert') {
        if (rest === null) {
          hideEdits(mutation, after);
          continue;
        }
        mutation.modified = { ...mutation.modified, ...rest };
        mutation.changes = { ...mutation.changes, ...rest };
        for (const each of setBefore(mutation, rest, after)) corrected.add(each);
      } else if (mutation.type === 'update' && rest !== null) {
        const original: Record<string, unknown> = mutation.original;
        const values = Object.fromEntries(
          Object.keys(had).map((field) => [field, field in rest ? rest[field] : original[field]]),
        );
        mutation.modified = { ...mutation.modified, ...values };
        mutation.changes = rest;
        for (const each of setBefore(mutation, values, after)) corrected.add(each);
      }
    }
    if (!corrected.has(transaction)) continue;
    if (out.size > 0) takeOut(executor, transaction, out);
    if (transaction.mutations.length === 0) emptied.push(transaction.id);
    for (const { collection } of transaction.mutations)
      collection._state.recomputeOptimisticState(true);
  }
  await storeAgain(executor, corrected);
  return { dropped, emptied };
}

/** Has an update make its row, which shows again, as do the updates after it. */
function makeInsert(
  mutation: PendingMutation,
  row: Record<string, unknown>,
  later: readonly OfflineTransaction[],
) {
  mutation.type = 'insert';
  mutation.original = {};
  mutation.modified = row;
  mutation.changes = row;
  mutation.optimistic = true;
  setBefore(mutation, row, later);
  for (const { mutations } of later) {
    const edit = mutations.find(({ globalKey }) => globalKey === mutation.globalKey);
    if (edit && edit.type !== 'update') return;
    if (edit) edit.optimistic = true;
  }
}

const isEmpty = (fields: object) => Object.keys(fields).length === 0;

/** Whether the server has a row whose creation did not get through, as far as this device knows. */
export function serverHas(creation: PendingMutation) {
  const { syncedData, transactions } = creation.collection._state;
  return (
    syncedData.has(creation.key) ||
    waitingRows(creation).length > 0 ||
    transactions.has(overlayId(creation.globalKey))
  );
}

/** What has streamed of a row, which waits for as long as any write to its collection is queued. */
function waitingRows({ collection, key }: PendingMutation): object[] {
  return collection._state.pendingSyncedTransactions.flatMap(({ operations }) =>
    operations.flatMap((operation) =>
      'value' in operation && operation.type !== 'delete' && operation.key === key
        ? [operation.value]
        : [],
    ),
  );
}

/** Has later edits not show a row whose creation was refused, unless the server has it anyway. */
function hideEdits(creation: PendingMutation, later: readonly OfflineTransaction[]) {
  if (serverHas(creation)) return;
  for (const { mutations } of later) {
    const edit = mutations.find(({ globalKey }) => globalKey === creation.globalKey);
    if (!edit) continue;
    // One that makes the row anew.
    if (edit.type === 'insert') return;
    edit.optimistic = false;
  }
}

/**
 * Takes the changes to these rows out of a write that failed after the server had taken them. A
 * retry would send them once more, over anything newer, and a refusal of the rest undo them here.
 * The outbox stores the write as it is after this.
 */
export function takeOut(
  executor: OfflineExecutor,
  { id, mutations }: { id: string; mutations: PendingMutation[] },
  rows: ReadonlySet<string>,
) {
  const states = new Set(mutations.map(({ collection }) => collection._state));
  // The page that made the write shows this same list. One that found it in the outbox shows its own.
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to it.
  const restored = executor['restorationTransactions'].get(id);
  const lists: PendingMutation[][] = [mutations, restored?.mutations ?? mutations];
  for (const list of new Set(lists))
    list.splice(0, Infinity, ...list.filter(({ globalKey }) => !rows.has(globalKey)));
  const left = new Set(mutations.map(({ collection }) => collection._state));
  for (const state of states) {
    // Nothing would tell a collection that the write has none of its rows left in that it is done,
    // and the rows that stream would wait for it.
    if (!left.has(state)) state.transactions.delete(id);
    state.recomputeOptimisticState(true);
    if (state.pendingSyncedTransactions.length > 0) state.commitPendingTransactions();
  }
}

type Push = OfflineConfig['mutationFns'][string];

/**
 * A write for the outbox in the tab that keeps it, or that can have it since no tab does now; one
 * sent straight away in the others. Sent straight away while the outbox is left to a tab that may
 * come back, it would be undone by the older writes in there, which are sent later.
 * `onSentDirectly` is called for one that goes without the outbox, as it is sent.
 */
export function createWrite(
  executor: OfflineExecutor,
  leader: OutboxLeader | undefined,
  push: Push,
  options: CreateOfflineTransactionOptions,
  onSentDirectly: () => void = () => {},
) {
  if (executor.isOfflineEnabled || !leader?.isVacant()) {
    if (!executor.isOfflineEnabled) onSentDirectly();
    return executor.createOfflineTransaction(options);
  }
  return new OfflineTransactionAPI(
    options,
    push,
    async (queued) => {
      if (!executor.isOfflineEnabled) await leader.takeOver();
      if (executor.isOfflineEnabled) {
        // biome-ignore lint/complexity/useLiteralKeys: private.
        await executor['persistTransaction'](queued);
        return;
      }
      // Another tab had the outbox first.
      onSentDirectly();
      await push({
        transaction: queued as unknown as Parameters<Push>[0]['transaction'],
        idempotencyKey: queued.idempotencyKey,
      });
      executor.resolveTransaction(queued.id, undefined);
    },
    executor,
  );
}
