import { Capacitor } from '@capacitor/core';
import { createFileRoute } from '@tanstack/react-router';
import { LogOut, Server } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { AccountSummary } from '@/components/AccountSummary/AccountSummary';
import { ChangeName } from '@/components/ChangeName/ChangeName';
import { ChangePassword } from '@/components/ChangePassword/ChangePassword';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { SignOutDialog, type SignOutQuestion } from '@/components/SignOutDialog/SignOutDialog';
import { signOutCurrentAccount, unsyncedChanges } from '@/lib/accounts';
import { getSignedInUser } from '@/lib/auth';
import { getServerUrl } from '@/lib/serverUrl';

export const Route = createFileRoute('/_app/settings/account')({
  component: AccountSettings,
});

function AccountSettings() {
  const [user, setUser] = useState(getSignedInUser);
  const [question, setQuestion] = useState<SignOutQuestion | null>(null);
  const [leaving, setLeaving] = useState(false);

  async function askToSignOut() {
    if (leaving) return;
    const asked = { title: 'Sign out?', signOut: signOutCurrentAccount };
    setLeaving(true);
    try {
      const pending = user ? await unsyncedChanges({ user }).catch(() => null) : null;
      if (pending !== 0) return setQuestion({ ...asked, pending });
      const unsent = await signOutCurrentAccount(0);
      if (unsent) setQuestion({ ...asked, ...unsent, again: true });
    } catch {
      toast.error('Could not finish signing out. Try again.');
    } finally {
      setLeaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection title="Signed in as">
        {user && <AccountSummary id={user.id} name={user.name} email={user.email} />}
        {user && <ChangeName name={user.name} onChanged={() => setUser(getSignedInUser())} />}
        {Capacitor.isNativePlatform() && (
          <SettingsRow icon={Server} label="Server" description={getServerUrl()} />
        )}
      </SettingsSection>
      <ChangePassword />
      <div className="rounded-2xl bg-foreground/[0.05]">
        <button
          type="button"
          aria-disabled={leaving}
          onClick={askToSignOut}
          className="flex w-full items-center justify-center gap-2 rounded-2xl p-3.5 font-medium text-destructive outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        >
          <LogOut className="size-4" aria-hidden />
          Sign out
        </button>
      </div>
      <SignOutDialog question={question} onAsk={setQuestion} />
    </div>
  );
}
