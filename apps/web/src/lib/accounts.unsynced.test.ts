import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ queuedWriteIds: vi.fn() }));
vi.mock('./auth', () => ({
  getSignedInUser: () => ({ id: 'ada' }),
  removedKey: (userId: string) => `catch-account-removed:${userId}`,
}));
vi.mock('./localStore', () => ({ queuedWriteIds: mocks.queuedWriteIds }));
vi.mock('./collections', () => ({}));
vi.mock('./nativeWidgets', () => ({}));
vi.mock('./push', () => ({}));
vi.mock('./attachmentFiles', () => ({}));
vi.mock('./imports', () => ({}));
vi.mock('./nativeReminders', () => ({}));
vi.mock('./serverUrl', () => ({}));
vi.mock('./shareInbox', () => ({}));
vi.mock('./vaultKeyStore', () => ({}));
vi.mock('./linkCapture', () => ({ linkCaptureOpen: {} }));

const account = (id: string) => ({ user: { id, name: '', email: '' }, token: id });

beforeEach(() => {
  vi.resetModules();
  mocks.queuedWriteIds.mockReset();
});

async function load() {
  const [{ unsyncedChanges, unsyncedWarning }, { addPendingWrite, settlePendingWrite }] =
    await Promise.all([import('./accounts'), import('./syncStatus')]);
  return { unsyncedChanges, unsyncedWarning, addPendingWrite, settlePendingWrite };
}

it('reads the outbox of an account that is not in use', async () => {
  const { unsyncedChanges, addPendingWrite } = await load();
  addPendingWrite('of-this-page');
  mocks.queuedWriteIds.mockResolvedValue(['1', '2']);
  expect(await unsyncedChanges(account('bob'))).toBe(2);
  expect(mocks.queuedWriteIds).toHaveBeenCalledWith('bob');
});

it('does not report an unreadable outbox as empty', async () => {
  const { unsyncedChanges } = await load();
  mocks.queuedWriteIds.mockRejectedValue(new Error('Outbox unavailable'));
  await expect(unsyncedChanges(account('bob'))).rejects.toThrow('Outbox unavailable');
  await expect(unsyncedChanges(account('ada'))).rejects.toThrow('Outbox unavailable');
});

it('counts what another tab has queued for the account in use', async () => {
  const { unsyncedChanges, addPendingWrite } = await load();
  mocks.queuedWriteIds.mockResolvedValue(['1', '2', '3']);
  expect(await unsyncedChanges(account('ada'))).toBe(3);
  // This tab does not keep the outbox, so its own write goes straight to the server.
  addPendingWrite('direct');
  expect(await unsyncedChanges(account('ada'))).toBe(4);
});

it('counts a write of this page once, and not after the server has it', async () => {
  const { unsyncedChanges, addPendingWrite, settlePendingWrite } = await load();
  addPendingWrite('1');
  addPendingWrite('not-stored-yet');
  mocks.queuedWriteIds.mockResolvedValue(['1']);
  expect(await unsyncedChanges(account('ada'))).toBe(2);
  settlePendingWrite('1');
  settlePendingWrite('not-stored-yet');
  // The outbox keeps it until Electric streams it back.
  expect(await unsyncedChanges(account('ada'))).toBe(0);
});

it('says only what is known about the changes signing out deletes', async () => {
  const { unsyncedWarning } = await load();
  expect(unsyncedWarning(0)).toBeNull();
  expect(unsyncedWarning(1)).toBe('Signing out deletes 1 change that has not reached the server.');
  expect(unsyncedWarning(2)).toBe(
    'Signing out deletes 2 changes that have not reached the server.',
  );
  expect(unsyncedWarning(null)).toMatch(/could not be checked/);
});
