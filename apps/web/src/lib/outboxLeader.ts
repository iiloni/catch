import type {
  LeaderElection,
  OfflineExecutor,
  OfflineTransaction,
} from '@tanstack/offline-transactions';

/** How long a tab that kept the outbox has to come back to it, as it does after a reload. */
export const RELOAD_MS = 10_000;

/**
 * Lets one tab per user keep the outbox, by a Web Lock named after it. The library's own
 * election asks for the lock once, so when that tab closed, its queued writes waited until
 * some other tab loaded again. Here every other tab stays in line for the lock, and the next
 * one takes the outbox over and sends what is left. It gives a tab that only reloads the time
 * to take it back first: that tab's queued writes are on its screen, and offline a tab without
 * the outbox can neither show them nor save more.
 */
export class OutboxLeader implements LeaderElection {
  private leading = false;
  private readonly listeners = new Set<(isLeader: boolean) => void>();
  private readonly stop = new AbortController();
  private release: (() => void) | null = null;

  constructor(private readonly lockName: string) {}

  static isSupported() {
    return typeof navigator !== 'undefined' && 'locks' in navigator;
  }

  requestLeadership(): Promise<boolean> {
    return new Promise((resolve) => {
      navigator.locks
        .request(this.lockName, { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            this.waitInLine();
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
    navigator.locks
      // Its turn comes when the tab with the outbox closes or reloads. Holding the lock through
      // the wait would keep that tab from having it back.
      .request(this.lockName, { signal }, () => {})
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, RELOAD_MS)))
      .then(() =>
        navigator.locks.request(this.lockName, { ifAvailable: true }, (lock) => {
          if (signal.aborted) return;
          if (!lock) {
            this.waitInLine();
            return;
          }
          this.leading = true;
          this.notify();
          return this.hold();
        }),
      )
      // Released before its turn came.
      .catch(() => {});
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
 * `open` rejects when the outbox cannot be opened, which the library takes for an empty one.
 */
export function readOutboxFirst(executor: OfflineExecutor, open: () => Promise<void>) {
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
