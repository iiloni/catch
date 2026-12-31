import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from './auth';

const ada: Account = { user: { id: 'ada', name: 'Ada', email: 'ada@example.com' }, token: 'a' };
const bob: Account = { user: { id: 'bob', name: '', email: 'bob@example.com' }, token: 'b' };
// URL-safe base64 of three bytes, standing in for the server's key.
const KEY = 'AQID';

const mocks = vi.hoisted(() => ({
  accounts: [] as Account[],
  save: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('./nativeReminders', () => ({ nativeReminders: { available: false } }));
vi.mock('./auth', () => ({
  getAccounts: () => mocks.accounts,
  getSignedInUser: () => mocks.accounts[0]?.user ?? null,
}));
vi.mock('./api', () => ({
  api: {
    pushKey: async () => ({ publicKey: KEY }),
    savePushSubscription: mocks.save,
    deletePushSubscription: mocks.remove,
  },
}));

import { dropPushSubscription, leavePush, syncPush } from './push';

/** A browser's push manager, holding at most one subscription as a real one does. */
function browser() {
  let made = 0;
  let current: ReturnType<typeof subscription> | null = null;
  function subscription() {
    const endpoint = `https://push.example/${++made}`;
    const self = {
      endpoint,
      options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
      toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
      unsubscribe: vi.fn(async () => {
        // A browser has one subscription, which an old object of it drops as well.
        current = null;
        return true;
      }),
    };
    return self;
  }
  const shown: { data: { userId: string }; close: () => void }[] = [];
  const pushManager = {
    getSubscription: async () => current,
    subscribe: vi.fn(async () => {
      current = subscription();
      return current;
    }),
  };
  vi.stubGlobal('navigator', {
    ...navigator,
    serviceWorker: {
      getRegistration: async () => ({ pushManager, getNotifications: async () => shown }),
    },
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted' });
  return { pushManager, shown, endpoint: () => current?.endpoint ?? null };
}

const goesOn = async () => true;
const savedFor = () => mocks.save.mock.calls.map(([, token]) => token);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.accounts = [ada, bob];
  mocks.save.mockResolvedValue({ ok: true });
  mocks.remove.mockResolvedValue({ ok: true });
});

describe('notifications for every account on the device', () => {
  it('registers the browser for each signed-in account, the one in use last', async () => {
    const { endpoint } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    expect(endpoint()).toBe('https://push.example/1');
    expect(savedFor()).toEqual(['b', 'a']);
    // An account added while notifications are on rings without being turned on itself.
    expect(localStorage.getItem('catch-push:bob')).toBe('true');
  });

  it('keeps the subscription across launches', async () => {
    const { pushManager, endpoint } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    await syncPush();
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('replaces a subscription that may still ring for someone no longer signed in', async () => {
    const { endpoint } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    // Bob's session ended without the server being told to stop.
    mocks.accounts = [ada];
    mocks.save.mockClear();
    await syncPush();
    expect(endpoint()).toBe('https://push.example/2');
    expect(savedFor()).toEqual(['a']);
  });

  it('replaces a subscription from before the device recorded whose it was', async () => {
    const { pushManager, endpoint } = browser();
    await pushManager.subscribe();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    expect(endpoint()).toBe('https://push.example/2');
  });

  it('carries on when another account cannot be saved', async () => {
    browser();
    localStorage.setItem('catch-push:ada', 'true');
    mocks.save.mockImplementation(async (_body: unknown, token: string) => {
      if (token === 'b') throw new Error('401');
      return { ok: true };
    });
    await syncPush();
    expect(savedFor()).toEqual(['b', 'a']);
    expect(localStorage.getItem('catch-push:bob')).toBeNull();
  });

  it('drops a subscription nobody signed in here turned on', async () => {
    const { pushManager, endpoint } = browser();
    await pushManager.subscribe();
    await syncPush();
    expect(endpoint()).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('takes one account off the subscription and leaves the rest ringing', async () => {
    const { endpoint } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    await leavePush(bob, goesOn);
    expect(mocks.remove).toHaveBeenCalledWith('https://push.example/1', 'b', expect.anything());
    expect(endpoint()).toBe('https://push.example/1');
    expect(localStorage.getItem('catch-push:bob')).not.toBe('true');
    // Bob is gone from the device and from the subscription, so it need not be replaced.
    mocks.accounts = [ada];
    await syncPush();
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('stays on for the accounts that remain when the one that turned it on leaves', async () => {
    const { endpoint } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    // Bob has not been saved yet, so only Ada carries the device's choice.
    await leavePush(ada, goesOn);
    mocks.accounts = [bob];
    await syncPush();
    expect(endpoint()).not.toBeNull();
    expect(savedFor()).toEqual(['b']);
  });

  it('does not save an account that signed out while the others were being saved', async () => {
    browser();
    localStorage.setItem('catch-push:ada', 'true');
    mocks.accounts = [ada, bob];
    mocks.save.mockImplementation(async () => {
      // Signed out in another tab while this launch was at work.
      mocks.accounts = [];
      return { ok: true };
    });
    await syncPush();
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it('drops the subscription when the server cannot be told an account left', async () => {
    const { endpoint } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    mocks.remove.mockRejectedValue(new Error('offline'));
    await leavePush(bob, goesOn);
    expect(endpoint()).toBeNull();
    // The account that stays subscribes again.
    mocks.accounts = [ada];
    await syncPush();
    expect(endpoint()).toBe('https://push.example/2');
  });
});

describe('an account that signs in again while a tab is stuck signing it out', () => {
  /** Bob is leaving a browser that rings for him and Ada, and shows a reminder of his. */
  async function ringing() {
    const device = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    const close = vi.fn();
    device.shown.push({ data: { userId: 'bob' }, close });
    return { ...device, close };
  }

  it.each([
    ['its reminders are taken away', 0],
    ['the server is told', 1],
    ['the browser drops the subscription', 2],
  ])('keeps its notifications from right before %s', async (_, steps) => {
    const { endpoint, close } = await ringing();
    mocks.remove.mockRejectedValue(new Error('offline'));
    let left = steps;
    await leavePush(bob, async () => left-- > 0);
    expect(close).toHaveBeenCalledTimes(steps > 0 ? 1 : 0);
    expect(mocks.remove).toHaveBeenCalledTimes(steps > 1 ? 1 : 0);
    expect(endpoint()).toBe('https://push.example/1');
  });

  it.each([true, false])(
    'has the browser drop its subscription only if the sign-out goes on (%s)',
    async (isGoingOn) => {
      const { endpoint } = await ringing();
      await dropPushSubscription(async () => isGoingOn);
      expect(endpoint()).toBe(isGoingOn ? null : 'https://push.example/1');
      expect(localStorage.getItem('catch-push-owners') === null).toBe(isGoingOn);
    },
  );
});

describe('a subscription that another tab renews during a sign-out', () => {
  const record = () => localStorage.getItem('catch-push-owners');

  /** The browser rings for Ada and Bob, who is leaving. */
  async function ringing() {
    const device = browser();
    localStorage.setItem('catch-push:ada', 'true');
    await syncPush();
    return device;
  }

  /** Another tab has seen Bob leave, and renews the subscription for Ada alone. */
  async function renew() {
    mocks.accounts = [ada];
    await syncPush();
  }

  it.each([['bob'], [undefined]])(
    'stays when it is renewed before the old one is dropped (%s)',
    async (userId) => {
      const { endpoint } = await ringing();
      await dropPushSubscription(async () => {
        await renew();
        return true;
      }, userId);
      expect(endpoint()).toBe('https://push.example/2');
      expect(record()).toContain('https://push.example/2');
    },
  );

  it('keeps its record when it is made while the old one is dropped', async () => {
    const { endpoint, pushManager } = await ringing();
    const old = await pushManager.getSubscription();
    old?.unsubscribe.mockImplementationOnce(async () => {
      // This makes a new one, for the old one rings for Bob.
      await renew();
      return true;
    });
    await dropPushSubscription(goesOn, 'bob');
    expect(endpoint()).toBe('https://push.example/2');
    expect(record()).toContain('https://push.example/2');
  });

  it('keeps its record when the browser had none before', async () => {
    const { endpoint, pushManager } = browser();
    localStorage.setItem('catch-push:ada', 'true');
    vi.spyOn(pushManager, 'getSubscription').mockImplementationOnce(async () => {
      await renew();
      return null;
    });
    await dropPushSubscription(goesOn, 'bob');
    expect(endpoint()).toBe('https://push.example/1');
    expect(record()).toContain('https://push.example/1');
  });

  it('stays when the sign-out gets its turn only after that, and the server refuses', async () => {
    const { endpoint } = await ringing();
    await renew();
    // By then the session has ended.
    mocks.remove.mockRejectedValue(new Error('401'));
    await leavePush(bob, goesOn);
    expect(endpoint()).toBe('https://push.example/2');
    expect(record()).toContain('https://push.example/2');
  });

  it('is dropped when it rings for the account that leaves too', async () => {
    const { endpoint } = await ringing();
    await dropPushSubscription(async () => {
      // Without its record, the other tab has to renew it. Bob is still listed.
      localStorage.removeItem('catch-push-owners');
      await syncPush();
      expect(endpoint()).toBe('https://push.example/2');
      return true;
    }, 'bob');
    expect(endpoint()).toBeNull();
    expect(record()).toBeNull();
  });

  it.each([['bob'], [undefined]])(
    'is dropped with its record when nobody renewed it (%s)',
    async (userId) => {
      const { endpoint } = await ringing();
      await dropPushSubscription(goesOn, userId);
      expect(endpoint()).toBeNull();
      expect(record()).toBeNull();
    },
  );

  it.each([['bob'], [undefined]])(
    'is dropped when the device has no record of whom it rings for (%s)',
    async (userId) => {
      const { endpoint } = await ringing();
      localStorage.removeItem('catch-push-owners');
      await dropPushSubscription(goesOn, userId);
      expect(endpoint()).toBeNull();
    },
  );

  it('rings for nobody whom the device had no room to record', async () => {
    browser();
    localStorage.setItem('catch-push:ada', 'true');
    await renew();
    expect(savedFor()).toEqual(['a']);
    mocks.accounts = [ada, bob];
    const { setItem } = Storage.prototype;
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === 'catch-push-owners') throw new DOMException('', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    await syncPush();
    full.mockRestore();
    // A sign-out goes by the record, so the server must never know of more accounts than it does.
    expect(savedFor()).not.toContain('b');
  });
});
