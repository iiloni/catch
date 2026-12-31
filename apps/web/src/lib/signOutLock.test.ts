import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ listed: ['ada'] }));
vi.mock('./auth', () => ({
  getAccounts: () => mocks.listed.map((id) => ({ user: { id } })),
  removedKey: (userId: string) => `catch-account-removed:${userId}`,
}));

let lock: typeof import('./signOutLock');
let waitsForSignOut: typeof import('./signInWait')['waitsForSignOut'];
let marks: typeof import('./signOutMark');
const isLeaving = (userId: string) => marks.isLeaving(userId);
const isSigningOut = (userId: string) => lock.isSigningOut(userId);
const signOutSettled = (userId: string) => lock.signOutSettled(userId);
const whileSigningOut = (
  userId: string,
  leave: (goesOn: () => Promise<boolean>) => Promise<void>,
) => lock.whileSigningOut(userId, leave);

const mark = (userId: string) => localStorage.setItem(`catch-account-removed:${userId}`, 'true');
const never = () => new Promise<never>(() => {});

type Lock = { name: string; mode: LockMode };
let held: Lock[];
let waiting: { lock: Lock; grant: () => void }[];

const isTaken = ({ name, mode }: Lock) =>
  held.some((other) => other.name === name && (mode === 'exclusive' || other.mode === 'exclusive'));

/** Gives the locks that are free to those who wait for them, in order. */
function grantNext() {
  const stillWaiting: typeof waiting = [];
  for (const next of waiting) {
    const isBehind = stillWaiting.some(({ lock }) => lock.name === next.lock.name);
    if (isBehind || isTaken(next.lock)) stillWaiting.push(next);
    else {
      held.push(next.lock);
      next.grant();
    }
  }
  waiting = stillWaiting;
}

/** Web Locks as far as signing out and in use them. */
function useLocks() {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (
        name: string,
        optionsOrRun: LockOptions | (() => unknown),
        given?: (lock: Lock | null) => unknown,
      ) => {
        const {
          mode = 'exclusive',
          ifAvailable,
          signal,
        } = given ? (optionsOrRun as LockOptions) : {};
        const run = given ?? (optionsOrRun as () => unknown);
        const lock = { name, mode };
        const isBehind = waiting.some((other) => other.lock.name === name);
        if (ifAvailable && (isTaken(lock) || isBehind)) return run(null);
        await new Promise<void>((grant, reject) => {
          const entry = { lock, grant };
          waiting.push(entry);
          signal?.addEventListener('abort', () => {
            if (!waiting.includes(entry)) return;
            waiting = waiting.filter((other) => other !== entry);
            reject(signal.reason);
            grantNext();
          });
          grantNext();
        });
        try {
          return await run(lock);
        } finally {
          held = held.filter((other) => other !== lock);
          grantNext();
        }
      },
      query: async () => ({ held: [...held], pending: waiting.map(({ lock }) => lock) }),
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
  grantNext();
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
  marks = await import('./signOutMark');
  ({ waitsForSignOut } = await import('./signInWait'));
  vi.useFakeTimers();
  localStorage.clear();
  mocks.listed = ['ada'];
  held = [];
  waiting = [];
  useLocks();
  // Fake timers do not reach the browser's own.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new DOMException('Too late', 'TimeoutError')), ms);
    return abort.signal;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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

describe.each(['with', 'without'])('signing in again %s Web Locks', (locks) => {
  beforeEach(() => {
    if (locks === 'without') Reflect.deleteProperty(navigator, 'locks');
  });
  const unmark = () => localStorage.removeItem('catch-account-removed:ada');

  it('goes ahead at once when nobody is signing the account out', async () => {
    const store = vi.fn();
    void lock.afterSignOut('ada', store);
    await vi.advanceTimersByTimeAsync(0);
    expect(store).toHaveBeenCalledOnce();
    expect(waitsForSignOut.get()).toBe(false);
  });

  it('waits for the sign-out to finish, and says so', async () => {
    let finish = () => {};
    const leaving = whileSigningOut('ada', () => {
      mark('ada');
      return new Promise<void>((resolve) => (finish = resolve));
    });
    await vi.advanceTimersByTimeAsync(0);
    const store = vi.fn();
    const signedIn = lock.afterSignOut('ada', store);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store).not.toHaveBeenCalled();
    expect(waitsForSignOut.get()).toBe(true);
    finish();
    await leaving;
    await vi.advanceTimersByTimeAsync(2000);
    await signedIn;
    expect(store).toHaveBeenCalledOnce();
    expect(waitsForSignOut.get()).toBe(false);
  });

  it('does not wait for another account’s sign-out', async () => {
    void whileSigningOut('bob', never);
    await vi.advanceTimersByTimeAsync(0);
    const store = vi.fn();
    void lock.afterSignOut('ada', store);
    await vi.advanceTimersByTimeAsync(0);
    expect(store).toHaveBeenCalledOnce();
  });

  it('stops waiting for a tab that is stuck, which then deletes nothing more', async () => {
    let thaw = () => {};
    let goesOn: boolean[] = [];
    void whileSigningOut('ada', async (ask) => {
      mark('ada');
      goesOn = [await ask()];
      await new Promise<void>((resolve) => (thaw = resolve));
      goesOn.push(await ask());
    });
    await vi.advanceTimersByTimeAsync(0);
    const store = vi.fn(unmark);
    void lock.afterSignOut('ada', store);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(store).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(store).toHaveBeenCalledOnce();
    thaw();
    await vi.advanceTimersByTimeAsync(2000);
    expect(goesOn).toEqual([true, false]);
  });
});

