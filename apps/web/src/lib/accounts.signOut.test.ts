import { beforeEach, expect, it, vi } from 'vitest';

const account = (id: string) => ({ user: { id, name: '', email: '' }, token: id });
const mocks = vi.hoisted(() => ({
  accounts: [] as { user: { id: string } }[],
  clearLocal: vi.fn(),
  deleteDatabase: vi.fn(),
  deleteRest: vi.fn(),
}));
vi.mock('./auth', () => ({
  getSignedInUser: () => ({ id: 'ada' }),
  getAccounts: () => mocks.accounts,
  clearAuthToken: () => void mocks.accounts.splice(0, 1),
  authClient: { signOut: async () => {} },
  removedKey: (userId: string) => `catch-account-removed:${userId}`,
}));
vi.mock('./collections', () => ({ clearLocalData: mocks.clearLocal }));
vi.mock('./localStore', () => ({
  deleteLocalDatabase: mocks.deleteDatabase,
  deleteOutbox: mocks.deleteRest,
}));
vi.mock('./historyStorage', () => ({ deleteHistoryStorage: mocks.deleteRest }));
vi.mock('./attachmentFiles', () => ({ deleteAttachmentFiles: mocks.deleteRest }));
vi.mock('./shareInbox', () => ({ clearIncomingShares: mocks.deleteRest }));
vi.mock('./vaultKeyStore', () => ({ forgetVault: mocks.deleteRest }));
vi.mock('./nativeWidgets', () => ({ nativeWidgets: { clear: async () => {} } }));
vi.mock('./nativeReminders', () => ({ nativeReminders: { clear: async () => {} } }));
vi.mock('./push', () => ({ leavePush: async () => {} }));
vi.mock('./imports', () => ({ forgetImport: () => {} }));
vi.mock('./serverUrl', () => ({}));
vi.mock('./syncStatus', () => ({}));
vi.mock('./linkCapture', () => ({ linkCaptureOpen: {} }));

import { finishSignOuts, signOutCurrentAccount } from './accounts';
import { rememberUnfinished, unfinishedSignOuts } from './unfinishedSignOuts';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.accounts = [account('ada')];
  mocks.deleteDatabase.mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // jsdom reports the page load that follows a sign-out, which it cannot make.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

it('leaves although the database stays open, and says what is left to delete', async () => {
  mocks.clearLocal.mockRejectedValue(new Error('The database does not close.'));
  await signOutCurrentAccount();
  expect(mocks.accounts).toEqual([]);
  expect(unfinishedSignOuts()).toEqual(['ada']);
});

it('leaves nothing to finish when all of it went', async () => {
  mocks.clearLocal.mockResolvedValue(undefined);
  await signOutCurrentAccount();
  expect(unfinishedSignOuts()).toEqual([]);
});

it('deletes the rest from a later page, and tries again until it is gone', async () => {
  mocks.accounts = [];
  rememberUnfinished('ada');
  rememberUnfinished('bob');
  mocks.deleteDatabase.mockImplementation(async (id: string) => {
    if (id === 'ada') throw new Error('Still open in another tab');
  });
  await finishSignOuts();
  expect(unfinishedSignOuts()).toEqual(['ada']);
  mocks.deleteDatabase.mockResolvedValue(undefined);
  await finishSignOuts();
  expect(unfinishedSignOuts()).toEqual([]);
  expect(mocks.deleteRest).toHaveBeenCalledWith('ada');
});

it('keeps the data of an account that has signed in again', async () => {
  rememberUnfinished('ada');
  await finishSignOuts();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.deleteRest).not.toHaveBeenCalled();
  expect(unfinishedSignOuts()).toEqual([]);
});
