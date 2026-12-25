import {
  NonRetriableError,
  type OfflineConfig,
  type StorageAdapter,
  startOfflineExecutor,
} from '@tanstack/offline-transactions';
import { createCollection } from '@tanstack/react-db';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOutboxStorage } from './localStore';
import {
  createWrite,
  OutboxLeader,
  RELOAD_CHECKS,
  RELOAD_MS,
  readOutboxFirst,
} from './outboxLeader';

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
  type Row = { id: string; text?: string; color?: string };

  /** A tab with the library's real executor, on the device's one outbox. */
  function openTab(
    stored: Map<string, string>,
    online: boolean,
    prepare: (tab: { setReachable: (value: boolean) => void }) => void = () => {},
  ) {
    const storage: StorageAdapter = {
      get: async (key) => stored.get(key) ?? null,
      set: async (key, value) => void stored.set(key, value),
      delete: async (key) => void stored.delete(key),
      keys: async () => [...stored.keys()],
      clear: async () => stored.clear(),
    };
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
        },
      },
    });
    const sent: string[] = [];
    /** The rows as they were sent, for collections whose rows are sent whole. */
    const whole: Partial<Row>[] = [];
    let reachable = true;
    let refused: string | undefined;
    let goOnline = () => {};
    const setReachable = (value: boolean) => {
      reachable = value;
    };
    prepare({ setReachable });
    const push: OfflineConfig['mutationFns'][string] = async ({ transaction }) => {
      if (!reachable) throw new Error('Server unreachable');
      for (const { key, modified } of transaction.mutations) {
        sent.push(String(key));
        const { text, color } = modified as Row;
        whole.push({ text, color });
        if (refused && text === refused) throw new NonRetriableError('Refused');
      }
    };
    const leader = new OutboxLeader('outbox');
    const executor = startOfflineExecutor({
      collections: { rows },
      mutationFns: { push },
      storage,
      leaderElection: leader,
      onlineDetector: {
        isOnline: () => online,
        subscribe: (listener) => {
          goOnline = listener;
          return () => {};
        },
        notifyOnline: () => {},
        dispose: () => {},
      },
    });
    let readable = true;
    readOutboxFirst(executor, async () => {
      if (!readable) throw new Error('Unopened');
    });
    const setReadable = (value: boolean) => {
      readable = value;
    };
    const refuse = (text: string) => {
      refused = text;
    };
    const change = (mutate: () => void) => {
      const transaction = createWrite(executor, leader, push, {
        mutationFnName: 'push',
        autoCommit: false,
      });
      transaction.mutate(mutate);
      return transaction.commit();
    };
    const write = (id: string) => change(() => void rows.insert({ id }));
    const update = (id: string, changes: Partial<Row>) =>
      change(() => void rows.update(id, (draft) => void Object.assign(draft, changes)));
    return {
      executor,
      goOnline: () => goOnline(),
      leader,
      refuse,
      rows,
      sent,
      setReachable,
      setReadable,
      storage,
      update,
      whole,
      write,
    };
  }

  async function twoTabs(leave = (tab: ReturnType<typeof openTab>) => tab.write('older')) {
    const stored = new Map<string, string>();
    const closing = openTab(stored, false);
    await closing.executor.waitForInit();
    void leave(closing).catch(() => {});
    await vi.waitFor(() => expect(stored.size).toBe(1));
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

    it('keeps its own value of a field whose older change is refused', async () => {
      const { next, stored } = await leaveBoth({ text: 'newer' });
      next.refuse('older');
      reconnect(next);
      await vi.waitFor(() => expect(stored.size).toBe(0));
      expect(next.whole.at(-1)).toEqual({ text: 'newer', color: 'none' });
    });
  });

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
