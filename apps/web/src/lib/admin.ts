import { userRoleSchema } from '@catch/shared';
import { useEffect } from 'react';
import { z } from 'zod';
import { authClient, PROXY_SIGN_IN } from './auth';

const adminSessionUserSchema = z.object({ role: userRoleSchema });

export function hasAdminRole(user: unknown) {
  const parsed = adminSessionUserSchema.safeParse(user);
  return parsed.success && parsed.data.role === 'admin';
}

/**
 * Whether this session is an admin's, as far as the server has said. It answers 503 to everyone
 * during a restore, which takes the role from nobody: the admin who asked for the restore is
 * waiting on its page, and returning to the tab asks for the session again. Nor does a proxy that
 * asks for a sign-in of its own.
 */
export function useAdminAccess() {
  const { data, error } = authClient.useSession();
  const saysNothing = !error || error.status === 503 || error.status === PROXY_SIGN_IN;
  return saysNothing && hasAdminRole(data?.user);
}

const ASK_AGAIN_MS = 2000;

/**
 * Whether an admin page shows. One opened during a restore is let through `unconfirmed`, since the
 * server tells nobody who they are until it is done. The server still refuses what only an admin
 * may do, and the page closes once this session turns out not to be an admin's.
 */
export function useAdminPage(unconfirmed: boolean): 'open' | 'closed' | 'pending' {
  const { data, error, isPending, refetch } = authClient.useSession();
  const isAdmin = useAdminAccess();
  const waiting = unconfirmed && !data;
  const turnedAway = waiting && error?.status === 503;
  useEffect(() => {
    if (!turnedAway) return;
    const timer = window.setTimeout(() => void refetch(), ASK_AGAIN_MS);
    return () => window.clearTimeout(timer);
  }, [turnedAway, refetch]);
  if (isAdmin || turnedAway || (waiting && isPending)) return 'open';
  return isPending ? 'pending' : 'closed';
}
