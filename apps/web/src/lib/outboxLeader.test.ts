import {
  NonRetriableError,
  type OfflineConfig,
  type StorageAdapter,
  startOfflineExecutor,
} from '@tanstack/offline-transactions';
import { createCollection, createTransaction, type Transaction } from '@tanstack/react-db';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOutboxStorage } from './localStore';
import {
  createWrite,
  dropRefused,
  OutboxLeader,
  RELOAD_CHECKS,
  RELOAD_MS,
  readOutboxFirst,
  takeOut,
} from './outboxLeader';
import { overlayId } from './takenWrites';

type Request = { signal?: AbortSignal; grant: () => void };

/** Web Locks as browsers grant them: one holder per name, the rest in line. */
function fakeLocks() {
  let held = false;
  const line: Request[] = [];
  const release = () => {
    held = false;
    line.shift()?.grant();
  };
  return {
    request(
      _name: string,
      options: { ifAvailable?: boolean; signal?: AbortSignal },
      callback: (lock: object | null) => Promise<void> | undefined,
    ) {
      return new Promise<void>((resolve, reject) => {
        const grant = () => {
          held = true;
          void Promise.resolve(callback({})).then(() => {
            resolve();
            release();
          });
        };
        if (!held) grant();
        else if (options.ifAvailable) void Promise.resolve(callback(null)).then(() => resolve());
        else {
          const request = { signal: options.signal, grant };
          line.push(request);
          options.signal?.addEventListener('abort', () => {
            if (line.includes(request)) line.splice(line.indexOf(request), 1);
            reject(options.signal?.reason);
          });
        }
      });
    },
    query: async () => ({ held: held ? [{ name: 'outbox' }] : [] }),
  };
}

/** How long a tab waits between two looks for one that reloads. */
let checkMs: number;

beforeEach(() => {
  checkMs = 10;
  // Only the wait for a tab that reloads is faked; it is far longer than a test's own waits.
  const { setTimeout: wait } = globalThis;
  vi.stubGlobal('setTimeout', ((run: () => void, ms?: number) =>
    wait(run, ms === RELOAD_MS / RELOAD_CHECKS ? checkMs : ms)) as typeof setTimeout);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks() });
});

afterEach(() => vi.unstubAllGlobals());

