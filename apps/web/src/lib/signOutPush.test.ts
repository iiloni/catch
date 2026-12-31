import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Signing out and notifications together: `accounts.ts` over the real `push.ts`. */

type SuccessContext = { response: Response; request: { url: string }; data: unknown };
const mocks = vi.hoisted(() => ({
  success: undefined as ((context: SuccessContext) => Promise<void>) | undefined,
  serverSignOut: vi.fn(async (): Promise<unknown> => ({})),
  save: vi.fn(async (_body: unknown, _token: string): Promise<unknown> => ({ ok: true })),
  remove: vi.fn(async (): Promise<unknown> => ({ ok: true })),
  clearLocal: vi.fn(async (): Promise<void> => {}),
  resumeOutbox: vi.fn(async (): Promise<void> => {}),
  /** The Android app, and what the phone keeps for it, as `ReminderAlarms.java` does. */
  phone: {
    available: false,
    enabled: false,
    permission: 'granted' as 'granted' | 'prompt' | 'denied',
    /** Whose reminders it has, and whether it holds them back. */
    accounts: {} as Record<string, { held: boolean }>,
    /** Whether it still knows what has rung. */
    rung: false,
    asked: 0,
  },
}));
vi.mock('@capacitor/core', () => {
  const { phone } = mocks;
  const status = async () => ({ enabled: phone.enabled, permission: phone.permission });
  return {
    Capacitor: {
      isNativePlatform: () => phone.available,
      getPlatform: () => (phone.available ? 'android' : 'web'),
    },
    registerPlugin: () => ({
      status,
      enable: async () => {
        if (phone.permission === 'prompt') phone.asked++;
        phone.enabled = phone.permission === 'granted';
        return status();
      },
      disable: async () => {
        phone.enabled = false;
        return status();
      },
      sync: async ({ account }: { account: string }) => {
        phone.accounts[account] = { held: false };
      },
      hold: async ({ account }: { account: string }) => {
        const entry = phone.accounts[account];
        if (entry) entry.held = true;
      },
      release: async ({ account }: { account: string }) => {
        const entry = phone.accounts[account];
        if (entry) entry.held = false;
      },
      resume: async () => {
        phone.enabled = true;
      },
      clear: async ({ account, returning }: { account?: string; returning?: boolean }) => {
        if (account) delete phone.accounts[account];
        else phone.accounts = {};
        if (Object.keys(phone.accounts).length > 0) return;
        phone.enabled = false;
        if (!returning) phone.rung = false;
      },
      configure: async () => {},
      pendingSnoozes: async () => ({ snoozes: [] }),
    }),
  };
});
vi.mock('@capacitor/app', () => ({ App: { addListener: async () => ({ remove() {} }) } }));
vi.mock('./clock', () => ({ setSystemHour12: () => {} }));
vi.mock('./reminders', () => ({}));
vi.mock('./snooze', () => ({ snoozeMinutes: () => 30, onSnoozeChange: () => () => {} }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'http://server' }));
vi.mock('better-auth/react', () => ({
  createAuthClient: (options: {
    fetchOptions: { onSuccess: (context: SuccessContext) => Promise<void> };
  }) => {
    mocks.success = options.fetchOptions.onSuccess;
    return { signOut: mocks.serverSignOut };
  },
}));
vi.mock('./api', () => ({
  api: {
    pushKey: async () => ({ publicKey: 'AQID' }),
    savePushSubscription: mocks.save,
    deletePushSubscription: mocks.remove,
  },
}));
vi.mock('./collections', () => ({
  clearLocalData: mocks.clearLocal,
  resumeOutbox: mocks.resumeOutbox,
  watchReminderAlarms: (listener: (alarms: unknown[]) => void) => {
    listener([]);
    return () => {};
  },
}));
vi.mock('./localStore', () => ({
  deleteLocalDatabase: async () => {},
  deleteOutbox: () => {},
  isInUse: () => false,
  queuedWriteIds: async () => [],
}));
vi.mock('./historyStorage', () => ({ deleteHistoryStorage: async () => {} }));
vi.mock('./attachmentFiles', () => ({ deleteAttachmentFiles: async () => {} }));
vi.mock('./shareInbox', () => ({ clearIncomingShares: async () => {} }));
vi.mock('./vaultKeyStore', () => ({ forgetVault: async () => {} }));
vi.mock('./nativeWidgets', () => ({ nativeWidgets: { clear: async () => {} } }));
vi.mock('./imports', () => ({ forgetImport: () => {} }));
vi.mock('./syncStatus', () => ({
  getPendingWriteIds: () => [],
  subscribeToSyncStatus: () => () => {},
}));
vi.mock('./linkCapture', () => ({ linkCaptureOpen: {} }));

