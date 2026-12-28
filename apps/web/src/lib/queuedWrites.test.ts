import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOutboxStorage, deleteOutbox, queuedWriteIds } from './localStore';

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('lists the writes an account left in its outbox', async () => {
  const outbox = createOutboxStorage('ada');
  await outbox.set('tx:1', '{}');
  await outbox.set('tx:2', '{}');
  expect(await queuedWriteIds('ada')).toEqual(['1', '2']);
});

it('lists none for an account without an outbox, and leaves none behind', async () => {
  expect(await queuedWriteIds('new')).toEqual([]);
  expect(await indexedDB.databases()).toEqual([]);
});

it('rejects rather than reporting an outbox it could not open as empty', async () => {
  await createOutboxStorage('ada').set('tx:1', '{}');
  const failure = new DOMException('Internal error opening backing store', 'UnknownError');
  vi.spyOn(indexedDB, 'open').mockImplementation(() => {
    const request = { error: failure } as unknown as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror?.(new Event('error')));
    return request;
  });
  await expect(queuedWriteIds('ada')).rejects.toBe(failure);
});

it('rejects when the outbox opens but cannot be read', async () => {
  await createOutboxStorage('ada').set('tx:1', '{}');
  const { IDBDatabase } = await import('fake-indexeddb');
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => {
    throw new DOMException('The database connection is closing', 'InvalidStateError');
  });
  await expect(queuedWriteIds('ada')).rejects.toThrow('closing');
});

describe('an outbox whose connection the browser has closed', () => {
  const connections: IDBDatabase[] = [];
  const closeConnections = () => {
    for (const connection of connections) connection.close();
  };

  beforeEach(() => {
    connections.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const open = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
      const request = open(...args);
      request.addEventListener('success', () => connections.push(request.result));
      return request;
    });
  });

  it('is opened again to read what it holds', async () => {
    const outbox = createOutboxStorage('ada');
    await outbox.set('tx:1', 'write');
    closeConnections();
    expect(await outbox.keys()).toEqual(['tx:1']);
    closeConnections();
    expect(await outbox.get('tx:1')).toBe('write');
    closeConnections();
    await outbox.open();
    expect(await outbox.keys()).toEqual(['tx:1']);
  });

  it('is opened again once for calls that overlap', async () => {
    const outbox = createOutboxStorage('ada');
    await outbox.set('tx:1', 'write');
    closeConnections();
    await Promise.all([outbox.keys(), outbox.get('tx:1'), outbox.set('tx:2', 'write')]);
    // The one the browser closed, and the one that replaced it.
    expect(connections).toHaveLength(2);
  });

  it('is opened again to store and to remove a write', async () => {
    const outbox = createOutboxStorage('ada');
    await outbox.set('tx:1', 'write');
    closeConnections();
    await outbox.set('tx:2', 'write');
    expect(await queuedWriteIds('ada')).toEqual(['1', '2']);
    closeConnections();
    await outbox.delete('tx:1');
    expect(await queuedWriteIds('ada')).toEqual(['2']);
  });

  it('is never reported as empty when it cannot be opened again', async () => {
    const outbox = createOutboxStorage('ada');
    await outbox.set('tx:1', 'write');
    closeConnections();
    const failure = new DOMException('Internal error opening backing store', 'UnknownError');
    vi.mocked(indexedDB.open).mockImplementation(() => {
      const request = { error: failure } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => request.onerror?.(new Event('error')));
      return request;
    });
    await expect(outbox.open()).rejects.toBe(failure);
    await expect(outbox.keys()).rejects.toBe(failure);
    await expect(outbox.get('tx:1')).rejects.toBe(failure);
  });
});

