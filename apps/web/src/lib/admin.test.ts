import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAdminAccess, useAdminPage } from './admin';

const useSession = vi.hoisted(() => vi.fn());
vi.mock('./auth', () => ({ authClient: { useSession }, PROXY_SIGN_IN: 511 }));

const access = () => renderHook(() => useAdminAccess()).result.current;
const admin = { user: { role: 'admin' } };

beforeEach(() => useSession.mockReset());

it('knows an admin by the role in their session', () => {
  useSession.mockReturnValue({ data: admin, error: null });
  expect(access()).toBe(true);
  useSession.mockReturnValue({ data: { user: { role: 'user' } }, error: null });
  expect(access()).toBe(false);
});

it('keeps an admin on their page while the server turns everyone away for a restore', () => {
  // The session is asked for again whenever the tab is returned to.
  useSession.mockReturnValue({ data: admin, error: { status: 503 } });
  expect(access()).toBe(true);
  // Nor when a proxy asks for a sign-in of its own.
  useSession.mockReturnValue({ data: admin, error: { status: 511 } });
  expect(access()).toBe(true);
});

it('takes nobody for an admin whose session was never confirmed or no longer holds', () => {
  useSession.mockReturnValue({ data: null, error: { status: 503 } });
  expect(access()).toBe(false);
  useSession.mockReturnValue({ data: null, error: { status: 401 } });
  expect(access()).toBe(false);
  useSession.mockReturnValue({ data: admin, error: { status: 403 } });
  expect(access()).toBe(false);
});

describe('an admin page opened during a restore', () => {
  const refetch = vi.fn();
  const answer = (session: object) =>
    useSession.mockReturnValue({ data: null, error: null, isPending: false, refetch, ...session });
  const page = (unconfirmed: boolean) => renderHook(() => useAdminPage(unconfirmed));

  beforeEach(() => {
    refetch.mockReset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => void vi.useRealTimers());

  it('waits, asking again who this is, until the server says so', () => {
    answer({ isPending: true });
    const { result, rerender } = page(true);
    expect(result.current).toBe('open');
    for (let asked = 1; asked <= 2; asked++) {
      answer({ error: { status: 503 } });
      rerender();
      act(() => void vi.advanceTimersByTime(5_000));
      expect(refetch).toHaveBeenCalledTimes(asked);
      // The page stays as it is meanwhile.
      answer({ isPending: true });
      rerender();
      expect(result.current).toBe('open');
    }
    answer({ data: admin });
    rerender();
    expect(result.current).toBe('open');
    act(() => void vi.advanceTimersByTime(60_000));
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('closes for anyone who turns out not to be an admin', () => {
    answer({ error: { status: 503 } });
    const { result, rerender } = page(true);
    answer({ data: { user: { role: 'user' } } });
    rerender();
    expect(result.current).toBe('closed');
    answer({});
    rerender();
    expect(result.current).toBe('closed');
  });

  it('does not open, or ask over and over, when a proxy answers in the server’s place', () => {
    answer({ error: { status: 511 } });
    expect(page(true).result.current).toBe('closed');
    act(() => void vi.advanceTimersByTime(60_000));
    expect(refetch).not.toHaveBeenCalled();
  });

  it('does not open for a session that was never let through', () => {
    answer({ isPending: true });
    const { result, rerender } = page(false);
    expect(result.current).toBe('pending');
    answer({ error: { status: 503 } });
    rerender();
    expect(result.current).toBe('closed');
  });
});