const ada = { id: 'ada', name: 'Ada', email: 'ada@example.com' };
const bob = { id: 'bob', name: 'Bob', email: 'bob@example.com' };
const never = () => new Promise<never>(() => {});

type Tab = {
  auth: typeof import('./auth');
  accounts: typeof import('./accounts');
  push: typeof import('./push');
  native: typeof import('./nativeReminders');
};
let tab: Tab;
let stops: (() => void)[] = [];
let held: { name: string; mode: LockMode }[] = [];
let subscribed: string | null;
const subscribe = vi.fn();

async function load() {
  vi.resetModules();
  tab = {
    auth: await import('./auth'),
    accounts: await import('./accounts'),
    push: await import('./push'),
    native: await import('./nativeReminders'),
  };
  return tab;
}

/** Starts the app as the shell does, and gives it time to settle. */
async function start() {
  const { accounts, push, native } = await load();
  stops.push(native.watchNativeReminders(), accounts.followAccountChanges());
  void push.syncPush();
  await vi.advanceTimersByTimeAsync(5000);
}

/** Every tab is gone: nothing they waited for happens, and the browser frees their locks. */
function closeTabs() {
  for (const stop of stops) stop();
  stops = [];
  vi.clearAllTimers();
  held = [];
  mocks.serverSignOut.mockImplementation(async () => ({}));
  mocks.remove.mockImplementation(async () => ({ ok: true }));
  mocks.clearLocal.mockImplementation(async () => {});
}

async function signIn(user: typeof ada) {
  await load();
  const stored = mocks.success?.({
    response: new Response(null, { headers: { 'set-auth-token': `${user.id}-token` } }),
    request: { url: 'http://server/api/auth/sign-in/email' },
    data: { user },
  });
  // It can wait for a sign-out first, and the page that follows frees the account's lock.
  await vi.advanceTimersByTimeAsync(2000);
  await stored;
}

/** Signs out, and closes the tab while the server has yet to end the session. */
async function cutSignOutShort() {
  mocks.serverSignOut.mockClear();
  mocks.serverSignOut.mockImplementation(never);
  void tab.accounts.signOutCurrentAccount(null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.serverSignOut).toHaveBeenCalledOnce();
  closeTabs();
}

const savedFor = () => mocks.save.mock.calls.map(([, token]) => token);
const listed = () => tab.auth.getAccounts().map(({ user }) => user.id);
const accountOf = (id: string) => {
  const account = tab.auth.getAccounts().find(({ user }) => user.id === id);
  if (!account) throw new Error(`${id} is not listed`);
  return account;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  closeTabs();
  Object.assign(mocks.phone, {
    available: false,
    enabled: false,
    permission: 'granted',
    accounts: {},
    rung: false,
    asked: 0,
  });
  // jsdom reports the page load that follows a sign-out, which it cannot make.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  subscribed = null;
  let made = 0;
  subscribe.mockImplementation(async () => {
    subscribed = `https://push.example/${++made}`;
  });
  const current = () => {
    const endpoint = subscribed;
    return endpoint
      ? {
          endpoint,
          options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
          toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
          unsubscribe: async () => {
            subscribed = null;
            return true;
          },
        }
      : null;
  };
  const pushManager = {
    getSubscription: async () => current(),
    subscribe: async () => {
      await subscribe();
      return current();
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager }) },
  });
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      // Nothing here waits for a lock; what counts is which are held.
      request: async (name: string, ...rest: unknown[]) => {
        const run = rest.at(-1) as (lock: unknown) => unknown;
        const { mode = 'exclusive', ifAvailable = false } =
          rest.length > 1 ? (rest[0] as LockOptions) : {};
        if (ifAvailable && held.some((other) => other.name === name)) return run(null);
        const lock = { name, mode };
        held.push(lock);
        try {
          return await run(lock);
        } finally {
          held = held.filter((other) => other !== lock);
        }
      },
      query: async () => ({ held: [...held], pending: [] }),
    },
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted' });
});
afterEach(() => {
  closeTabs();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  Reflect.deleteProperty(navigator, 'locks');
});