describe('leaving the page right after a change', () => {
  /**
   * An IndexedDB whose page goes away before it hears of anything it asked. The browser then keeps
   * what was committed by then, in turn, up to a transaction that still waits for the page.
   */
  function stubLeavingPage() {
    type Asked = { committed: boolean; entries: string[] };
    const transactions: Asked[] = [];
    const connection = {
      close: () => {},
      transaction: () => {
        const asked: Asked = { committed: false, entries: [] };
        transactions.push(asked);
        const store = {
          transaction: {
            commit: () => {
              asked.committed = true;
            },
          },
          getAllKeys: () => ({}),
          get: () => ({}),
          put: (_: string, key: string) => {
            if (asked.committed) throw new DOMException('Committed', 'TransactionInactiveError');
            asked.entries.push(key);
          },
          delete: () => {
            if (asked.committed) throw new DOMException('Committed', 'TransactionInactiveError');
          },
        };
        return { objectStore: () => store };
      },
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = { result: connection, onsuccess: () => {} };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    });
    return () => {
      const waiting = transactions.findIndex(({ committed }) => !committed);
      const kept = waiting < 0 ? transactions : transactions.slice(0, waiting);
      return kept.flatMap(({ entries }) => entries);
    };
  }
  /** Lets the page go on, but not hear from the browser. */
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it('keeps it', async () => {
    const kept = stubLeavingPage();
    void createOutboxStorage('ada').set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['tx:1']);
  });

  it('keeps it behind whatever else the outbox was asked', async () => {
    const kept = stubLeavingPage();
    const outbox = createOutboxStorage('ada');
    void outbox.open();
    void outbox.keys();
    void outbox.get('tx:0');
    void queuedWriteIds('ada');
    void outbox.delete('tx:0');
    void outbox.taken?.all();
    void outbox.taken?.take('0', 'write');
    void outbox.taken?.forget('0');
    await settle();
    void outbox.set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['taken:0', 'tx:1']);
  });

  it('keeps it while this tab or another compares what is kept of a taken write', async () => {
    const kept = stubLeavingPage();
    const outbox = createOutboxStorage('ada');
    void outbox.taken?.revise('0', (value) => value);
    void outbox.taken?.forget('0', 'write');
    void createOutboxStorage('ada').taken?.revise('0', (value) => value);
    await settle();
    void outbox.set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['tx:1']);
  });

  it('keeps one that waited for a sign-out, once that proves to be cut short', async () => {
    const kept = stubLeavingPage();
    let isSigningOut = true;
    const outbox = createOutboxStorage('ada', () => isSigningOut, {
      settled: async () => {
        isSigningOut = false;
      },
    });
    void outbox.set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['tx:1']);
  });
});

it('stores, reads and forgets in a browser that cannot commit by itself', async () => {
  const { IDBTransaction } = await import('fake-indexeddb');
  const { commit } = IDBTransaction.prototype;
  Object.assign(IDBTransaction.prototype, { commit: undefined });
  try {
    const outbox = createOutboxStorage('ada');
    await outbox.set('tx:1', 'write');
    await outbox.set('tx:2', 'write');
    await outbox.taken?.take('1', 'sent');
    expect(await outbox.get('tx:2')).toBe('write');
    expect(await queuedWriteIds('ada')).toEqual(['2']);
    await outbox.taken?.forget('1', 'sent');
    expect(await outbox.keys()).toEqual(['tx:2']);
  } finally {
    Object.assign(IDBTransaction.prototype, { commit });
  }
});

it('lets a queued write be tried again if a sign-out is cut short', async () => {
  let isSigningOut = false;
  const open = () => createOutboxStorage('ada', () => isSigningOut);
  const outbox = open();
  await outbox.set('tx:1', 'first');
  // One that an earlier page left, which this one has read.
  const next = open();
  expect(await next.get('tx:1')).toBe('first');
  isSigningOut = true;
  // The library sets no time for the next try when this fails.
  for (const page of [outbox, next]) await page.set('tx:1', 'tried once');
  await expect(outbox.set('tx:2', 'new')).rejects.toThrow('signing out');
  expect(await outbox.keys()).toEqual(['tx:1']);
  expect(await outbox.get('tx:1')).toBe('first');
  isSigningOut = false;
  await outbox.set('tx:1', 'tried twice');
  expect(await outbox.get('tx:1')).toBe('tried twice');
});

