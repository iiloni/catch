import { type StorageAdapter, startOfflineExecutor } from '@tanstack/offline-transactions';
import { createCollection } from '@tanstack/react-db';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOutboxStorage } from './localStore';
import { OutboxLeader, RELOAD_MS, readOutboxFirst } from './outboxLeader';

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
  };
}

beforeEach(() => {
  // Only the wait for a tab that reloads is faked; it is far longer than a test's own waits.
  const { setTimeout: wait } = globalThis;
  vi.stubGlobal('setTimeout', ((run: () => void, ms?: number) =>
    wait(run, ms === RELOAD_MS ? 30 : ms)) as typeof setTimeout);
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
  type Row = { id: string };

  /** A tab with the library's real executor, on the device's one outbox. */
  function openTab(stored: Map<string, string>, online: boolean) {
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
      sync: { sync: ({ markReady }) => markReady() },
    });
    const sent: string[] = [];
    const leader = new OutboxLeader('outbox');
    const executor = startOfflineExecutor({
      collections: { rows },
      mutationFns: {
        push: async ({ transaction }) => {
          sent.push(...transaction.mutations.map((mutation) => String(mutation.key)));
        },
      },
      storage,
      leaderElection: leader,
      onlineDetector: {
        isOnline: () => online,
        subscribe: () => () => {},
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
    const write = (id: string) => {
      const transaction = executor.createOfflineTransaction({
        mutationFnName: 'push',
        autoCommit: false,
      });
      transaction.mutate(() => void rows.insert({ id }));
      return transaction.commit();
    };
    return { executor, leader, rows, sent, setReadable, storage, write };
  }

  async function twoTabs() {
    const stored = new Map<string, string>();
    const closing = openTab(stored, false);
    await closing.executor.waitForInit();
    void closing.write('older').catch(() => {});
    await vi.waitFor(() => expect(stored.size).toBe(1));
    const next = openTab(stored, true);
    await next.executor.waitForInit();
    expect(next.leader.isLeader()).toBe(false);
    return { stored, closing, next };
  }

  it('sends and shows what the closed tab left', async () => {
    const { stored, closing, next } = await twoTabs();
    closing.executor.dispose();
    await vi.waitFor(() => expect(next.sent).toEqual(['older']));
    await vi.waitFor(() => expect(stored.size).toBe(0));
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