it('knows whether another tab signs the account out as well', async () => {
  const joined: boolean[] = [];
  const ask = async (_: unknown, isJoined: () => Promise<boolean>) =>
    void joined.push(await isJoined());
  await lock.whileSigningOut('ada', ask);
  signOutElsewhere('bob');
  await lock.whileSigningOut('ada', ask);
  signOutElsewhere('ada');
  await lock.whileSigningOut('ada', ask);
  Reflect.deleteProperty(navigator, 'locks');
  await lock.whileSigningOut('ada', ask);
  signOutElsewhere('ada');
  await vi.advanceTimersByTimeAsync(0);
  await lock.whileSigningOut('ada', ask);
  expect(joined).toEqual([false, false, true, false, true]);
});

it('gives a stuck sign-out time to hear of the sign-in that went ahead', async () => {
  let asked = never();
  let thaw = () => {};
  void whileSigningOut('ada', async (goesOn) => {
    mark('ada');
    await new Promise<void>((resolve) => (thaw = resolve));
    asked = goesOn() as Promise<never>;
  });
  await vi.advanceTimersByTimeAsync(25_000);
  thaw();
  await vi.advanceTimersByTimeAsync(500);
  // Removed by the other tab before, and only now to be seen here.
  localStorage.removeItem('catch-account-removed:ada');
  await vi.advanceTimersByTimeAsync(1000);
  expect(await asked).toBe(false);
});

it('gives what outlives a sign-out time to hear of a sign-in after it', async () => {
  let ask = never as () => Promise<boolean>;
  await whileSigningOut('ada', async (goesOn) => {
    mark('ada');
    ask = goesOn;
  });
  // Not long after, so the sign-in did not have to wait.
  await vi.advanceTimersByTimeAsync(5000);
  const asked = ask();
  await vi.advanceTimersByTimeAsync(500);
  localStorage.removeItem('catch-account-removed:ada');
  await vi.advanceTimersByTimeAsync(1000);
  expect(await asked).toBe(false);
});