describe('a new write while its account is signing out', () => {
  let isSigningOut = true;
  let settle = () => {};
  const open = () =>
    createOutboxStorage('ada', () => isSigningOut, {
      settled: () => new Promise<void>((resolve) => (settle = resolve)),
    });
  beforeEach(() => {
    isSigningOut = true;
  });

  it('is stored once the sign-out proves to be cut short', async () => {
    const outbox = open();
    const storing = outbox.set('tx:1', 'new');
    expect(await queuedWriteIds('ada')).toEqual([]);
    isSigningOut = false;
    settle();
    await storing;
    expect(await queuedWriteIds('ada')).toEqual(['1']);
  });

  it('goes before one made after another tab found the sign-out cut short', async () => {
    const outbox = open();
    const order: string[] = [];
    const first = outbox.set('tx:1', 'older').then(() => order.push('older'));
    isSigningOut = false;
    const second = outbox.set('tx:2', 'newer').then(() => order.push('newer'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    settle();
    await Promise.all([first, second]);
    expect(order).toEqual(['older', 'newer']);
    await outbox.set('tx:3', 'at once');
    expect(await queuedWriteIds('ada')).toEqual(['1', '2', '3']);
  });

  it('is refused once the sign-out has finished, and does not make the outbox anew', async () => {
    const outbox = open();
    const storing = outbox.set('tx:1', 'new');
    settle();
    await expect(storing).rejects.toThrow('signing out');
    expect(await indexedDB.databases()).toEqual([]);
  });

  it('is refused when the sign-out does not settle, so that it does not pass for safe', async () => {
    vi.useFakeTimers();
    try {
      const refused = expect(open().set('tx:1', 'new')).rejects.toThrow('signing out');
      await vi.advanceTimersByTimeAsync(30_000);
      await refused;
    } finally {
      vi.useRealTimers();
    }
    expect(await indexedDB.databases()).toEqual([]);
  });
});

describe('while a sign-out counts the changes', () => {
  let isHeld = false;
  let settle = () => {};
  const open = () =>
    createOutboxStorage('ada', () => false, {
      isHeld: () => isHeld,
      isEarlier: (id) => id.startsWith('earlier'),
      settled: () => new Promise<void>((resolve) => (settle = resolve)),
    });

  it('stores those made before, and one made since only after that', async () => {
    const outbox = open();
    await outbox.set('tx:earlier-1', 'first');
    isHeld = true;
    const since = outbox.set('tx:since', 'new');
    await outbox.set('tx:earlier-2', 'was on its way');
    // How a try went.
    await outbox.set('tx:earlier-1', 'tried');
    expect(await outbox.get('tx:earlier-1')).toBe('tried');
    expect(await queuedWriteIds('ada')).toEqual(['earlier-1', 'earlier-2']);
    expect(outbox.isWaiting()).toBe(true);
    isHeld = false;
    settle();
    await since;
    expect(outbox.isWaiting()).toBe(false);
    expect(await queuedWriteIds('ada')).toContain('since');
  });
});

describe('an outbox that another tab deletes as it signs the account out', () => {
  let isSigningOut = false;
  const open = () => createOutboxStorage('ada', () => isSigningOut);
  const left = async () => (await indexedDB.databases()).map(({ name }) => name);
  beforeEach(() => {
    isSigningOut = false;
  });

  it('goes at once, and is not made anew by reading it', async () => {
    const outbox = open();
    await outbox.set('tx:1', 'before');
    isSigningOut = true;
    deleteOutbox('ada');
    await vi.waitFor(async () => expect(await left()).toEqual([]));
    await expect(outbox.keys()).rejects.toThrow('signing out');
    await expect(outbox.get('tx:1')).rejects.toThrow('signing out');
    expect(await left()).toEqual([]);
  });

  it('is not made anew by a tab that has not opened it, as one that takes it over', async () => {
    isSigningOut = true;
    const outbox = open();
    await expect(outbox.open()).rejects.toThrow('signing out');
    await expect(outbox.keys()).rejects.toThrow('signing out');
    expect(await left()).toEqual([]);
    // The account stayed after all, or is back.
    isSigningOut = false;
    await outbox.open();
    expect(await outbox.keys()).toEqual([]);
  });

  it('keeps what is written after the sign-out was cut short', async () => {
    const outbox = open();
    await outbox.set('tx:1', 'before');
    isSigningOut = true;
    deleteOutbox('ada');
    await vi.waitFor(async () => expect(await left()).toEqual([]));
    isSigningOut = false;
    await outbox.set('tx:2', 'after');
    expect(await queuedWriteIds('ada')).toEqual(['2']);
    expect(await createOutboxStorage('ada').get('tx:2')).toBe('after');
  });
});

describe('a write the server has taken', () => {
  /** Web Locks as browsers grant them to every tab: one holder per name, the rest in line. */
  beforeEach(() => {
    const lines = new Map<string, Promise<unknown>>();
    const request = (name: string, run: () => Promise<unknown>) => {
      const turn = (lines.get(name) ?? Promise.resolve()).then(run, run);
      lines.set(name, turn);
      return turn;
    };
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
  });
  afterEach(() => void Reflect.deleteProperty(navigator, 'locks'));

  const open = (user: string) => {
    const outbox = createOutboxStorage(user);
    if (!outbox.taken) throw new Error('Nothing is kept');
    return { outbox, taken: outbox.taken };
  };

  it('leaves the queue as it is kept, and counts as sent', async () => {
    const { outbox, taken } = open('ada');
    await outbox.set('tx:1', '{"queued":1}');
    await outbox.set('tx:2', '{}');
    await taken.take('1', '{"taken":1}');
    expect(await queuedWriteIds('ada')).toEqual(['2']);
    expect(await outbox.get('tx:1')).toBeNull();
    expect(await taken.all()).toEqual([{ id: '1', value: '{"taken":1}' }]);
    await taken.forget('1');
    expect(await taken.all()).toEqual([]);
  });

  it('stays queued if it cannot be kept', async () => {
    const { outbox, taken } = open('ada');
    await outbox.set('tx:1', '{}');
    const { IDBObjectStore } = await import('fake-indexeddb');
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
    ) {
      this.transaction.abort();
      return {} as IDBRequest<undefined>;
    });
    await expect(taken.take('1', '{}')).rejects.toThrow();
    expect(await queuedWriteIds('ada')).toEqual(['1']);
    expect(await taken.all()).toEqual([]);
  });

  it('is forgotten only as it was found, if asked to', async () => {
    const { taken } = open('ada');
    await taken.take('1', 'moved on');
    await taken.forget('1', 'as it was');
    expect(await taken.all()).toEqual([{ id: '1', value: 'moved on' }]);
    await taken.forget('1', 'moved on');
    expect(await taken.all()).toEqual([]);
  });

  it('is read and stored by one tab at a time, so that neither undoes the other', async () => {
    const tabs = [open('ada'), open('ada')] as const;
    await tabs[0].taken.take('1', '0');
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        tabs[index % 2]?.taken.revise('1', (value) => String(Number(value) + 1)),
      ),
    );
    expect(await tabs[0].taken.get('1')).toBe('20');
  });

  it('has its place kept while another tab is busy with another one', async () => {
    const { taken } = open('ada');
    for (const id of ['1', '2']) await taken.take(id, 'kept');
    void navigator.locks.request('catch-outbox-ada:taken:1', () => new Promise(() => {}));
    void taken.revise('1', () => 'later');
    await taken.revise('2', () => 'later');
    expect(await taken.all()).toEqual([
      { id: '1', value: 'kept' },
      { id: '2', value: 'later' },
    ]);
  });

  it('does not come back once another tab has forgotten it', async () => {
    const tabs = [open('ada'), open('ada')] as const;
    for (const [first, second] of [tabs, [tabs[1], tabs[0]] as const]) {
      await first.taken.take('1', 'kept');
      const later = () => second.taken.revise('1', (value) => `${value}, later`);
      await Promise.all([later(), first.taken.forget('1'), later()]);
      await later();
      expect(await first.outbox.keys()).toEqual([]);
    }
  });

  it('is not queued again by a correction that was on its way', async () => {
    const { outbox, taken } = open('ada');
    await outbox.set('tx:1', '{}');
    await outbox.set('tx:2', '{}');
    await taken.take('1', '{}');
    await outbox.delete('tx:2');
    await outbox.set('tx:1', '{"corrected":true}');
    await outbox.set('tx:2', '{"corrected":true}');
    expect(await queuedWriteIds('ada')).toEqual([]);
  });

  it('is deleted with its own account’s outbox only', async () => {
    const [ada, bob] = [open('ada'), open('bob')];
    await ada.taken.take('1', 'ada');
    // An account that is not in use, so no page has its outbox open.
    const seeded = indexedDB.open('catch-outbox-bob', 1);
    await new Promise((resolve) => {
      seeded.onsuccess = resolve;
      seeded.onupgradeneeded = () => seeded.result.createObjectStore('transactions');
    });
    await new Promise<unknown>((resolve) => {
      const transaction = seeded.result.transaction('transactions', 'readwrite');
      transaction.objectStore('transactions').put('bob', 'taken:2');
      transaction.oncomplete = resolve;
    });
    seeded.result.close();
    deleteOutbox('bob');
    expect(await bob.taken.all()).toEqual([]);
    expect(await ada.taken.all()).toEqual([{ id: '1', value: 'ada' }]);
  });

  describe('while its account is signing out', () => {
    const connections: IDBDatabase[] = [];
    let isSigningOut = false;

    async function kept() {
      const open = indexedDB.open.bind(indexedDB);
      vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
        const request = open(...args);
        request.addEventListener('success', () => connections.push(request.result));
        return request;
      });
      const { taken } = createOutboxStorage('ada', () => isSigningOut);
      if (!taken) throw new Error('Nothing is kept');
      await taken.take('1', 'before');
      isSigningOut = true;
      return taken;
    }
    const closeConnections = () => {
      for (const connection of connections.splice(0)) connection.close();
    };
    const left = async () => (await indexedDB.databases()).map(({ name }) => name);

    beforeEach(() => {
      connections.length = 0;
      isSigningOut = false;
    });

    it('goes with the outbox if it is stored again before the page closes', async () => {
      const taken = await kept();
      deleteOutbox('ada');
      await taken.take('1', 'again').catch(() => {});
      closeConnections();
      await vi.waitFor(async () => expect(await left()).toEqual([]));
    });

    it('does not bring the outbox back over a connection the browser has closed', async () => {
      const taken = await kept();
      closeConnections();
      deleteOutbox('ada');
      await taken.take('1', 'again').catch(() => {});
      closeConnections();
      await vi.waitFor(async () => expect(await left()).toEqual([]));
    });

    it.each(['before it is compared', 'while it is'])(
      'does not come back with its place, if the sign-out starts %s',
      async (when) => {
        const taken = await kept();
        const signOut = () => {
          isSigningOut = true;
          deleteOutbox('ada');
        };
        isSigningOut = false;
        if (when === 'before it is compared') signOut();
        const revised = taken.revise('1', (value) => {
          signOut();
          return `${value}, later`;
        });
        await expect(revised).rejects.toThrow('signing out');
        closeConnections();
        await vi.waitFor(async () => expect(await left()).toEqual([]));
      },
    );

    it('nor does a queued write that is stored again, or a write that is forgotten', async () => {
      const taken = await kept();
      const outbox = createOutboxStorage('ada', () => isSigningOut);
      closeConnections();
      deleteOutbox('ada');
      await outbox.set('tx:2', 'corrected').catch(() => {});
      await taken.forget('1').catch(() => {});
      closeConnections();
      await vi.waitFor(async () => expect(await left()).toEqual([]));
    });
  });
});
