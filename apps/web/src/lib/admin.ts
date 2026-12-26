import { userRoleSchema } from '@catch/shared';
import { z } from 'zod';
import { authClient } from './auth';

const adminSessionUserSchema = z.object({ role: userRoleSchema });

export function hasAdminRole(user: unknown) {
  const parsed = adminSessionUserSchema.safeParse(user);
  return parsed.success && parsed.data.role === 'admin';
}

/**
 * Whether this session is an admin's, as far as the server has said. It answers 503 to everyone
 * during a restore, which takes the role from nobody: the admin who asked for the restore is
 * waiting on its page, and returning to the tab asks for the session again.
 */
export function useAdminAccess() {
  const { data, error } = authClient.useSession();
  return (!error || error.status === 503) && hasAdminRole(data?.user);
}