describe('a tab that wakes late, and hears of a sign-in only after its overdue timers', () => {
  let asks: number;
  beforeEach(() => {
    asks = 0;
    // As Chromium does: what other tabs did arrives right before the browser's answer.
    const { request } = navigator.locks;
    vi.spyOn(navigator.locks, 'request').mockImplementation((async (
      name: string,
      options: LockOptions,
      run: (lock: unknown) => unknown,
    ) => {
      if (name === 'catch-hearing:ada') {
        asks += 1;
        await new Promise((resolve) => setTimeout(resolve, 1));
        localStorage.removeItem('catch-account-removed:ada');
      }
      return request.call(navigator.locks, name, options, run);
    }) as typeof request);
  });
  const pass = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('deletes nothing more after it slept through its wait', async () => {
    let asked = never() as Promise<boolean>;
    void whileSigningOut('ada', async (goesOn) => {
      mark('ada');
      await pass(25_000);
      asked = goesOn();
      await asked;
    });
    await vi.advanceTimersByTimeAsync(25_999);
    expect(asks).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(await stateOf(asked)).toBe(false);
  });

  it('deletes nothing more after a sleep too short to wait for', async () => {
    const goesOn: boolean[] = [];
    void whileSigningOut('ada', async (ask) => {
      await pass(25_000);
      await ask();
      mark('ada');
      await pass(500);
      goesOn.push(await ask());
    });
    await vi.advanceTimersByTimeAsync(27_000);
    expect(goesOn).toEqual([false]);
  });

  it('deletes nothing more when the sign-in had waited since before it began', async () => {
    const goesOn: boolean[] = [];
    void whileSigningOut('ada', async (ask) => {
      mark('ada');
      goesOn.push(await ask());
      expect(asks).toBe(0);
      await pass(5000);
      goesOn.push(await ask());
    });
    // Without a wait: a server that is slow to answer takes as long.
    await vi.advanceTimersByTimeAsync(5001);
    expect(goesOn).toEqual([true, false]);
  });

  it('begins no sign-out behind the sign-in before it has heard of it', async () => {
    mark('ada');
    await lock.afterSignOut('ada', () => {});
    const seen: boolean[] = [];
    void whileSigningOut('ada', async () => void seen.push(isLeaving('ada')));
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toEqual([false]);
  });

  it.each(['finished', 'stuck'])(
    'stores no session before it has heard, after a %s sign-out',
    async (end) => {
      const other = signOutElsewhere('ada');
      await vi.advanceTimersByTimeAsync(0);
      const seen: boolean[] = [];
      void lock.afterSignOut('ada', () => void seen.push(isLeaving('ada')));
      await vi.advanceTimersByTimeAsync(0);
      if (end === 'finished') void other.finish();
      await vi.advanceTimersByTimeAsync(22_000);
      expect(seen).toEqual([false]);
    },
  );
});

it('has a sign-out that begins during a sign-in wait until the new session is stored', async () => {
  const order: string[] = [];
  void lock.afterSignOut('ada', () => void order.push('in'));
  void whileSigningOut('ada', async () => void order.push('out'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(order).toEqual(['in', 'out']);
});

it('has a sign-out behind a stuck one look again once a sign-in has gone ahead', async () => {
  void whileSigningOut('ada', async () => {
    mark('ada');
    await never();
  });
  await vi.advanceTimersByTimeAsync(0);
  let storedAt = 0;
  void lock.afterSignOut('ada', () => {
    storedAt = Date.now();
  });
  await vi.advanceTimersByTimeAsync(0);
  let beganAt = 0;
  void whileSigningOut('ada', async () => {
    beganAt = Date.now();
  });
  await vi.advanceTimersByTimeAsync(25_000);
  // Long enough for the new session to be seen in the other tab.
  expect(storedAt).toBeGreaterThan(0);
  expect(beganAt - storedAt).toBeGreaterThanOrEqual(1000);
});

it('gives other tabs time to see the new session when the page leaves right after it', async () => {
  await lock.afterSignOut('ada', () => {});
  let beganAt = 0;
  const asked = Date.now();
  void whileSigningOut('ada', async () => {
    beganAt = Date.now();
  });
  await vi.advanceTimersByTimeAsync(0);
  closeTab();
  await vi.advanceTimersByTimeAsync(2000);
  expect(beganAt - asked).toBeGreaterThanOrEqual(1000);
});

it('does not call another tab’s sign-in a sign-out', async () => {
  await lock.afterSignOut('ada', () => {});
  void lock.afterSignOut('ada', () => {});
  await vi.advanceTimersByTimeAsync(500);
  expect(waitsForSignOut.get()).toBe(false);
});

it('waits only once for what it may have missed, however many steps are left', async () => {
  let took = 0;
  void whileSigningOut('ada', async (goesOn) => {
    mark('ada');
    await new Promise((resolve) => setTimeout(resolve, 25_000));
    const woke = Date.now();
    for (let step = 0; step < 9; step++) await goesOn();
    took = Date.now() - woke;
  });
  await vi.advanceTimersByTimeAsync(40_000);
  expect(took).toBe(1000);
});

it('keeps the sign-in page from loading an update over a session it has yet to store', async () => {
  const { isUpdateReloadBlocked } = await import('./useUpdateReloadBlocked');
  signOutElsewhere('ada');
  await vi.advanceTimersByTimeAsync(0);
  expect(isUpdateReloadBlocked()).toBe(false);
  void lock.afterSignOut('ada', () => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(isUpdateReloadBlocked()).toBe(true);
});
