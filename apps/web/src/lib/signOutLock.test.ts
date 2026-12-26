import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ listed: ['ada'] }));
vi.mock('./auth', () => ({
  getAccounts: () => mocks.listed.map((id) => ({ user: { id } })),
  removedKey: (userId: string) => `catch-account-removed:${userId}`,
}));

let lock: typeof import('./signOutLock');
const isLeaving = (userId: string) => lock.isLeaving(userId);
const isSigningOut = (userId: string) => lock.isSigningOut(userId);
const signOutSettled = (userId: string) => lock.signOutSettled(userId);
const whileSigningOut = (userId: string, leave: () => Promise<void>) =>
  lock.whileSigningOut(userId, leave);

const mark = (userId: string) => localStorage.setItem(`catch-account-removed:${userId}`, 'true');
const never = () => new Promise<never>(() => {});

type Lock = { name: string; mode: LockMode };
let held: Lock[];

/** Web Locks as far as a sign-out uses them: shared ones, and exclusive ones that do not wait. */
function useLocks() {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (
        name: string,
        { mode = 'exclusive', ifAvailable = false }: LockOptions,
        run: (lock: Lock | null) => unknown,
      ) => {
        const taken = held.some(
          (other) => other.name === name && (mode === 'exclusive' || other.mode === 'exclusive'),
        );
        if (taken && !ifAvailable) throw new Error('Nothing here waits for a lock.');
        if (taken) return run(null);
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
}

/** Another tab signs the account out, until it `finish`es or is closed. */
function signOutElsewhere(userId: string) {
  let finish = () => {};
  const leaving = whileSigningOut(userId, async () => {
    mark(userId);
    await new Promise<void>((resolve) => (finish = resolve));
    mocks.listed = mocks.listed.filter((id) => id !== userId);
  });
  return {
    finish: () => {
      finish();
      return leaving;
    },
  };
}
const closeTab = () => {
  held = [];
};

/** What `promise` came to, or `pending`. */
async function stateOf<T>(promise: Promise<T>) {
  let state: T | 'pending' = 'pending';
  void promise.then((value) => (state = value));
  await vi.advanceTimersByTimeAsync(0);
  return state;
}

beforeEach(async () => {
  // A test that ends with a sign-out still running leaves its wait behind.
  vi.resetModules();
  lock = await import('./signOutLock');
  vi.useFakeTimers();
  localStorage.clear();
  mocks.listed = ['ada'];
  held = [];
  useLocks();
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'locks');
});

describe('whether a sign-out is over', () => {
  it('waits, and keeps the mark, for as long as a tab is signing out', async () => {
    signOutElsewhere('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await stateOf(settled)).toBe('pending');
    expect(isLeaving('ada')).toBe(true);
    closeTab();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await stateOf(settled)).toBe(true);
  });

  it('drops the mark of one whose tab was closed', async () => {
    signOutElsewhere('ada');
    closeTab();
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await settled).toBe(true);
    expect(isLeaving('ada')).toBe(false);
  });

  it('keeps the mark of one that finished', async () => {
    const other = signOutElsewhere('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(3000);
    await other.finish();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await settled).toBe(false);
    expect(isLeaving('ada')).toBe(true);
  });

  it('gives a finished one time to say that the account has left', async () => {
    mark('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(500);
    // The other tab's change arrives after its lock has gone.
    mocks.listed = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(await settled).toBe(false);
    expect(isLeaving('ada')).toBe(true);
  });

  it('keeps the mark of one that begins while it looks', async () => {
    mark('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(500);
    signOutElsewhere('ada');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stateOf(settled)).toBe('pending');
    expect(isLeaving('ada')).toBe(true);
  });

  it('keeps the mark while a second tab goes on signing the account out', async () => {
    signOutElsewhere('ada');
    const [first] = held;
    signOutElsewhere('ada');
    held = held.filter((lock) => lock !== first);
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stateOf(settled)).toBe('pending');
    expect(isLeaving('ada')).toBe(true);
  });

  it('leaves another account’s sign-out alone', async () => {
    mocks.listed = ['ada', 'bob'];
    signOutElsewhere('bob');
    mark('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await settled).toBe(true);
    expect(isLeaving('ada')).toBe(false);
    expect(isLeaving('bob')).toBe(true);
  });

  it('is not taken for a sign-out itself', async () => {
    const { request } = navigator.locks;
    const seen: boolean[] = [];
    vi.spyOn(navigator.locks, 'request').mockImplementation((async (
      name: string,
      options: LockOptions,
      run: (lock: Lock | null) => unknown,
    ) =>
      request.call(navigator.locks, name, options, async (lock) => {
        seen.push(await isSigningOut('ada'));
        return run(lock as Lock | null);
      })) as typeof request);
    mark('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await settled).toBe(true);
    expect(seen).toEqual([false]);
  });
});

describe('without Web Locks', () => {
  beforeEach(() => Reflect.deleteProperty(navigator, 'locks'));

  it('gives a sign-out the time one can take, then drops it', async () => {
    void whileSigningOut('ada', async () => {
      mark('ada');
      await never();
    });
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await isSigningOut('ada')).toBe(true);
    expect(isLeaving('ada')).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await settled).toBe(true);
    expect(isLeaving('ada')).toBe(false);
  });

  it('knows at once that one finished or failed', async () => {
    await whileSigningOut('ada', async () => {
      expect(await isSigningOut('ada')).toBe(true);
    });
    expect(await isSigningOut('ada')).toBe(false);
    await expect(
      whileSigningOut('ada', async () => {
        throw new Error('No session client');
      }),
    ).rejects.toThrow('No session client');
    expect(await isSigningOut('ada')).toBe(false);
  });

  it('is not told that one is over by another tab whose own failed', async () => {
    let fail = () => {};
    const first = whileSigningOut(
      'ada',
      () => new Promise((_, reject) => (fail = () => reject(new Error('No session client')))),
    );
    await vi.advanceTimersByTimeAsync(100);
    void whileSigningOut('ada', never);
    fail();
    await expect(first).rejects.toThrow('No session client');
    expect(await isSigningOut('ada')).toBe(true);
  });

  it('does not wait after a page load for one that was cut short long ago', async () => {
    mark('ada');
    const settled = signOutSettled('ada');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await settled).toBe(true);
  });
});
