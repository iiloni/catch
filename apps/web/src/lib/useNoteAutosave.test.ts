import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNoteAutosave } from './useNoteAutosave';

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  stored: vi.fn(),
  freeze: vi.fn(),
  finish: vi.fn(),
  locks: new Set<() => Promise<void>>(),
}));

vi.mock('./collections', () => ({ waitForWriteStored: mocks.stored }));
vi.mock('./notes', () => ({ getNote: () => ({ id: 'note' }), updateNote: mocks.update }));
vi.mock('./noteHistory', () => ({
  freezeHistory: mocks.freeze,
  finishHistorySession: mocks.finish,
}));
vi.mock('./vault', () => ({ beforeVaultLock: mocks.locks }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.locks.clear();
  mocks.update.mockReturnValue({ isPersisted: { promise: Promise.resolve() } });
  mocks.freeze.mockResolvedValue(undefined);
  mocks.finish.mockResolvedValue(undefined);
});

afterEach(() => vi.useRealTimers());

function pendingStorage() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  mocks.stored.mockReturnValue(promise);
  return { promise, resolve };
}

describe('autosave durability', () => {
  it('a repeated flush still waits for a save already reaching local storage', async () => {
    const storage = pendingStorage();
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    act(() => result.current.save([{ type: 'paragraph', content: 'Latest edit' }]));
    const first = result.current.flush();
    const repeated = result.current.flush();
    let saved = 0;
    for (const flush of [first, repeated])
      void flush.then(() => {
        saved++;
      });
    await act(async () => {
      await Promise.resolve();
    });
    expect(saved).toBe(0);
    expect(mocks.update).toHaveBeenCalledTimes(1);
    await act(async () => {
      storage.resolve();
      await Promise.all([first, repeated]);
    });
    expect(saved).toBe(2);
    unmount();
  });

  it('saves what was just typed before a reload starts to leave the page', () => {
    pendingStorage();
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    window.dispatchEvent(new Event('beforeunload'));
    expect(mocks.update).not.toHaveBeenCalled();
    const content: Parameters<typeof result.current.save>[0] = [
      { type: 'paragraph', content: 'Typed just now' },
    ];
    act(() => result.current.save(content));
    window.dispatchEvent(new Event('beforeunload'));
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith('note', { content });
    unmount();
  });

  it('vault locking waits for a debounced save before freezing history', async () => {
    const storage = pendingStorage();
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    act(() => result.current.save([{ type: 'paragraph', content: 'Sealed edit' }]));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const locking = Promise.all([...mocks.locks].map((finish) => finish()));
    await Promise.resolve();
    expect(mocks.freeze).not.toHaveBeenCalled();
    storage.resolve();
    await locking;
    expect(mocks.freeze).toHaveBeenCalledWith('note');
    unmount();
  });

  it('unmounting keeps history alive until an in-flight content save is durable', async () => {
    const storage = pendingStorage();
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    act(() => result.current.save([{ type: 'paragraph', content: 'Last edit' }]));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    unmount();
    await Promise.resolve();
    expect(mocks.finish).not.toHaveBeenCalled();
    await act(async () => {
      storage.resolve();
      await storage.promise;
    });
    expect(mocks.finish).toHaveBeenCalledWith('note');
  });
  it('reports a failed device save once, writes it again, then lets the note close', async () => {
    mocks.stored.mockImplementation(() => Promise.reject(new Error('disk full')));
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    const content = [{ type: 'paragraph', content: 'Unsaved edit' }];
    act(() => result.current.save(content));
    await expect(result.current.flush()).rejects.toThrow('disk full');
    expect(mocks.update).toHaveBeenCalledTimes(1);
    await expect(result.current.flush()).resolves.toBeUndefined();
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenLastCalledWith('note', { content });
    unmount();
  });
  it('tells a close of a save that failed while typing', async () => {
    mocks.stored.mockImplementation(() => Promise.reject(new Error('disk full')));
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    act(() => result.current.save([{ type: 'paragraph', content: 'Unsaved edit' }]));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await expect(result.current.flush()).rejects.toThrow('disk full');
    unmount();
  });
  it('refuses a close once when the save it waited for was already on its way', async () => {
    let fail = (_error: Error) => {};
    mocks.stored.mockImplementationOnce(
      () =>
        new Promise<void>((_done, reject) => {
          fail = reject;
        }),
    );
    mocks.stored.mockImplementation(() => Promise.reject(new Error('disk full')));
    const { result, unmount } = renderHook(() => useNoteAutosave('note'));
    act(() => result.current.save([{ type: 'paragraph', content: 'Unsaved edit' }]));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const closing = result.current.flush();
    fail(new Error('disk full'));
    await expect(closing).rejects.toThrow('disk full');
    await expect(result.current.flush()).resolves.toBeUndefined();
    unmount();
  });
});
