import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

vi.mock('./auth', () => ({ removedKey: (userId: string) => `catch-account-removed:${userId}` }));

const KEY = 'catch-account-removed:ada';
type Marks = typeof import('./signOutMark');
let here: Marks;
let other: Marks;
let listening: MockInstance<typeof window.addEventListener>;
let lines: Map<string, { shared: number; waiting: (() => void)[] }>;

/** Web Locks as far as `countHeld` uses them: tabs hold one together, which it then waits for. */
function useLocks() {
  lines = new Map();
  const request = async (
    name: string,
    options: LockOptions,
    run: (lock: object) => Promise<unknown>,
  ) => {
    const line = lines.get(name) ?? { shared: 0, waiting: [] };
    lines.set(name, line);
    if (options.mode === 'shared') {
      line.shared += 1;
      try {
        return await run({});
      } finally {
        line.shared -= 1;
        if (line.shared === 0) for (const go of line.waiting.splice(0)) go();
      }
    }
    if (line.shared > 0)
      await new Promise<void>((resolve, reject) => {
        line.waiting.push(resolve);
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason));
      });
    return run({});
  };
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
}

/** Has the other tab hear of a change to local storage, as this one is not told of its own. */
const tell = () => window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
const mark = () => localStorage.getItem(KEY);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function stateOf<T>(promise: Promise<T>) {
  let state: T | 'pending' = 'pending';
  void promise.then((value) => (state = value));
  await pass(0);
  return state;
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  useLocks();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new DOMException('Too late', 'TimeoutError')), ms);
    return abort.signal;
  });
  listening = vi.spyOn(window, 'addEventListener');
  vi.resetModules();
  here = await import('./signOutMark');
  vi.resetModules();
  other = await import('./signOutMark');
});
afterEach(() => {
  // Or the tabs of one test would hold the locks of the next.
  for (const [type, listener] of listening.mock.calls) window.removeEventListener(type, listener);
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'locks');
});

describe('a count of the changes that a sign-out would delete', () => {
  it('waits for the changes that another tab was storing', async () => {
    let stored = () => {};
    void other.tellWhenHeld('ada', () => new Promise((resolve) => (stored = resolve)));
    await pass(0);
    const count = vi.fn(async () => 1);
    const counting = here.countHeld('ada', 0, count);
    tell();
    await pass(500);
    expect(count).not.toHaveBeenCalled();
    stored();
    expect(await stateOf(counting)).toEqual({ pending: 1 });
    expect(mark()).toBeNull();
  });

  it('waits a second for a tab that does not answer', async () => {
    void other.tellWhenHeld('ada', async () => {});
    await pass(0);
    // Asleep: it is not told.
    const counting = here.countHeld('ada', 0, async () => 0);
    await pass(900);
    expect(await stateOf(counting)).toBe('pending');
    await pass(100);
    expect(await stateOf(counting)).toBeNull();
    expect(here.isLeaving('ada')).toBe(true);
  });

  it('has all tabs hold their changes without taking that for a sign-out', async () => {
    let answer = (_: number) => {};
    const counting = here.countHeld('ada', 1, () => new Promise((resolve) => (answer = resolve)));
    await pass(0);
    expect(other.isHeld('ada')).toBe(true);
    expect(other.isLeaving('ada')).toBe(false);
    answer(1);
    expect(await stateOf(counting)).toBeNull();
    expect(other.isLeaving('ada')).toBe(true);
  });

  it('does not begin again before the other tabs have heard that the last one is over', async () => {
    await here.countHeld('ada', 0, async () => 1);
    const count = vi.fn(async () => 1);
    const again = here.countHeld('ada', 1, count);
    await pass(900);
    expect(count).not.toHaveBeenCalled();
    await pass(100);
    expect(await stateOf(again)).toBeNull();
  });

  it('leaves a session alone that was stored in the meantime', async () => {
    let answer = (_: number) => {};
    const counting = here.countHeld('ada', 1, () => new Promise((resolve) => (answer = resolve)));
    await pass(0);
    localStorage.removeItem(KEY);
    answer(0);
    expect(await stateOf(counting)).not.toBeNull();
    expect(mark()).toBeNull();
  });

  it('signs nobody out who signed in again while this tab slept', async () => {
    const { request } = navigator.locks;
    // As Chromium does when a tab wakes: its overdue timers run before it hears of other tabs, and what
    // those did arrives right before the browser's answer.
    vi.spyOn(navigator.locks, 'request').mockImplementation((async (
      name: string,
      options: LockOptions,
      run: (lock: Lock | null) => unknown,
    ) => {
      if (name === 'catch-hearing:ada') {
        await new Promise((resolve) => setTimeout(resolve, 1));
        localStorage.removeItem(KEY);
      }
      return request.call(navigator.locks, name, options, run);
    }) as typeof request);
    const counting = here.countHeld('ada', 0, async () => {
      vi.setSystemTime(Date.now() + 60_000);
      return 0;
    });
    await pass(1001);
    expect(await stateOf(counting)).toEqual({ pending: 0 });
    expect(mark()).toBeNull();
  });

  it('does not wait for tabs without Web Locks', async () => {
    Reflect.deleteProperty(navigator, 'locks');
    expect(await stateOf(here.countHeld('ada', 0, async () => 0))).toBeNull();
    expect(here.isLeaving('ada')).toBe(true);
  });
});

it('says each time that a page stores no more, not only the first', async () => {
  const stored = vi.fn(async () => {});
  void other.tellWhenHeld('ada', stored);
  for (const times of [1, 2]) {
    await pass(2000);
    const counting = here.countHeld('ada', 0, async () => 1);
    tell();
    expect(await counting).toEqual({ pending: 1 });
    expect(stored).toHaveBeenCalledTimes(times);
    tell();
  }
});
