import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
