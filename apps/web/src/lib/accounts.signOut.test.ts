import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const account = (id: string) => ({ user: { id, name: '', email: '' }, token: id });
const mocks = vi.hoisted(() => ({
  accounts: [] as { user: { id: string }; token: string }[],
  serverSignOut: vi.fn(),
  leavePush: vi.fn(),
  dropPush: vi.fn(),
  clearReminders: vi.fn(),
  holdReminders: vi.fn(),
  clearLocal: vi.fn(),
  resumeOutbox: vi.fn(),
  deleteDatabase: vi.fn(),
  deleteOutbox: vi.fn(),
  deleteRest: vi.fn(),
  queued: vi.fn(),
  clearWidgets: vi.fn(),
}));
vi.mock('./auth', () => ({
  getSignedInUser: () => ({ id: 'ada' }),
  getAuthToken: () => 'ada',
  getAccounts: () => mocks.accounts,
  clearAuthToken: () => void mocks.accounts.splice(0, 1),
  forgetAccount: (id: string) => {
    mocks.accounts = mocks.accounts.filter(({ user }) => user.id !== id);
  },
  activateAccount: () => true,
  accountPath: () => '/',
  authClient: { signOut: mocks.serverSignOut },
  removedKey: (userId: string) => `catch-account-removed:${userId}`,
}));
vi.mock('./collections', () => ({
  clearLocalData: mocks.clearLocal,
  resumeOutbox: mocks.resumeOutbox,
}));
vi.mock('./localStore', () => ({
  deleteLocalDatabase: mocks.deleteDatabase,
  deleteOutbox: mocks.deleteOutbox,
  isInUse: (error: unknown) => error instanceof DOMException,
  queuedWriteIds: mocks.queued,
}));
vi.mock('./historyStorage', () => ({ deleteHistoryStorage: mocks.deleteRest }));
vi.mock('./attachmentFiles', () => ({ deleteAttachmentFiles: mocks.deleteRest }));
vi.mock('./shareInbox', () => ({ clearIncomingShares: mocks.deleteRest }));
vi.mock('./vaultKeyStore', () => ({ forgetVault: mocks.deleteRest }));
vi.mock('./nativeWidgets', () => ({ nativeWidgets: { clear: mocks.clearWidgets } }));
vi.mock('./nativeReminders', () => ({
  nativeReminders: { hold: mocks.holdReminders, clear: mocks.clearReminders },
}));
vi.mock('./push', () => ({
  leavePush: mocks.leavePush,
  dropPushSubscription: mocks.dropPush,
  syncPush: async () => {},
  forgetPush: () => {},
  leftPush: () => false,
}));
vi.mock('./imports', () => ({ forgetImport: () => {} }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://catch.example' }));
vi.mock('./linkCapture', () => ({ linkCaptureOpen: {} }));

import { finishSignOuts, signOutAccount, signOutCurrentAccount } from './accounts';
import { rememberUnfinished, unfinishedSignOuts } from './unfinishedSignOuts';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.accounts = [account('ada')];
  mocks.deleteDatabase.mockResolvedValue(undefined);
  mocks.clearLocal.mockResolvedValue(undefined);
  mocks.resumeOutbox.mockResolvedValue(undefined);
  mocks.serverSignOut.mockResolvedValue({});
  mocks.leavePush.mockResolvedValue(undefined);
  mocks.dropPush.mockResolvedValue(undefined);
  mocks.holdReminders.mockResolvedValue(undefined);
  mocks.clearReminders.mockResolvedValue(undefined);
  mocks.queued.mockReset().mockResolvedValue([]);
  mocks.clearWidgets.mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // jsdom reports the page load that follows a sign-out, which it cannot make.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

it('leaves although the database stays open, and says what is left to delete', async () => {
  mocks.clearLocal.mockRejectedValue(new Error('The database does not close.'));
  await signOutCurrentAccount(null);
  expect(mocks.accounts).toEqual([]);
  expect(unfinishedSignOuts()).toEqual(['ada']);
});

it('leaves nothing to finish when all of it went', async () => {
  mocks.clearLocal.mockResolvedValue(undefined);
  await signOutCurrentAccount(null);
  expect(unfinishedSignOuts()).toEqual([]);
});

/** What a sign-out leaves on the device for as long as the account is gone. */
const mark = (id: string) => localStorage.setItem(`catch-account-removed:${id}`, 'true');
/** As another tab stores a new session for the account. */
function signInAgain(id: string) {
  localStorage.removeItem(`catch-account-removed:${id}`);
  mocks.accounts = [
    ...mocks.accounts.filter(({ user }) => user.id !== id),
    { ...account(id), token: `${id}-again` },
  ];
}

it('deletes the rest from a later page, and tries again until it is gone', async () => {
  mocks.accounts = [];
  mark('ada');
  mark('bob');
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
  expect(mocks.deleteOutbox).toHaveBeenCalledWith('ada');
});

it('leaves the changes of an account that signs in again while its old data goes', async () => {
  mocks.accounts = [];
  mark('ada');
  rememberUnfinished('ada');
  let finish = () => {};
  mocks.deleteDatabase.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
  const cleaning = finishSignOuts();
  mocks.accounts = [account('ada')];
  mocks.deleteOutbox.mockClear();
  finish();
  await cleaning;
  expect(mocks.deleteOutbox).not.toHaveBeenCalled();
});

it('keeps the data of an account that has signed in again', async () => {
  rememberUnfinished('ada');
  await finishSignOuts();
  expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  expect(mocks.deleteRest).not.toHaveBeenCalled();
  expect(mocks.deleteOutbox).not.toHaveBeenCalled();
  expect(unfinishedSignOuts()).toEqual([]);
});

describe('while the server does not answer', () => {
  const never = () => new Promise<never>(() => {});
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const left = () => mocks.accounts.map(({ user }) => user.id);

  it.each([
    ['its session', () => mocks.serverSignOut.mockImplementation(never)],
    [
      'its reminders and its session',
      () => {
        mocks.serverSignOut.mockImplementation(never);
        mocks.leavePush.mockImplementation(never);
      },
    ],
  ])('leaves the account in use in five seconds, asked to end %s', async (_, hang) => {
    mocks.accounts = [account('ada'), account('bob')];
    hang();
    void signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(4900);
    expect(mocks.clearLocal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.clearLocal).toHaveBeenCalledOnce();
    expect(left()).toEqual(['bob']);
    // Asked even with no time left to wait, with the token that is then forgotten here.
    expect(mocks.serverSignOut).toHaveBeenCalledWith({
      fetchOptions: { auth: { type: 'Bearer', token: 'ada' }, keepalive: true },
    });
  });

  it('leaves another account in five seconds, deleting only its data', async () => {
    mocks.accounts = [account('ada'), account('bob')];
    const fetcher = vi.fn(never);
    vi.stubGlobal('fetch', fetcher);
    mocks.leavePush.mockImplementation(never);
    void signOutAccount(account('bob'), null);
    await vi.advanceTimersByTimeAsync(4900);
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(fetcher).toHaveBeenCalledWith(
      'https://catch.example/api/auth/sign-out',
      expect.objectContaining({
        credentials: 'omit',
        keepalive: true,
        headers: expect.objectContaining({ Authorization: 'Bearer bob' }),
      }),
    );
    expect(left()).toEqual(['ada']);
    expect(mocks.deleteOutbox.mock.calls).toEqual([['bob']]);
    expect(mocks.deleteDatabase.mock.calls).toEqual([['bob']]);
    expect(mocks.clearLocal).not.toHaveBeenCalled();
  });

  it('leaves although neither the browser nor the phone lets go of the reminders', async () => {
    mocks.leavePush.mockImplementation(never);
    mocks.dropPush.mockImplementation(never);
    mocks.holdReminders.mockImplementation(never);
    mocks.clearReminders.mockImplementation(never);
    void signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(6100);
    expect(mocks.serverSignOut).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(left()).toEqual([]);
  });
});

it('ends the session although the reminders cannot be stopped', async () => {
  mocks.leavePush.mockRejectedValue(new Error('No service worker'));
  mocks.holdReminders.mockRejectedValue(new Error('No bridge'));
  mocks.clearReminders.mockRejectedValue(new Error('No bridge'));
  await signOutCurrentAccount(null);
  expect(mocks.serverSignOut).toHaveBeenCalledOnce();
  expect(mocks.accounts).toEqual([]);
});

it('gives the server the time it needs when it answers', async () => {
  const order: string[] = [];
  mocks.leavePush.mockImplementation(async () => void order.push('reminders'));
  mocks.serverSignOut.mockImplementation(async () => void order.push('session'));
  mocks.clearLocal.mockImplementation(async () => void order.push('data'));
  mocks.holdReminders.mockImplementation(async () => void order.push('phone holds'));
  mocks.clearReminders.mockImplementation(async () => void order.push('phone forgets'));
  await signOutCurrentAccount(null);
  // The phone last: until then the sign-out can still be cut short.
  expect(order).toEqual(['reminders', 'phone holds', 'session', 'data', 'phone forgets']);
});

it('keeps the data of an account that signed in again and whose new session has ended', async () => {
  mocks.accounts = [];
  rememberUnfinished('ada');
  await finishSignOuts();
  expect(mocks.deleteOutbox).not.toHaveBeenCalled();
  expect(unfinishedSignOuts()).toEqual([]);
});

/** A sign-in waits for a sign-out, but not forever (`afterSignOut`). */
describe('an account that signs in again before its sign-out is through', () => {
  const newSession = expect.objectContaining({ token: 'ada-again' });

  it('keeps all of it when only the server had been asked, and ends the old session', async () => {
    mocks.serverSignOut.mockImplementation(async () => signInAgain('ada'));
    await signOutCurrentAccount(null);
    expect(mocks.serverSignOut).toHaveBeenCalledWith({
      fetchOptions: { auth: { type: 'Bearer', token: 'ada' }, keepalive: true },
    });
    expect(mocks.clearLocal).not.toHaveBeenCalled();
    expect(mocks.resumeOutbox).toHaveBeenCalled();
    expect(mocks.clearReminders).not.toHaveBeenCalled();
    expect(mocks.accounts).toEqual([newSession]);
  });

  it('keeps its session when its old data was being deleted', async () => {
    mocks.clearLocal.mockImplementation(async () => signInAgain('ada'));
    await signOutCurrentAccount(null);
    expect(mocks.clearReminders).not.toHaveBeenCalled();
    expect(mocks.accounts).toEqual([newSession]);
  });

  it('is not marked as leaving by a tab that slept before it began', async () => {
    const request = async (name: string, _: LockOptions, run: (lock: object) => unknown) => {
      if (name === 'catch-hearing:ada') signInAgain('ada');
      return run({});
    };
    vi.stubGlobal('navigator', { locks: { request } });
    await signOutCurrentAccount(null);
    vi.unstubAllGlobals();
    expect(localStorage.getItem('catch-account-removed:ada')).toBeNull();
    expect(mocks.clearLocal).not.toHaveBeenCalled();
    expect(mocks.accounts).toEqual([{ ...account('ada'), token: 'ada-again' }]);
  });

  it('is left alone when another account is in use', async () => {
    mocks.accounts = [account('ada'), account('bob')];
    vi.stubGlobal('fetch', async () => signInAgain('bob'));
    await signOutAccount(account('bob'), null);
    vi.unstubAllGlobals();
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();
    expect(mocks.clearReminders).not.toHaveBeenCalled();
    expect(mocks.accounts).toContainEqual(expect.objectContaining({ token: 'bob-again' }));
  });

  it('keeps what the device remembers when another account’s old data was being deleted', async () => {
    mocks.accounts = [account('ada'), account('bob')];
    vi.stubGlobal('fetch', async () => ({}));
    mocks.deleteDatabase.mockImplementation(async () => {
      signInAgain('bob');
      localStorage.setItem('catch-snooze:bob:unsent', 'new');
    });
    await signOutAccount(account('bob'), null);
    vi.unstubAllGlobals();
    expect(localStorage.getItem('catch-snooze:bob:unsent')).toBe('new');
    expect(mocks.clearReminders).not.toHaveBeenCalled();
    expect(mocks.accounts).toContainEqual(expect.objectContaining({ token: 'bob-again' }));
  });
});

it('tells the phone to forget the account after its data has gone', async () => {
  const order: string[] = [];
  mocks.clearLocal.mockImplementation(async () => void order.push('data'));
  mocks.clearReminders.mockImplementation(async () => void order.push('phone'));
  await signOutCurrentAccount(null);
  expect(order).toEqual(['data', 'phone']);
  expect(mocks.accounts).toEqual([]);
});

describe.each(['ada', 'bob'])('the unsent changes of %s, counted again', (id) => {
  const key = `catch-account-removed:${id}`;
  const writes = (count: number) => Array.from({ length: count }, (_, index) => `${index}`);
  let signOutAccount: typeof import('./accounts').signOutAccount;
  beforeEach(async () => {
    // Not a second after the last count, which would keep this one waiting.
    vi.resetModules();
    ({ signOutAccount } = await import('./accounts'));
    mocks.accounts = [account('ada'), account('bob')];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({})),
    );
  });
  afterEach(() => vi.unstubAllGlobals());
  const expectStays = () => {
    expect(mocks.accounts).toHaveLength(2);
    expect(localStorage.getItem(key)).toBeNull();
    for (const done of [
      mocks.leavePush,
      mocks.holdReminders,
      mocks.serverSignOut,
      fetch,
      mocks.clearLocal,
      mocks.deleteOutbox,
      mocks.deleteDatabase,
      mocks.clearWidgets,
    ])
      expect(done).not.toHaveBeenCalled();
  };

  it('keep it signed in when there are more than its user agreed to lose', async () => {
    let mark: string | null = null;
    mocks.queued.mockImplementation(async () => {
      mark = localStorage.getItem(key);
      return writes(3);
    });
    expect(await signOutAccount(account(id), 2)).toEqual({ pending: 3 });
    // No tab stores any meanwhile, and none takes that for a sign-out.
    expect(mark).toMatch(/^counting /);
    expectStays();
  });

  it('keep it signed in when they cannot be counted', async () => {
    mocks.queued.mockRejectedValue(new Error('Outbox unavailable'));
    expect(await signOutAccount(account(id), 2)).toEqual({ pending: null });
    expectStays();
  });

  it('keep it signed in when the device does not say in five seconds', async () => {
    vi.useFakeTimers();
    try {
      mocks.queued.mockReturnValue(new Promise(() => {}));
      const asked = signOutAccount(account(id), 0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await asked).toEqual({ pending: null });
    } finally {
      vi.useRealTimers();
    }
    expectStays();
  });

  it.each([2, 1, 0])('let it go when there are no more (%i)', async (count) => {
    mocks.queued.mockResolvedValue(writes(count));
    expect(await signOutAccount(account(id), 2)).toBeNull();
    expect(mocks.accounts).toHaveLength(1);
    expect(localStorage.getItem(key)).toBe('true');
  });

  it('are not counted when its user agreed to lose any number', async () => {
    expect(await signOutAccount(account(id), null)).toBeNull();
    expect(mocks.queued).not.toHaveBeenCalled();
    expect(mocks.accounts).toHaveLength(1);
  });

  it('go on when its widgets cannot be cleared', async () => {
    mocks.clearWidgets.mockRejectedValue(new Error('No bridge'));
    expect(await signOutAccount(account(id), 0)).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    expect(mocks.accounts).toHaveLength(2);
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
  });

  it('do not matter any more once it has signed in again', async () => {
    mocks.queued.mockImplementation(async () => {
      signInAgain(id);
      return writes(3);
    });
    expect(await signOutAccount(account(id), 0)).toBeNull();
    expect(mocks.accounts).toContainEqual(expect.objectContaining({ token: `${id}-again` }));
    expect(localStorage.getItem(key)).toBeNull();
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
  });
});

