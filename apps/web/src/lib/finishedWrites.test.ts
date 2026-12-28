import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FinishedWrites, finishedWrites } from './finishedWrites';

const locks = new Set<string>();
const withLocks = {
  request: (name: string, _options: object, callback: () => Promise<void>) => {
    locks.add(name);
    return callback().finally(() => locks.delete(name));
  },
  query: async () => ({ held: [...locks, 'another'].map((name) => ({ name })) }),
};
const useLocks = (value: object | undefined) =>
  Object.defineProperty(navigator, 'locks', { configurable: true, value });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  locks.clear();
});
afterEach(() => {
  useLocks(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** An outbox that takes nothing out until `works`. */
function open(outbox: string) {
  const device = {
    works: false,
    leaving: false,
    removed: [] as string[],
    remove: vi.fn(async (id: string) => {
      if (!device.works) throw new DOMException('Lost', 'UnknownError');
      device.removed.push(id);
    }),
    stored: [] as string[],
    store: vi.fn(async (ids: ReadonlySet<string>) => {
      if (!device.works) throw new DOMException('Full', 'QuotaExceededError');
      device.stored.push(...ids);
    }),
    rehearse: vi.fn(async () => {
      if (!device.works) throw new DOMException('Lost', 'UnknownError');
    }),
    isSigningOut: () => device.leaving,
  };
  return { device, finished: new FinishedWrites(outbox, device) };
}

it.each([
  ['with Web Locks', withLocks],
  ['without them', undefined],
])('names what is done and still stored, in its own outbox only, %s', async (_, available) => {
  useLocks(available);
  const { device, finished } = open('mine');
  open('other');
  expect(await finished.finish('1')).toBe(false);
  await finished.finish('2');
  expect(finished.has('2')).toBe(true);
  expect(await finishedWrites('mine')).toEqual(new Set(['1', '2']));
  expect(await finishedWrites('other')).toEqual(new Set());
  expect(locks.size).toBe(available ? 2 : 0);
  device.works = true;
  expect(await finished.finish('3')).toBe(true);
  expect(device.removed).toEqual(['1', '2', '3']);
  expect(await finishedWrites('mine')).toEqual(new Set());
  expect(locks.size).toBe(0);
});

it('leaves them alone once another tab has the outbox', async () => {
  useLocks(withLocks);
  const { device, finished } = open('mine');
  await finished.finish('1');
  finished.forget();
  await vi.advanceTimersByTimeAsync(0);
  expect(await finishedWrites('mine')).toEqual(new Set());
  device.remove.mockClear();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(device.remove).not.toHaveBeenCalled();
});

it('takes one out at once, without a lock or a timer, on a device that works', async () => {
  const request = vi.fn();
  useLocks({ ...withLocks, request });
  const { device, finished } = open('mine');
  device.works = true;
  await finished.finish('1');
  expect(device.removed).toEqual(['1']);
  expect(request).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('tries again with longer waits, warns once, and stops after that', async () => {
  const { device, finished } = open('mine');
  await finished.finish('1');
  await vi.advanceTimersByTimeAsync(600_000);
  // At 1, 3, 7, 15, 31 and 63 seconds, and each minute after that.
  expect(device.remove.mock.calls.length).toBeGreaterThan(8);
  expect(device.remove.mock.calls.length).toBeLessThanOrEqual(16);
  expect(console.warn).toHaveBeenCalledOnce();
  device.works = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(device.removed).toEqual(['1']);
  expect(vi.getTimerCount()).toBe(0);
});

it('stores what waits once the device can, after what is done is out', async () => {
  const { device, finished } = open('mine');
  await finished.finish('1');
  await finished.store(['2']);
  finished.storeLater('3');
  // One that is done in the meantime is not stored again.
  await finished.finish('3');
  await finished.store(['3']);
  expect(device.store).not.toHaveBeenCalled();
  device.works = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device.removed).toEqual(['1', '3']);
  expect(device.stored).toEqual(['2']);
  expect(vi.getTimerCount()).toBe(0);
});

it('says whether one that is not done could go, which it cannot before those that are', async () => {
  const { device, finished } = open('mine');
  await finished.finish('1');
  await expect(finished.rehearse('2', async () => {})).rejects.toThrow('older');
  expect(device.rehearse).not.toHaveBeenCalled();
  device.works = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device.removed).toEqual(['1']);
  const then = vi.fn(async () => {});
  await finished.rehearse('2', then);
  expect(then).toHaveBeenCalledOnce();
  device.works = false;
  await expect(finished.rehearse('2', then)).rejects.toThrow('Lost');
  expect(then).toHaveBeenCalledOnce();
  expect(device.removed).toEqual(['1']);
});

it('has its timer change nothing while the account is signing out, and goes on if it stays', async () => {
  const { device, finished } = open('mine');
  await finished.finish('1');
  await finished.store(['2']);
  device.leaving = true;
  device.works = true;
  device.remove.mockClear();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(device.remove).not.toHaveBeenCalled();
  expect(device.store).not.toHaveBeenCalled();
  device.leaving = false;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(device.removed).toEqual(['1']);
  expect(device.stored).toEqual(['2']);
});

it('waits a second at first, however many could not be taken out by then', async () => {
  const { device, finished } = open('mine');
  for (const id of ['1', '2', '3', '4', '5']) await finished.finish(id);
  device.works = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(device.removed).toEqual(['1', '2', '3', '4', '5']);
});

it('takes out together what is never sent, before anything newer, and one by one if that fails', async () => {
  const { device, finished } = open('mine');
  device.works = true;
  const order: string[] = [];
  const together = finished.finishTogether(['1', '2'], async () => void order.push('together'));
  await finished.clear().then(() => order.push('newer'));
  await together;
  expect(order).toEqual(['together', 'newer']);
  expect(device.remove).not.toHaveBeenCalled();
  await finished.finishTogether(['3', '4'], () => Promise.reject(new Error('Lost')));
  expect(device.removed).toEqual(['3', '4']);
});

it('has one timer at a time', async () => {
  const { device, finished } = open('mine');
  await finished.finish('1');
  await finished.finish('2');
  finished.storeLater('3');
  expect(vi.getTimerCount()).toBe(1);
  device.works = true;
  await finished.clear();
  expect(vi.getTimerCount()).toBe(0);
});