describe('the tab that keeps the outbox', () => {
  it('has it back after it reloads, though others are in line', async () => {
    const [before, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
    if (!before || !second || !third) throw new Error('Missing leaders');
    await before.requestLeadership();
    await second.requestLeadership();
    await third.requestLeadership();
    before.releaseLeadership();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reloaded = new OutboxLeader('outbox');
    expect(await reloaded.requestLeadership()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([second, third].map((tab) => tab.isLeader())).toEqual([false, false]);
    // They are still in line for when it closes.
    reloaded.releaseLeadership();
    await vi.waitFor(() => expect([second, third].some((tab) => tab.isLeader())).toBe(true));
  });

  it('has it back after it reloads twice in a row', async () => {
    checkMs = 50;
    const [before, second] = [1, 2].map(() => new OutboxLeader('outbox'));
    if (!before || !second) throw new Error('Missing leaders');
    await before.requestLeadership();
    await second.requestLeadership();
    before.releaseLeadership();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const once = new OutboxLeader('outbox');
    expect(await once.requestLeadership()).toBe(true);
    // Late in the time the first reload had. The second has as long.
    await new Promise((resolve) => setTimeout(resolve, 170));
    once.releaseLeadership();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(second.isLeader()).toBe(false);
    expect(await new OutboxLeader('outbox').requestLeadership()).toBe(true);
    // Or it would still be in line in the next test.
    second.releaseLeadership();
  });

  it('is never one that gave up while it left time for a reload', async () => {
    const [first, second] = [1, 2].map(() => new OutboxLeader('outbox'));
    if (!first || !second) throw new Error('Missing leaders');
    await first.requestLeadership();
    await second.requestLeadership();
    first.releaseLeadership();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(second.isVacant()).toBe(true);
    second.releaseLeadership();
    await second.takeOver();
    expect(second.isLeader()).toBe(false);
    expect(await new OutboxLeader('outbox').requestLeadership()).toBe(true);
  });

  it('is the next in line when the one before it closes', async () => {
    const [first, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
    if (!first || !second || !third) throw new Error('Missing leaders');
    const changed = vi.fn();
    second.onLeadershipChange(changed);

    expect(await first.requestLeadership()).toBe(true);
    expect(await second.requestLeadership()).toBe(false);
    expect(await third.requestLeadership()).toBe(false);
    expect([first, second, third].map((tab) => tab.isLeader())).toEqual([true, false, false]);

    first.releaseLeadership();
    await vi.waitFor(() => expect(second.isLeader()).toBe(true));
    expect(changed).toHaveBeenCalledExactlyOnceWith(true);
    expect([first, third].map((tab) => tab.isLeader())).toEqual([false, false]);

    second.releaseLeadership();
    await vi.waitFor(() => expect(third.isLeader()).toBe(true));
  });

  it('is one with something to write, though another in line has the lock for a moment', async () => {
    checkMs = 60_000;
    const [first, second] = [1, 2].map(() => new OutboxLeader('outbox'));
    if (!first || !second) throw new Error('Missing leaders');
    await first.requestLeadership();
    await second.requestLeadership();
    first.releaseLeadership();
    await vi.waitFor(() => expect(second.isVacant()).toBe(true));
    void navigator.locks.request(
      'outbox',
      {},
      () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
    );
    await second.takeOver();
    expect(second.isLeader()).toBe(true);
    second.releaseLeadership();
  });

  it('is never one that gave up while in line', async () => {
    const [first, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
    if (!first || !second || !third) throw new Error('Missing leaders');
    await first.requestLeadership();
    await second.requestLeadership();
    await third.requestLeadership();
    second.releaseLeadership();
    first.releaseLeadership();
    await vi.waitFor(() => expect(third.isLeader()).toBe(true));
    expect(second.isLeader()).toBe(false);
  });
});

describe('taking the outbox over', () => {
  type Row = { id: string; text?: string; color?: string; size?: string };
  /** What the server has taken of the synced row, for the tabs that open from here on. */
  let taken: Partial<Row> | null = null;
  beforeEach(() => {
    taken = null;
  });

  /** A tab with the library's real executor, on the device's one outbox. */
  function openTab(
    stored: Map<string, string>,
    online: boolean,
    prepare: (tab: { setReachable: (value: boolean) => void }) => void = () => {},
    beforeRetry?: OfflineConfig['beforeRetry'],
  ) {
    const storage: StorageAdapter = {
      get: async (key) => stored.get(key) ?? null,
      set: async (key, value) => void stored.set(key, value),
      delete: async (key) => void stored.delete(key),
      keys: async () => [...stored.keys()],
      clear: async () => stored.clear(),
    };
    let stream = (_: Row) => {};
    const rows = createCollection<Row, string>({
      id: 'rows',
      getKey: (row) => row.id,
      startSync: true,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          begin();
          write({ type: 'insert', value: { id: 'synced', text: 'old', color: 'none' } });
          commit();
          markReady();
          stream = (value) => {
            begin();
            write({ type: 'update', value });
            commit();
          };
        },
      },
    });
    let streamOther = (_: Row) => {};
    const others = createCollection<Row, string>({
      id: 'others',
      getKey: (row) => row.id,
      startSync: true,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          begin();
          write({ type: 'insert', value: { id: 'other', text: 'old' } });
          commit();
          markReady();
          streamOther = (value) => {
            begin();
            write({ type: 'update', value });
            commit();
          };
        },
      },
    });
    const overlays: Transaction[] = [];
    /** Shows a change to the row that the server has taken, as `TakenWrites` does. */
    const showTaken = (collection: typeof rows) => {
      if (!taken) return;
      const row = collection.get('synced');
      const globalKey = 'KEY::rows/synced';
      const overlay = createTransaction({
        id: overlayId(globalKey),
        autoCommit: false,
        mutationFn: async () => {},
      });
      overlay.isPersisted.promise.catch(() => {});
      overlay.rollback = () => overlay;
      overlay.createdAt = new Date(-1);
      overlay.applyMutations([
        {
          type: 'update',
          key: 'synced',
          globalKey,
          original: row,
          modified: { ...row, ...taken },
          changes: taken,
          collection,
          optimistic: true,
        } as never,
      ]);
      collection._state.transactions.set(overlay.id, overlay);
      collection._state.recomputeOptimisticState(true);
      overlays.push(overlay);
    };
    const sent: string[] = [];
    /** The rows as they were sent, for collections whose rows are sent whole. */
    const whole: Partial<Row>[] = [];
    let reachable = true;
    let refused: string[] = [];
    let accepted: ReadonlySet<string> | undefined;
    let dropsAfter = Infinity;
    const onReturn = new Set<() => void>();
    let answered = Promise.resolve();
    /** Answers nothing until the returned function is called. */
    const hold = () => {
      let answer = () => {};
      answered = new Promise((resolve) => {
        answer = resolve;
      });
      return () => answer();
    };
    const setReachable = (value: boolean) => {
      reachable = value;
    };
    prepare({ setReachable });
    const push: OfflineConfig['mutationFns'][string] = async ({ transaction }) => {
      await answered;
      if (!reachable) throw new Error('Server unreachable');
      const took = new Set<string>();
      for (const { key, globalKey, modified } of transaction.mutations) {
        if (took.size === dropsAfter) {
          dropsAfter = Infinity;
          takeOut(executor, transaction, took);
          throw new Error('The connection dropped');
        }
        took.add(globalKey);
        sent.push(String(key));
        const { text, color, size } = modified as Row;
        whole.push({ text, color, ...(size && { size }) });
        if ([text, color].some((value) => value && refused.includes(value))) {
          await dropRefused(executor, transaction.id, accepted);
          throw new NonRetriableError('Refused');
        }
      }
    };
    const leader = new OutboxLeader('outbox');
    const executor = startOfflineExecutor({
      collections: { rows, others },
      mutationFns: { push },
      storage,
      leaderElection: leader,
      beforeRetry,
      onlineDetector: {
        isOnline: () => online,
        subscribe: (listener) => {
          onReturn.add(listener);
          return () => onReturn.delete(listener);
        },
        notifyOnline: () => {},
        dispose: () => {},
      },
    });
    let readable = true;
    readOutboxFirst(
      executor,
      async () => {
        if (!readable) throw new Error('Unopened');
      },
      { restore: async () => showTaken(rows), shown: () => overlays },
    );
    const setReadable = (value: boolean) => {
      readable = value;
    };
    const refuse = (...values: string[]) => {
      refused = values;
    };
    /** The server has these rows of the write it refuses. */
    const accept = (...globalKeys: string[]) => {
      accepted = new Set(globalKeys);
    };
    /** The next write gets this many of its changes to the server, and no answer for the rest. */
    const dropAfter = (changes: number) => {
      dropsAfter = changes;
    };
    const change = (mutate: () => void) => {
      const transaction = createWrite(executor, leader, push, {
        mutationFnName: 'push',
        autoCommit: false,
      });
      transaction.mutate(mutate);
      return transaction.commit();
    };
    const remove = (id: string) => change(() => void rows.delete(id));
    const write = (id: string) => change(() => void rows.insert({ id }));
    const update = (id: string, changes: Partial<Row>) =>
      change(() => void rows.update(id, (draft) => void Object.assign(draft, changes)));
    return {
      accept,
      change,
      dropAfter,
      executor,
      /** The connection returns, or the app comes back. */
      goOnline: () => {
        for (const listener of onReturn) listener();
      },
      hold,
      leader,
      others,
      refuse,
      remove,
      rows,
      sent,
      setReachable,
      setReadable,
      storage,
      stream: (row: Row) => stream(row),
      streamOther: (row: Row) => streamOther(row),
      update,
      whole,
      write,
    };
  }

  async function twoTabs(
    leave = (tab: ReturnType<typeof openTab>) => tab.write('older'),
    writes = 1,
  ) {
    const stored = new Map<string, string>();
    const closing = openTab(stored, false);
    await closing.executor.waitForInit();
    void leave(closing).catch(() => {});
    await vi.waitFor(() => expect(stored.size).toBe(writes));
    const next = openTab(stored, true);
    await next.executor.waitForInit();
    expect(next.leader.isLeader()).toBe(false);
    return { stored, closing, next };
  }

  /** The tab closes. One that only reloads would still have time to come back. */
  async function close({ closing, next }: Awaited<ReturnType<typeof twoTabs>>) {
    checkMs = 60_000;
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.leader.isVacant()).toBe(true));
    expect(next.leader.isLeader()).toBe(false);
  }

  it('sends and shows what the closed tab left', async () => {
    const { stored, closing, next } = await twoTabs();
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.sent).toEqual(['older']));
    await vi.waitFor(() => expect(stored.size).toBe(0));
  });

  it('does so at once for new writes, which go after what that tab left', async () => {
    const tabs = await twoTabs();
    const { stored, next } = tabs;
    await close(tabs);
    await Promise.all([next.write('newer'), next.write('newest')]);
    expect(next.sent).toEqual(['older', 'newer', 'newest']);
    expect(next.leader.isLeader()).toBe(true);
    expect(stored.size).toBe(0);
  });

  it('keeps a new write that cannot be sent yet', async () => {
    const tabs = await twoTabs();
    const { stored, next } = tabs;
    next.setReachable(false);
    await close(tabs);
    void next.write('newer').catch(() => {});
    await vi.waitFor(() => expect(stored.size).toBe(2));
    expect([...next.rows.keys()].sort()).toEqual(['newer', 'older', 'synced']);
  });

  it('sends a new write straight away when that tab was back first', async () => {
    const tabs = await twoTabs();
    const { stored, next } = tabs;
    await close(tabs);
    const reloaded = openTab(stored, false);
    await reloaded.executor.waitForInit();
    expect(reloaded.leader.isLeader()).toBe(true);
    await next.write('newer');
    expect(next.sent).toEqual(['newer']);
    expect(next.leader.isLeader()).toBe(false);
    expect(stored.size).toBe(1);
    expect(next.leader.isVacant()).toBe(false);
  });

  it('undoes a new write it cannot send when that tab was back first', async () => {
    const tabs = await twoTabs();
    const { stored, next } = tabs;
    await close(tabs);
    await openTab(stored, false).executor.waitForInit();
    next.setReachable(false);
    await expect(next.write('newer')).rejects.toThrow('Server unreachable');
    expect(next.rows.has('newer')).toBe(false);
    expect(stored.size).toBe(1);
  });

  it('shows a new write over an older one of the same row', async () => {
    const tabs = await twoTabs((tab) => tab.update('synced', { text: 'older' }));
    const { stored, next } = tabs;
    next.setReachable(false);
    await close(tabs);
    const texts: (string | undefined)[] = [];
    void next.update('synced', { text: 'newer' }).catch(() => {});
    next.rows.subscribeChanges(
      () => void Promise.resolve().then(() => texts.push(next.rows.get('synced')?.text)),
    );
    await vi.waitFor(() => expect(stored.size).toBe(2));
    expect(next.rows.get('synced')?.text).toBe('newer');
    // Nor does the older one show in between, long enough to be drawn.
    expect(texts).not.toContain('older');
  });

  describe('from a tab that changed the same row', () => {
    /** Leaves both changes in the outbox: the closed tab's text, then this tab's own. */
    async function leaveBoth(changes: Partial<Row>) {
      const tabs = await twoTabs((tab) => tab.update('synced', { text: 'older' }));
      const { stored, next } = tabs;
      next.setReachable(false);
      await close(tabs);
      void next.update('synced', changes).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(2));
      return tabs;
    }
    /** Closes the tab and opens one that finds the outbox as it was left. */
    async function reload({ stored, next }: Awaited<ReturnType<typeof twoTabs>>) {
      next.executor.dispose();
      const reloaded = openTab(stored, true, (tab) => tab.setReachable(false));
      await reloaded.executor.waitForInit();
      expect(reloaded.leader.isLeader()).toBe(true);
      return reloaded;
    }
    const reconnect = (tab: ReturnType<typeof openTab>) => {
      tab.whole.length = 0;
      tab.setReachable(true);
      tab.goOnline();
    };

    it('shows both changes, also after a reload', async () => {
      const tabs = await leaveBoth({ color: 'blue' });
      const both = { text: 'older', color: 'blue' };
      expect(tabs.next.rows.get('synced')).toMatchObject(both);
      expect((await reload(tabs)).rows.get('synced')).toMatchObject(both);
    });

    it('keeps its own value of a field both changed, also after a reload', async () => {
      const tabs = await leaveBoth({ text: 'newer', color: 'blue' });
      const own = { text: 'newer', color: 'blue' };
      expect(tabs.next.rows.get('synced')).toMatchObject(own);
      expect((await reload(tabs)).rows.get('synced')).toMatchObject(own);
    });

    it('keeps the older change in a row that is sent whole', async () => {
      const { next, stored } = await leaveBoth({ color: 'blue' });
      reconnect(next);
      await vi.waitFor(() => expect(stored.size).toBe(0));
      expect(next.whole).toEqual([
        { text: 'older', color: 'none' },
        { text: 'older', color: 'blue' },
      ]);
    });

    it.each([false, true])('drops a refused change (after a reload: %s)', async (reloads) => {
      const tabs = await leaveBoth({ color: 'blue' });
      const tab = reloads ? await reload(tabs) : tabs.next;
      tab.refuse('older');
      reconnect(tab);
      await vi.waitFor(() => expect(tabs.stored.size).toBe(0));
      expect(tab.whole).toEqual([
        { text: 'older', color: 'none' },
        { text: 'old', color: 'blue' },
      ]);
    });

    describe('and whose text the server has taken', () => {
      /** This tab's change, queued before it knew of the closed tab's text. */
      async function takenUnder(changes: Partial<Row>) {
        const stored = new Map<string, string>();
        const first = openTab(stored, true, (tab) => tab.setReachable(false));
        await first.executor.waitForInit();
        void first.update('synced', changes).catch(() => {});
        await vi.waitFor(() => expect(stored.size).toBe(1));
        first.executor.dispose();
        taken = { text: 'taken' };
        const next = openTab(stored, true, (tab) => tab.setReachable(false));
        await next.executor.waitForInit();
        return { stored, next };
      }

      it('keeps that text, also once only this change is left', async () => {
        const { stored, next } = await takenUnder({ color: 'blue' });
        const both = { text: 'taken', color: 'blue' };
        expect(next.rows.get('synced')).toMatchObject(both);
        // Its row was saved, and it is forgotten.
        taken = null;
        expect((await reload({ stored, next } as never)).rows.get('synced')).toMatchObject(both);
      });

      it('sends it as part of a row that is sent whole', async () => {
        const { stored, next } = await takenUnder({ color: 'blue' });
        reconnect(next);
        await vi.waitFor(() => expect(stored.size).toBe(0));
        expect(next.whole).toEqual([{ text: 'taken', color: 'blue' }]);
      });

      it('goes back to it from a change that is refused', async () => {
        const { stored, next } = await takenUnder({ text: 'refused' });
        void next.update('synced', { color: 'blue' }).catch(() => {});
        await vi.waitFor(() => expect(stored.size).toBe(2));
        next.refuse('refused');
        reconnect(next);
        await vi.waitFor(() => expect(stored.size).toBe(0));
        expect(next.whole.at(-1)).toEqual({ text: 'taken', color: 'blue' });
      });
    });

    it('drops two refused changes', async () => {
      const tabs = await twoTabs((tab) => {
        void tab.update('synced', { text: 'older' }).catch(() => {});
        return tab.write('other');
      }, 2);
      const { closing, next, stored } = tabs;
      void closing.update('synced', { color: 'red' }).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(3));
      next.setReachable(false);
      await close(tabs);
      void next.update('synced', { size: 'big' }).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(4));
      next.refuse('older', 'red');
      reconnect(next);
      await vi.waitFor(() => expect(stored.size).toBe(0));
      expect(next.whole.at(-1)).toEqual({ text: 'old', color: 'none', size: 'big' });
    });

    it('drops a refused change for good when the page closes right after', async () => {
      const tabs = await leaveBoth({ color: 'blue' });
      const { next, stored } = tabs;
      next.refuse('older');
      const remove = next.storage.delete;
      next.storage.delete = async (key) => {
        await remove(key);
        // The page is gone before the next write is sent.
        next.setReachable(false);
      };
      reconnect(next);
      await vi.waitFor(() => expect(stored.size).toBe(1));
      const [queued] = [...stored.values()].map((value) => JSON.parse(value));
      expect(queued.mutations[0].modified).toMatchObject({ text: 'old', color: 'blue' });
    });

    it('drops a refused change of its own', async () => {
      const tab = openTab(new Map(), true, ({ setReachable }) => setReachable(false));
      await tab.executor.waitForInit();
      void tab.update('synced', { text: 'refused' }).catch(() => {});
      void tab.update('synced', { color: 'blue' }).catch(() => {});
      tab.refuse('refused');
      await vi.waitFor(() => expect(tab.executor.getPendingCount()).toBe(2));
      reconnect(tab);
      await vi.waitFor(() => expect(tab.executor.getPendingCount()).toBe(0));
      expect(tab.whole.at(-1)).toEqual({ text: 'old', color: 'blue' });
    });

    /** The server cannot be reached once a write has left the outbox. */
    function disconnectAfterNext(tab: ReturnType<typeof openTab>) {
      const remove = tab.storage.delete;
      tab.storage.delete = async (key) => {
        tab.setReachable(false);
        await remove(key);
      };
    }

    it('still shows what is queued once an older change is refused after a reload', async () => {
      const tabs = await leaveBoth({ color: 'blue' });
      const tab = await reload(tabs);
      tab.refuse('older');
      disconnectAfterNext(tab);
      reconnect(tab);
      await vi.waitFor(() => expect(tabs.stored.size).toBe(1));
      await vi.waitFor(() =>
        expect(tab.rows.get('synced')).toMatchObject({ text: 'old', color: 'blue' }),
      );
    });

    it('drops a refused change from one that is still being stored', async () => {
      const stored = new Map<string, string>();
      const tab = openTab(stored, true, ({ setReachable }) => setReachable(false));
      await tab.executor.waitForInit();
      void tab.update('synced', { text: 'refused' }).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(1));
      let store = () => {};
      const storing = new Promise<void>((resolve) => {
        store = resolve;
      });
      const set = tab.storage.set;
      tab.storage.set = async (key, value) => {
        await storing;
        await set(key, value);
      };
      void tab.update('synced', { color: 'blue' }).catch(() => {});
      tab.refuse('refused');
      disconnectAfterNext(tab);
      reconnect(tab);
      await vi.waitFor(() => expect(tab.whole).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      store();
      const both = { text: 'old', color: 'blue' };
      await vi.waitFor(() => {
        const queued = [...stored.values()].map((value) => JSON.parse(value).mutations[0].modified);
        expect(queued).toEqual([expect.objectContaining(both)]);
      });
      expect(tab.rows.get('synced')).toMatchObject(both);
    });

    it.each([false, true])(
      'hides a row whose creation was refused, though it was changed since (after a reload: %s)',
      async (reloads) => {
        const stored = new Map<string, string>();
        const first = openTab(stored, true, ({ setReachable }) => setReachable(false));
        await first.executor.waitForInit();
        void first
          .change(() => void first.rows.insert({ id: 'made', text: 'refused' }))
          .catch(() => {});
        void first.update('made', { color: 'blue' }).catch(() => {});
        await vi.waitFor(() => expect(stored.size).toBe(2));
        const tab = reloads ? await reload({ stored, next: first } as never) : first;
        expect(tab.rows.has('made')).toBe(true);
        tab.refuse('refused');
        disconnectAfterNext(tab);
        reconnect(tab);
        await vi.waitFor(() => expect(stored.size).toBe(1));
        await vi.waitFor(() => expect(tab.rows.has('made')).toBe(false));
      },
    );

    it('goes back from a refused change to a row that streamed while it was queued', async () => {
      const tab = openTab(new Map(), true, ({ setReachable }) => setReachable(false));
      await tab.executor.waitForInit();
      void tab.update('synced', { text: 'refused' }).catch(() => {});
      void tab.update('synced', { color: 'blue' }).catch(() => {});
      await vi.waitFor(() => expect(tab.executor.getPendingCount()).toBe(2));
      tab.stream({ id: 'synced', text: 'streamed' });
      expect(tab.rows._state.syncedData.get('synced')?.text).toBe('old');
      tab.refuse('refused');
      reconnect(tab);
      await vi.waitFor(() => expect(tab.executor.getPendingCount()).toBe(0));
      expect(tab.whole.at(-1)).toEqual({ text: 'streamed', color: 'blue' });
    });

    it('keeps what the server accepted of a write it refused', async () => {
      const tab = openTab(new Map(), true, ({ setReachable }) => setReachable(false));
      await tab.executor.waitForInit();
      void tab
        .change(() => {
          tab.rows.update('synced', (draft) => void Object.assign(draft, { text: 'accepted' }));
          tab.rows.insert({ id: 'other', text: 'refused' });
        })
        .catch(() => {});
      void tab.update('synced', { color: 'blue' }).catch(() => {});
      await vi.waitFor(() => expect(tab.executor.getPendingCount()).toBe(2));
      const { globalKey } = [...tab.rows._state.transactions.values()][0]?.mutations[0] ?? {};
      tab.accept(String(globalKey));
      tab.refuse('refused');
      reconnect(tab);
      await vi.waitFor(() => expect(tab.executor.getPendingCount()).toBe(0));
      expect(tab.whole.at(-1)).toEqual({ text: 'accepted', color: 'blue' });
    });

    it('keeps a row deleted that it changed since, also after a reload', async () => {
      const tabs = await twoTabs((tab) => tab.remove('synced'));
      tabs.next.setReachable(false);
      await close(tabs);
      void tabs.next.update('synced', { color: 'blue' }).catch(() => {});
      await vi.waitFor(() => expect(tabs.stored.size).toBe(2));
      expect(tabs.next.rows.has('synced')).toBe(false);
      expect((await reload(tabs)).rows.has('synced')).toBe(false);
    });

    it('shows the other tab’s change over one it sent before that', async () => {
      const stored = new Map<string, string>();
      const closing = openTab(stored, false);
      await closing.executor.waitForInit();
      const next = openTab(stored, true);
      await next.executor.waitForInit();
      // Sent straight away, and still waiting for its answer.
      next.hold();
      void next.update('synced', { text: 'first' }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 5));
      void closing.update('synced', { text: 'second' }).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await close({ stored, closing, next });
      void next.update('synced', { color: 'blue' }).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(2));
      expect(next.rows.get('synced')).toMatchObject({ text: 'second', color: 'blue' });
    });

    it('keeps its own value of a field whose older change is refused', async () => {
      const { next, stored } = await leaveBoth({ text: 'newer' });
      next.refuse('older');
      reconnect(next);
      await vi.waitFor(() => expect(stored.size).toBe(0));
      expect(next.whole.at(-1)).toEqual({ text: 'newer', color: 'none' });
    });
  });

  it.each([false, true])(
    'sends only the rest of a write whose connection dropped halfway (after a reload: %s)',
    async (reloads) => {
      const stored = new Map<string, string>();
      const first = openTab(stored, true, ({ setReachable }) => setReachable(false));
      await first.executor.waitForInit();
      void first
        .change(() => {
          first.others.update('other', (draft) => void Object.assign(draft, { text: 'taken' }));
          first.rows.update('synced', (draft) => void Object.assign(draft, { color: 'blue' }));
        })
        .catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(1));
      let tab = first;
      if (reloads) {
        first.executor.dispose();
        tab = openTab(stored, true, ({ setReachable }) => setReachable(false));
        await tab.executor.waitForInit();
      }
      expect(tab.others.get('other')?.text).toBe('taken');
      tab.dropAfter(1);
      tab.setReachable(true);
      tab.goOnline();
      const queued = () =>
        [...stored.values()].flatMap((value) =>
          JSON.parse(value).mutations.map(({ globalKey }: { globalKey: string }) => globalKey),
        );
      await vi.waitFor(() => expect(queued()).toEqual(['KEY::rows/synced']));
      expect(tab.rows.get('synced')?.color).toBe('blue');
      // The rest does not hold up what streams over the part that is done.
      tab.streamOther({ id: 'other', text: 'newer' });
      expect(tab.others.get('other')?.text).toBe('newer');
      tab.goOnline();
      await vi.waitFor(() => expect(stored.size).toBe(0));
      expect(tab.sent).toEqual(['other', 'synced']);
    },
  );

  it('sends nothing new until it has read what was left', async () => {
    const { closing, next } = await twoTabs();
    let read = () => {};
    const reading = new Promise<void>((resolve) => {
      read = resolve;
    });
    const keys = next.storage.keys;
    next.storage.keys = async () => {
      await reading;
      return keys();
    };
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.leader.isLeader()).toBe(true));
    const newer = next.write('newer');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(next.sent).toEqual([]);
    read();
    await newer;
    expect(next.sent).toEqual(['older', 'newer']);
  });

  it('reads again before a new write when the first read failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { closing, next } = await twoTabs();
    const keys = next.storage.keys;
    next.storage.keys = vi
      .fn<StorageAdapter['keys']>()
      .mockRejectedValueOnce(new Error('Unreadable'))
      .mockImplementation(keys);
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.storage.keys).toHaveBeenCalledOnce());
    await next.write('newer');
    expect(next.sent).toEqual(['older', 'newer']);
  });

  it('holds writes back when the outbox could not be opened, and reads it once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { closing, next } = await twoTabs();
    // The library would take this for an empty outbox.
    next.setReadable(false);
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.leader.isLeader()).toBe(true));
    await expect(next.write('refused')).rejects.toThrow('Unopened');
    expect(next.sent).toEqual([]);
    next.setReadable(true);
    await Promise.all([next.write('newer'), next.write('newest')]);
    expect(next.sent).toEqual(['older', 'newer', 'newest']);
  });

  describe('when what was left could not be read', () => {
    beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));

    /** The tab has the outbox, and reads it again only when asked to. */
    async function unread() {
      const { stored, closing, next } = await twoTabs();
      const { keys } = next.storage;
      const read = vi.fn<StorageAdapter['keys']>().mockRejectedValue(new Error('Unreadable'));
      next.storage.keys = read;
      closing.executor.dispose();
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 5));
      read.mockClear();
      return { stored, next, read, makeReadable: () => void read.mockImplementation(keys) };
    }

    it('reads it again once the connection returns or the app comes back', async () => {
      const { stored, next, read, makeReadable } = await unread();
      next.goOnline();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(read).toHaveBeenCalledOnce();
      expect(next.sent).toEqual([]);
      makeReadable();
      next.goOnline();
      await vi.waitFor(() => expect(next.sent).toEqual(['older']));
      await vi.waitFor(() => expect(stored.size).toBe(0));
      expect(read).toHaveBeenCalledTimes(2);
      // Only one that failed.
      next.goOnline();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(read).toHaveBeenCalledTimes(2);
      expect(next.sent).toEqual(['older']);
    });

    it('reads it once for a return and a new write, which goes after it', async () => {
      const { next, read, makeReadable } = await unread();
      makeReadable();
      next.goOnline();
      next.goOnline();
      await next.write('newer');
      expect(next.sent).toEqual(['older', 'newer']);
      expect(read).toHaveBeenCalledOnce();
    });

    it('does not read it again once it is being sent', async () => {
      const stored = new Map<string, string>();
      const closed = openTab(stored, false);
      await closed.executor.waitForInit();
      for (const id of ['replaced', 'older']) void closed.write(id).catch(() => {});
      await vi.waitFor(() => expect(stored.size).toBe(2));
      closed.executor.dispose();

      let answer = () => {};
      const tab = openTab(
        stored,
        true,
        () => {},
        // One write takes the place of another, as `mergeQueuedWrites` has it.
        (queued) => queued.slice(1),
      );
      answer = tab.hold();
      const { keys } = tab.storage;
      const read = vi.fn(keys);
      tab.storage.keys = read;
      const remove = tab.storage.delete;
      tab.storage.delete = vi
        .fn(remove)
        .mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
      await tab.executor.waitForInit();
      expect(read).toHaveBeenCalledOnce();
      // It is on its way by now.
      await new Promise((resolve) => setTimeout(resolve, 5));
      tab.goOnline();
      const newer = tab.write('newer');
      await new Promise((resolve) => setTimeout(resolve, 5));
      answer();
      await newer;
      expect(tab.sent).toEqual(['older', 'newer']);
      expect(read).toHaveBeenCalledOnce();
      // The next page would find the replaced one alone, and send it.
      expect([...stored.keys()]).toEqual([]);
    });
  });

  it('starts although the outbox cannot be opened', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tab = openTab(new Map(), true);
    tab.setReadable(false);
    await expect(tab.executor.waitForInit()).resolves.toBeUndefined();
  });

  it('is told when the device’s storage cannot be opened', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const failure = new DOMException('Internal error opening backing store', 'UnknownError');
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      const request = { error: failure } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => request.onerror?.(new Event('error')));
      return request;
    });
    const storage = createOutboxStorage('ada');
    await expect(storage.open()).rejects.toBe(failure);
    open.mockRestore();
    await expect(storage.open()).resolves.toBeUndefined();
  });

  it('refuses a write it could only send ahead of those it cannot read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { stored, closing, next } = await twoTabs();
    next.storage.keys = () => Promise.reject(new Error('Unreadable'));
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.leader.isLeader()).toBe(true));
    await expect(next.write('newer')).rejects.toThrow('Unreadable');
    expect(next.sent).toEqual([]);
    expect(stored.size).toBe(1);
  });
});
