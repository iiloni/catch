import {
  type CreateOfflineTransactionOptions,
  type LeaderElection,
  type OfflineConfig,
  type OfflineExecutor,
  type OfflineTransaction,
  OfflineTransactionAPI,
} from '@tanstack/offline-transactions';
import type { PendingMutation, Transaction } from '@tanstack/react-db';

/** How long a tab that kept the outbox has to come back to it, as it does after a reload. */
export const RELOAD_MS = 10_000;
/**
 * How often a tab looks in that time whether the other one is back. Browsers slow down the timers
 * of a hidden page from the fifth in a row.
 */
export const RELOAD_CHECKS = 4;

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
          .then((free) => free && this.claim())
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
 * The older writes also show under those this page made before it read them, which keep what the
 * older ones changed in the same rows.
 */
export function readOutboxFirst(executor: OfflineExecutor, open: () => Promise<void>) {
  const register = executor.registerRestorationTransaction.bind(executor);
  executor.registerRestorationTransaction = (id, restored) => {
    register(id, restored);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    keepUnderNewer(restored, executor['restorationTransactions']);
    showUnderNewer(restored);
  };
  const reject = executor.rejectTransaction.bind(executor);
  executor.rejectTransaction = (id, error) => {
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const refused = executor['restorationTransactions'].get(id);
    // Before the next write is sent, which happens as soon as this returns.
    if (refused) dropFromNewer(refused);
    reject(id, error);
  };
  let unread: Promise<void> | null = null;
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const load = executor['loadAndReplayTransactions'].bind(executor);
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const persist = executor['persistTransaction'].bind(executor);
  const read = () => {
    const reading = open().then(load);
    unread = reading;
    reading.then(
      () => {
        if (unread === reading) unread = null;
      },
      () => {},
    );
    return reading;
  };
  // biome-ignore lint/complexity/useLiteralKeys: private.
  executor['loadAndReplayTransactions'] = () =>
    // The app starts without the outbox, as it does without its database. Writes wait below.
    read().catch((error) => console.warn('The outbox could not be read.', error));
  // biome-ignore lint/complexity/useLiteralKeys: private.
  executor['persistTransaction'] = async (transaction: OfflineTransaction) => {
    // A read that failed is tried again. If that fails too the write is refused, and reported,
    // rather than sent ahead of those that could not be read.
    const reading = unread;
    // Of several writes that waited for the failed read, one reads again for them all.
    await reading?.catch(() => (unread === reading ? read() : unread));
    return persist(transaction);
  };
}

/**
 * The library restores a write as if it were made now, and the newest write to a row is the one
 * that shows. Restored in turn, they keep their order among themselves.
 */
function showUnderNewer(restored: Transaction) {
  const states = new Set<PendingMutation['collection']['_state']>(
    restored.mutations.map(({ collection }) => collection._state),
  );
  // Out and in again, since writes are sorted as they go in.
  for (const state of states) state.transactions.delete(restored.id);
  restored.createdAt = new Date(0);
  for (const state of states) {
    state.transactions.set(restored.id, restored);
    state.recomputeOptimisticState(true);
  }
}

/** The writes that show in the row `mutation` changed, in the order they were made. */
function* writesToRow({ collection, globalKey }: PendingMutation) {
  for (const transaction of collection._state.transactions.values()) {
    if (transaction.state !== 'pending' && transaction.state !== 'persisting') continue;
    for (const mutation of transaction.mutations)
      if (mutation.globalKey === globalKey) yield { transaction, mutation };
  }
}

/**
 * An update shows, and for some collections is sent, as the whole row its page had. This page made
 * its own before it saw the older one, so they get the fields that one changed, as if it had.
 * Otherwise a pin would hide the text left unsent by the other tab, and typing over the text
 * that shows instead would replace it.
 */
function keepUnderNewer(restored: Transaction, older: ReadonlyMap<string, Transaction>) {
  for (const update of restored.mutations) {
    if (update.type !== 'update') continue;
    const { changes } = update;
    const changedSince: Record<string, unknown> = {};
    for (const { transaction, mutation } of writesToRow(update)) {
      if (older.has(transaction.id)) continue;
      if (mutation.type !== 'update') break;
      mutation.original = { ...mutation.original, ...changes, ...changedSince };
      Object.assign(changedSince, mutation.changes);
      mutation.modified = { ...mutation.modified, ...changes, ...changedSince };
    }
  }
}

/**
 * Takes what a refused write changed back out of the later ones to the same row, also those an
 * earlier page queued. Sent whole, they would bring it back, or be refused for it in turn.
 */
function dropFromNewer(refused: Transaction) {
  for (const update of refused.mutations) {
    if (update.type !== 'update') continue;
    // What the server has, as far as this device knows.
    const row = { ...update.original, ...update.collection._state.syncedData.get(update.key) };
    const before: Record<string, unknown> = Object.fromEntries(
      Object.keys(update.changes).map((field) => [field, row[field]]),
    );
    let later = false;
    for (const { transaction, mutation } of writesToRow(update)) {
      if (transaction === refused) later = true;
      else if (later) {
        if (mutation.type !== 'update') break;
        mutation.original = { ...mutation.original, ...before };
        // From here on the row has their own value.
        for (const field of Object.keys(mutation.changes)) delete before[field];
        mutation.modified = { ...mutation.modified, ...before };
      }
    }
  }
}

type Push = OfflineConfig['mutationFns'][string];

/**
 * A write for the outbox in the tab that keeps it, or that can have it since no tab does now; one
 * sent straight away in the others. Sent straight away while the outbox is left to a tab that may
 * come back, it would be undone by the older writes in there, which are sent later.
 */
export function createWrite(
  executor: OfflineExecutor,
  leader: OutboxLeader | undefined,
  push: Push,
  options: CreateOfflineTransactionOptions,
) {
  if (executor.isOfflineEnabled || !leader?.isVacant())
    return executor.createOfflineTransaction(options);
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
      await push({
        transaction: queued as unknown as Parameters<Push>[0]['transaction'],
        idempotencyKey: queued.idempotencyKey,
      });
      executor.resolveTransaction(queued.id, undefined);
    },
    executor,
  );
}
