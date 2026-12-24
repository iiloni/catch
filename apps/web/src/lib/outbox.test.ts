import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';

const USER = 'user-1';

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
}));
vi.mock('./shapeFetch', () => ({ shapeFetch: () => new Promise<Response>(() => {}) }));
vi.mock('./noteHistory', () => ({ startHistory: async () => {} }));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
}));

afterEach(() => vi.restoreAllMocks());

it('signs out although the outbox cannot be read', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  // No other tab keeps the outbox.
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: unknown, run: (lock: object) => unknown) => run({}),
    },
  });
  const { clearLocalData } = await import('./collections');
  const { IDBDatabase } = await import('fake-indexeddb');
  const { transaction } = IDBDatabase.prototype;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    if (this.name.startsWith('catch-outbox-'))
      throw new DOMException('The database connection is closing', 'InvalidStateError');
    return transaction.apply(this, args);
  });
  const deleted = vi.spyOn(indexedDB, 'deleteDatabase');
  await clearLocalData();
  expect(deleted).toHaveBeenCalledWith(`catch-outbox-${USER}`);
});
