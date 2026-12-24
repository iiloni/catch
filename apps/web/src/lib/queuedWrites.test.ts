import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOutboxStorage, queuedWriteIds } from './localStore';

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
