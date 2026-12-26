import { renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAdminAccess } from './admin';

const useSession = vi.hoisted(() => vi.fn());
vi.mock('./auth', () => ({ authClient: { useSession } }));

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
});

it('takes nobody for an admin whose session was never confirmed or no longer holds', () => {
  useSession.mockReturnValue({ data: null, error: { status: 503 } });
  expect(access()).toBe(false);
  useSession.mockReturnValue({ data: null, error: { status: 401 } });
  expect(access()).toBe(false);
  useSession.mockReturnValue({ data: admin, error: { status: 403 } });
  expect(access()).toBe(false);
});