/** Ada signed in with notifications on, in an app that is running. */
async function ringing() {
  await signIn(ada);
  localStorage.setItem('catch-push:ada', 'true');
  await start();
  expect(subscribed).not.toBeNull();
  mocks.save.mockClear();
}

describe('notifications after a sign-out that was cut short', () => {
  it.each([
    ['telling the server to stop them', () => mocks.remove.mockImplementation(never), 1000],
    ['ending the session', () => mocks.serverSignOut.mockImplementation(never), 1000],
    [
      'ending the session, with the server never told',
      () => {
        mocks.remove.mockRejectedValueOnce(new Error('offline'));
        mocks.serverSignOut.mockImplementation(never);
      },
      1000,
    ],
    [
      'deleting the data, after giving up on the server',
      () => {
        mocks.remove.mockImplementation(never);
        mocks.serverSignOut.mockImplementation(never);
        mocks.clearLocal.mockImplementation(never);
      },
      8000,
    ],
  ])('are on again at the next start, when closed while %s', async (_, hang, ms) => {
    await ringing();
    hang();
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(ms);
    closeTabs();
    await start();
    expect(listed()).toEqual(['ada']);
    expect(subscribed).not.toBeNull();
    expect(savedFor()).toEqual(['ada-token']);
    // And stay on at the one after.
    closeTabs();
    await start();
    expect(subscribed).not.toBeNull();
  });

  it('are on again when a second sign-out is cut short before they came back', async () => {
    await ringing();
    await cutSignOutShort();
    await load();
    await cutSignOutShort();
    await start();
    expect(subscribed).not.toBeNull();
    expect(savedFor()).toEqual(['ada-token']);
  });

  it('are on again in a tab that stayed open', async () => {
    await ringing();
    // A second tab signs the account out, and gets as far as deleting its data.
    await load();
    mocks.serverSignOut.mockImplementation(never);
    mocks.clearLocal.mockImplementation(never);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.advanceTimersByTimeAsync(9000);
    expect(mocks.save).not.toHaveBeenCalled();
    // It closes, and the browser frees its lock.
    held = [];
    await vi.advanceTimersByTimeAsync(5000);
    expect(savedFor()).toEqual(['ada-token']);
  });

  it('are on again after a sign-out that failed', async () => {
    await ringing();
    vi.spyOn(tab.auth.authClient, 'signOut').mockImplementation(() => {
      throw new Error('No session client');
    });
    await expect(tab.accounts.signOutCurrentAccount(null)).rejects.toThrow('No session client');
    await vi.advanceTimersByTimeAsync(5000);
    expect(listed()).toEqual(['ada']);
    expect(savedFor()).toEqual(['ada-token']);
  });

  it('stay off for an account added since, when the one cut short is signed out', async () => {
    await ringing();
    await cutSignOutShort();
    await signIn(bob);
    await start();
    vi.stubGlobal('fetch', async () => new Response('{}'));
    void tab.accounts.signOutAccount(accountOf('ada'), null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(listed()).toEqual(['bob']);
    closeTabs();
    await start();
    expect(localStorage.getItem('catch-push:ada')).toBeNull();
    expect(localStorage.getItem('catch-push:bob')).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('do not come back when a second tab signs the account out as well', async () => {
    await ringing();
    const end = Promise.withResolvers<object>();
    mocks.serverSignOut.mockImplementation(() => end.promise);
    const first = tab.accounts.signOutCurrentAccount(0);
    await vi.advanceTimersByTimeAsync(100);
    await load();
    // This must not take the mark for one that was left behind, and count under it.
    const second = tab.accounts.signOutCurrentAccount(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(localStorage.getItem('catch-account-removed:ada')).toBe('true');
    end.resolve({});
    await vi.advanceTimersByTimeAsync(3000);
    expect([await first, await second]).toEqual([null, null]);
    expect(listed()).toEqual([]);
    expect(localStorage.getItem('catch-push:ada')).toBeNull();
  });

  it('stay off where they were off', async () => {
    await signIn(ada);
    await start();
    await cutSignOutShort();
    await start();
    expect(subscribe).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('are on again for every account, those that never left included', async () => {
    await signIn(bob);
    await ringing();
    mocks.remove.mockRejectedValueOnce(new Error('offline'));
    await cutSignOutShort();
    await start();
    expect(subscribed).not.toBeNull();
    expect(new Set(savedFor())).toEqual(new Set(['ada-token', 'bob-token']));
  });

  it('are on again for an account that was not the one in use', async () => {
    await signIn(bob);
    await ringing();
    vi.stubGlobal('fetch', never);
    void tab.accounts.signOutAccount(accountOf('bob'), null);
    await vi.advanceTimersByTimeAsync(1000);
    closeTabs();
    await start();
    expect(savedFor()).toContain('bob-token');
    expect(localStorage.getItem('catch-push:bob')).toBe('true');
  });

  it('stay off when they were turned off before the account came back', async () => {
    await ringing();
    await cutSignOutShort();
    await load();
    await tab.push.disablePush();
    await start();
    expect(subscribed).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

it('leaves notifications off when they are turned off while the app starts', async () => {
  await ringing();
  let saved = () => {};
  mocks.save.mockReturnValueOnce(new Promise<void>((resolve) => (saved = resolve)));
  // Not saved for Ada yet, as after a restart that found another account's choice.
  localStorage.removeItem('catch-push:ada');
  localStorage.setItem('catch-push:bob', 'true');
  await signIn(bob);
  void tab.push.syncPush();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.save).toHaveBeenCalledOnce();
  void tab.push.disablePush();
  saved();
  await vi.advanceTimersByTimeAsync(1000);
  expect(localStorage.getItem('catch-push:ada')).toBeNull();
  expect(localStorage.getItem('catch-push:bob')).toBeNull();
});

describe('storing changes after a sign-out that was cut short', () => {
  const marked = (id: string) => localStorage.getItem(`catch-account-removed:${id}`) === 'true';

  it('is possible again in a tab that stayed open, with notifications off', async () => {
    await signIn(ada);
    await start();
    await load();
    mocks.serverSignOut.mockImplementation(never);
    mocks.clearLocal.mockImplementation(never);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.advanceTimersByTimeAsync(9000);
    expect(marked('ada')).toBe(true);
    expect(mocks.resumeOutbox).not.toHaveBeenCalled();
    held = [];
    await vi.advanceTimersByTimeAsync(5000);
    expect(marked('ada')).toBe(false);
    // The sign-out can have deleted what this tab has queued.
    expect(mocks.resumeOutbox).toHaveBeenCalledOnce();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('is possible again at the next start', async () => {
    await signIn(ada);
    await cutSignOutShort();
    expect(marked('ada')).toBe(true);
    await start();
    expect(marked('ada')).toBe(false);
  });

  it('is not while another tab signs out, also for a page that opens meanwhile', async () => {
    await signIn(ada);
    mocks.serverSignOut.mockImplementation(never);
    mocks.clearLocal.mockImplementation(never);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(1000);
    await start();
    expect(marked('ada')).toBe(true);
  });

  it('is not once the sign-out has finished', async () => {
    await signIn(ada);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(8000);
    expect(listed()).toEqual([]);
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(marked('ada')).toBe(true);
    expect(mocks.resumeOutbox).not.toHaveBeenCalled();
  });

  it('is possible again after a sign-out that failed', async () => {
    await signIn(ada);
    vi.spyOn(tab.auth.authClient, 'signOut').mockImplementation(() => {
      throw new Error('No session client');
    });
    await expect(tab.accounts.signOutCurrentAccount(null)).rejects.toThrow('No session client');
    await vi.advanceTimersByTimeAsync(5000);
    expect(marked('ada')).toBe(false);
  });
});

describe('notifications while another tab signs an account out', () => {
  it.each([[[ada]], [[bob, ada]]])('are not turned back on for it', async (users) => {
    if (users.length > 1) await signIn(bob);
    await ringing();
    mocks.serverSignOut.mockImplementation(never);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(1000);
    // Another tab opens, on the same account.
    const { push, accounts } = await load();
    stops.push(accounts.followAccountChanges());
    void push.syncPush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(savedFor()).not.toContain('ada-token');
    expect(localStorage.getItem('catch-push:ada')).not.toBe('true');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listed()).toEqual(users.length > 1 ? ['bob'] : []);
    expect(savedFor()).not.toContain('ada-token');
    expect(localStorage.getItem('catch-push:ada')).toBeNull();
  });
});

describe('notifications turned on after signing in again, with a tab stuck in the sign-out', () => {
  /**
   * `goOn` ends what the stuck tab's notifications wait for, once its sign-out has been called off and
   * the new session has turned them on. The sign-out waited for them for six seconds only.
   */
  async function turnOnBefore(goOn: () => void) {
    const awake = Promise.withResolvers<void>();
    mocks.clearLocal.mockImplementationOnce(() => awake.promise);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(25_000);
    await signIn(ada);
    awake.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    await tab.push.enablePush();
    expect(savedFor()).toEqual(['ada-token']);
    const endpoint = subscribed;
    goOn();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(subscribed).toBe(endpoint);
    expect(localStorage.getItem('catch-push-owners')).toContain('ada');
  }
  beforeEach(async () => {
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: async () => 'granted',
    });
    await signIn(ada);
    await start();
  });

  it('stay on when it had yet to get its turn', async () => {
    const turn = Promise.withResolvers<void>();
    const { request } = navigator.locks;
    let isWaiting = false;
    vi.spyOn(navigator.locks, 'request').mockImplementation(async (name: string, ...rest) => {
      // Only the first: another tab has it, and the new session comes before this one.
      if (name === 'catch-push' && !isWaiting) {
        isWaiting = true;
        await turn.promise;
      }
      return Reflect.apply(request, navigator.locks, [name, ...rest]);
    });
    await turnOnBefore(turn.resolve);
    expect(isWaiting).toBe(true);
  });

  it('stay on when it had yet to have the browser drop its subscription', async () => {
    const worker = await navigator.serviceWorker.getRegistration();
    const found = Promise.withResolvers<typeof worker>();
    const getSubscription = () => Promise.reject(new Error('The browser does not say'));
    const find = vi
      .spyOn(navigator.serviceWorker, 'getRegistration')
      // The account cannot be taken off.
      .mockResolvedValueOnce({ pushManager: { getSubscription } } as never)
      .mockReturnValueOnce(found.promise);
    await turnOnBefore(() => found.resolve(worker));
    expect(find.mock.calls.length).toBeGreaterThan(2);
  });
});

describe('notifications that another tab renews while an account signs out', () => {
  /** Bob signs out in this tab, whose turn to change the notifications comes only with `turn`. */
  async function leaveWaiting() {
    await signIn(bob);
    await ringing();
    mocks.remove.mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', async () => new Response('{}'));
    const turn = Promise.withResolvers<void>();
    const { request } = navigator.locks;
    let isWaiting = false;
    vi.spyOn(navigator.locks, 'request').mockImplementation(async (name: string, ...rest) => {
      if (name === 'catch-push' && !isWaiting) {
        isWaiting = true;
        await turn.promise;
      }
      return Reflect.apply(request, navigator.locks, [name, ...rest]);
    });
    void tab.accounts.signOutAccount(accountOf('bob'), null);
    await vi.advanceTimersByTimeAsync(4000);
    expect(isWaiting).toBe(true);
    return turn;
  }

  it('stay on for the account that stays when that turn comes after it', async () => {
    const turn = await leaveWaiting();
    await vi.advanceTimersByTimeAsync(4000);
    expect(listed()).toEqual(['ada']);
    const { push } = await load();
    await push.syncPush();
    const endpoint = subscribed;
    expect(endpoint).not.toBeNull();
    turn.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.remove).toHaveBeenCalledOnce();
    expect(subscribed).toBe(endpoint);
    expect(localStorage.getItem('catch-push-owners')).toContain(endpoint);
  });

  it('are dropped when they ring for the account that leaves too', async () => {
    await leaveWaiting();
    const { push } = await load();
    const worker = await navigator.serviceWorker.getRegistration();
    const old = await worker?.pushManager.getSubscription();
    let renewed: string | null = null;
    // The sign-out gives up on its turn, and finds the subscription right before it is renewed.
    vi.spyOn(navigator.serviceWorker, 'getRegistration').mockImplementationOnce(async () => {
      localStorage.removeItem('catch-push-owners');
      await push.syncPush();
      renewed = subscribed;
      return { pushManager: { getSubscription: async () => old } } as never;
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(renewed).not.toBeNull();
    expect(renewed).not.toBe(old?.endpoint);
    expect(subscribed).toBeNull();
  });
});

it('stops notifications in five seconds when the server does not answer', async () => {
  await ringing();
  mocks.remove.mockImplementation(never);
  mocks.serverSignOut.mockImplementation(never);
  void tab.accounts.signOutCurrentAccount(null);
  await vi.advanceTimersByTimeAsync(4900);
  expect(subscribed).not.toBeNull();
  await vi.advanceTimersByTimeAsync(200);
  expect(subscribed).toBeNull();
  expect(listed()).toEqual([]);
});

describe('notifications after a sign-out that finished', () => {
  it.each([
    ['answers', () => {}],
    ['is offline', () => mocks.remove.mockRejectedValueOnce(new Error('offline'))],
    ['never answers', () => mocks.remove.mockImplementation(never)],
  ])('are off when the account signs in again, when the server %s', async (_, server) => {
    await ringing();
    server();
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(8000);
    expect(listed()).toEqual([]);
    expect(localStorage.getItem('catch-push:ada')).toBeNull();
    closeTabs();
    await signIn(ada);
    await start();
    expect(subscribed).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('do not save an account that leaves as another tab looks whether it is leaving', async () => {
    await ringing();
    const { query } = navigator.locks;
    vi.spyOn(navigator.locks, 'query').mockImplementationOnce(async () => {
      tab.auth.forgetAccount('ada');
      return query.call(navigator.locks);
    });
    await tab.push.syncPush();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('are off when the server took the account just before it left', async () => {
    await ringing();
    let saved = () => {};
    mocks.save.mockReturnValueOnce(new Promise<void>((resolve) => (saved = resolve)));
    void tab.push.syncPush();
    await vi.advanceTimersByTimeAsync(0);
    void tab.accounts.signOutCurrentAccount(null);
    await vi.advanceTimersByTimeAsync(8000);
    expect(listed()).toEqual([]);
    saved();
    await vi.advanceTimersByTimeAsync(0);
    expect(localStorage.getItem('catch-push:ada')).toBeNull();
  });
});

describe('reminders on the phone', () => {
  const { phone } = mocks;
  /** Whose reminders the phone rings. */
  const ringing = () =>
    phone.enabled && phone.permission === 'granted'
      ? Object.keys(phone.accounts).filter((id) => !phone.accounts[id]?.held)
      : [];
  /** Signs these in one after the other, the last one in use. */
  async function phoneWith(on: boolean, ...users: (typeof ada)[]) {
    Object.assign(phone, { available: true, enabled: on, rung: true });
    for (const user of users) {
      closeTabs();
      await signIn(user);
      await start();
    }
  }
  /** Signs Bob out while Ada is in use, and closes the app midway. */
  async function cutBobShort() {
    vi.stubGlobal('fetch', never);
    void tab.accounts.signOutAccount(accountOf('bob'), null);
    await vi.advanceTimersByTimeAsync(1000);
    closeTabs();
  }
  /** The session ended, and "Sign in" was tapped, which leaves for the sign-in page. */
  async function leaveToSignIn() {
    tab.accounts.signInAgain();
    await vi.advanceTimersByTimeAsync(1000);
    closeTabs();
  }

  describe('after a sign-out that was cut short', () => {
    it('are on again, and only once the app is back', async () => {
      await phoneWith(true, ada);
      await cutSignOutShort();
      expect(ringing()).toEqual([]);
      await start();
      expect(ringing()).toEqual(['ada']);
      // Or what rang today would ring again.
      expect(phone.rung).toBe(true);
    });

    it('stay off where they were off', async () => {
      await phoneWith(false, ada);
      await cutSignOutShort();
      await start();
      expect(phone.enabled).toBe(false);
    });

    it('stay off when they were turned off since', async () => {
      await phoneWith(true, ada);
      await cutSignOutShort();
      await load();
      await tab.push.disablePush();
      await start();
      expect(phone.enabled).toBe(false);
    });

    it('are on again for an account that is not in use, without opening it', async () => {
      await phoneWith(true, bob, ada);
      expect(ringing()).toEqual(['bob', 'ada']);
      await cutBobShort();
      expect(ringing()).toEqual(['ada']);
      await start();
      expect(ringing()).toEqual(['bob', 'ada']);
    });

    it('are not held back for good when the app closes before it has given them back', async () => {
      await phoneWith(false, bob, ada);
      await cutBobShort();
      // The next start got as far as taking the mark off.
      localStorage.removeItem('catch-account-removed:bob');
      await start();
      expect(phone.accounts.bob).toEqual({ held: false });
    });

    it('can be turned on again for an account that is not in use', async () => {
      await phoneWith(false, bob, ada);
      await cutBobShort();
      await start();
      expect(phone.enabled).toBe(false);
      await tab.push.enablePush();
      expect(ringing()).toEqual(['bob', 'ada']);
    });

    it.each(['prompt', 'denied'] as const)(
      'are as they were when the phone blocks them (%s), without asking',
      async (permission) => {
        await phoneWith(true, ada);
        phone.permission = permission;
        await cutSignOutShort();
        await start();
        expect(phone.asked).toBe(0);
        // Allowed again in the phone's settings.
        phone.permission = 'granted';
        expect(ringing()).toEqual(['ada']);
      },
    );
  });

  describe('after signing in again', () => {
    it.each(['granted', 'prompt', 'denied'] as const)(
      'are as they were for the only account (%s)',
      async (permission) => {
        await phoneWith(true, ada);
        phone.permission = permission;
        await leaveToSignIn();
        expect(listed()).toEqual([]);
        expect(phone).toMatchObject({ enabled: false, accounts: {} });
        await signIn(ada);
        await start();
        expect(phone.asked).toBe(0);
        phone.permission = 'granted';
        expect(ringing()).toEqual(['ada']);
        // Or what rang today would ring again.
        expect(phone.rung).toBe(true);
      },
    );

    it('leaves for the sign-in page although the phone does not answer', async () => {
      await phoneWith(true, ada);
      vi.spyOn(tab.native.nativeReminders, 'wanted').mockImplementation(never);
      await leaveToSignIn();
      expect(listed()).toEqual([]);
    });

    it('are on again for one of several accounts', async () => {
      await phoneWith(true, bob, ada);
      await leaveToSignIn();
      expect(ringing()).toEqual(['bob']);
      await signIn(ada);
      await start();
      expect(ringing()).toEqual(['bob', 'ada']);
    });

    it('stay off where they were off', async () => {
      await phoneWith(false, ada);
      await leaveToSignIn();
      await signIn(ada);
      await start();
      expect(phone.enabled).toBe(false);
    });

    it('are off for another person, and stay so when the first one comes back', async () => {
      await phoneWith(true, ada);
      await leaveToSignIn();
      await signIn(bob);
      await start();
      expect(phone.enabled).toBe(false);
      closeTabs();
      await signIn(ada);
      await start();
      expect(phone.enabled).toBe(false);
    });

    it('stay off when another account turned them off meanwhile', async () => {
      await phoneWith(true, bob, ada);
      await leaveToSignIn();
      await start();
      await tab.push.disablePush();
      closeTabs();
      await signIn(ada);
      await start();
      expect(phone.enabled).toBe(false);
    });
  });

  describe('after a sign-out that finished', () => {
    it('are off, also when the account signs in again', async () => {
      await phoneWith(true, ada);
      await tab.accounts.signOutCurrentAccount(null);
      expect(phone).toMatchObject({ enabled: false, accounts: {}, rung: false });
      closeTabs();
      await signIn(ada);
      await start();
      expect(phone.enabled).toBe(false);
    });

    it('are gone for that account alone', async () => {
      await phoneWith(true, bob, ada);
      vi.stubGlobal('fetch', async () => new Response('{}'));
      await tab.accounts.signOutAccount(accountOf('bob'), null);
      expect(Object.keys(phone.accounts)).toEqual(['ada']);
      expect(ringing()).toEqual(['ada']);
      closeTabs();
      await start();
      expect(ringing()).toEqual(['ada']);
    });
  });
});
