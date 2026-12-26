import { createFileRoute, Navigate, Outlet, redirect } from '@tanstack/react-router';
import { hasAdminRole, useAdminPage } from '@/lib/admin';
import { authClient } from '@/lib/auth';

export const Route = createFileRoute('/_app/settings/admin')({
  beforeLoad: async () => {
    const session = await authClient.getSession().catch(() => null);
    if (hasAdminRole(session?.data?.user)) return { unconfirmed: false };
    // The answer to everyone during a restore, whose end an admin may have opened this to see.
    if (session?.error?.status === 503) return { unconfirmed: true };
    throw redirect({ to: '/settings/general', replace: true });
  },
  component: AdminSettings,
});

function AdminSettings() {
  const page = useAdminPage(Route.useRouteContext().unconfirmed);
  if (page === 'pending') return null;
  if (page === 'closed') return <Navigate to="/settings/general" replace />;
  return <Outlet />;
}