describe('a database that a closing tab still has open', () => {
  const inUse = () => new DOMException('In use', 'NoModificationAllowedError');
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.accounts = [account('ada')];
    mark('bob');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mocks.deleteDatabase.mockReset();
  });

  it('is deleted a moment later, without another page load', async () => {
    rememberUnfinished('bob');
    mocks.deleteDatabase.mockRejectedValueOnce(inUse()).mockRejectedValueOnce(inUse());
    const finished = finishSignOuts();
    await vi.advanceTimersByTimeAsync(99);
    expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(401);
    await finished;
    expect(mocks.deleteDatabase).toHaveBeenCalledTimes(3);
    expect(unfinishedSignOuts()).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('is left to the next page if it is never let go, and holds up no other', async () => {
    mark('cleo');
    rememberUnfinished('bob');
    rememberUnfinished('cleo');
    mocks.deleteDatabase.mockImplementation(async (id: string) => {
      if (id === 'bob') throw inUse();
    });
    void finishSignOuts();
    await vi.advanceTimersByTimeAsync(2000);
    expect(unfinishedSignOuts()).toEqual(['bob']);
    expect(console.warn).toHaveBeenCalledOnce();
    mocks.deleteDatabase.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.deleteDatabase).not.toHaveBeenCalled();
  });

  it('is not tried again when it is left for another reason', async () => {
    rememberUnfinished('bob');
    mocks.deleteDatabase.mockRejectedValue(new Error('Disk failure'));
    void finishSignOuts();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
    expect(unfinishedSignOuts()).toEqual(['bob']);
  });

  it('is kept once its account has signed in again', async () => {
    rememberUnfinished('bob');
    mocks.deleteDatabase.mockRejectedValue(inUse());
    void finishSignOuts();
    await vi.advanceTimersByTimeAsync(50);
    signInAgain('bob');
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.deleteDatabase).toHaveBeenCalledOnce();
    expect(mocks.deleteOutbox).toHaveBeenCalledOnce();
    expect(unfinishedSignOuts()).toEqual([]);
  });

  it('is kept when this tab slept while its account signed in again', async () => {
    rememberUnfinished('bob');
    mocks.deleteDatabase.mockRejectedValue(inUse());
    // As Chromium does when a tab wakes: its overdue timers run before it hears of other tabs, and what
    // those did arrives right before the browser's answer.
    const request = async (name: string, _: LockOptions, run: (lock: object) => unknown) => {
      if (name === 'catch-hearing:bob') signInAgain('bob');
      return run({});
    };
    vi.stubGlobal('navigator', { locks: { request } });
    void finishSignOuts();
    await vi.advanceTimersByTimeAsync(50);
    expect(mocks.deleteOutbox).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.deleteOutbox).toHaveBeenCalledOnce();
    expect(unfinishedSignOuts()).toEqual([]);
  });

  it('is deleted after another account signed out, which does not wait for that', async () => {
    mocks.accounts = [account('ada'), account('bob')];
    vi.stubGlobal('fetch', async () => ({}));
    mocks.deleteDatabase.mockRejectedValueOnce(inUse()).mockRejectedValueOnce(inUse());
    expect(await signOutAccount(account('bob'), null)).toBeNull();
    expect(mocks.accounts).toEqual([account('ada')]);
    expect(unfinishedSignOuts()).toEqual(['bob']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(unfinishedSignOuts()).toEqual([]);
  });
});
