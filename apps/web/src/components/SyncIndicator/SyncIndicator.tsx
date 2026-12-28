import { CloudAlert, CloudOff } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { clearAuthToken, getSignedInUser, pagePath } from '@/lib/auth';
import { useBackHandler } from '@/lib/backButton';
import { nativeReminders } from '@/lib/nativeReminders';
import type { BlockedChange, SyncStatus } from '@/lib/syncStatus';

/** Whether the header needs the indicator: only when changes cannot reach the server. */
export function showsSyncIndicator(status: SyncStatus) {
  return (
    status.offline || status.signedOut || Boolean(status.incompatibility) || status.blocked !== null
  );
}

const changes = (count: number) => (count === 1 ? '1 change' : `${count} changes`);

function describe({
  pending,
  offline,
  signedOut,
  sharedTab,
  incompatibility,
  blocked,
}: SyncStatus) {
  if (incompatibility) {
    return {
      title:
        incompatibility === 'client-too-old' ? 'App update required' : 'Server update required',
      body: `${incompatibility === 'client-too-old' ? 'Update this app' : 'Update your Catch server'} to resume sync. Your local notes and queued changes are kept on this device.`,
    };
  }
  if (signedOut) {
    return {
      title: 'Signed out',
      body:
        pending > 0
          ? `Sign in again to sync ${changes(pending)} saved on this device.`
          : 'Sign in again to keep your notes in sync.',
    };
  }
  if (offline && sharedTab) {
    return {
      title: 'Offline',
      body: 'Catch is open in another tab, and only that tab can save changes offline.',
    };
  }
  if (blocked && !offline) {
    return {
      title: 'Blocked',
      body: 'A proxy or firewall between this device and your server refuses it. It is kept on this device and tried again, and the changes after it wait.',
    };
  }
  return {
    title: 'Offline',
    body:
      pending > 0
        ? `${changes(pending)} saved on this device will sync when you are back online.`
        : 'Your notes are on this device. Changes sync when you are back online.',
  };
}

function signInAgain() {
  // Keeps the device's notes and outbox: signing in as the same user picks them up again.
  const userId = getSignedInUser()?.id;
  clearAuthToken();
  // The phone holds a copy of the ended session's token and rings its reminders.
  void nativeReminders
    .clear(userId)
    .catch(() => undefined)
    .finally(() => window.location.assign('/login'));
}

/** A header control that says why changes are not syncing, and how many are waiting. */
export function SyncIndicator({ status }: { status: SyncStatus }) {
  const [open, setOpen] = useState(false);
  useBackHandler(open, () => setOpen(false));
  const { title, body } = describe(status);
  const { signedOut, incompatibility, offline } = status;
  // Nothing is sent in those cases, so whether the change still is blocked shows after them.
  const blocked = signedOut || incompatibility || offline ? null : status.blocked;
  const Icon = signedOut || incompatibility || blocked ? CloudAlert : CloudOff;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={status.pending > 0 ? `${title}, ${changes(status.pending)} waiting` : title}
        className="relative flex size-10 items-center justify-center rounded-full outline-none hover:bg-foreground/[0.06] focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <Icon className="size-[22px]" aria-hidden />
        {status.pending > 0 && (
          <span
            aria-hidden
            className="absolute top-1 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground px-1 font-semibold text-[0.625rem] text-background tabular-nums"
          >
            {status.pending > 99 ? '99+' : status.pending}
          </span>
        )}
      </PopoverTrigger>
      {blocked ? (
        <BlockedDetails key={blocked.id} change={blocked} reason={body} />
      ) : (
        <PopoverContent align="end" sideOffset={12} className="flex w-64 flex-col gap-2">
          <p className="font-semibold">{title}</p>
          <p className="text-muted-foreground text-sm">{body}</p>
          {status.incompatibility ? (
            <a
              href={pagePath('/settings/update')}
              className="self-end rounded-full px-3 py-2 font-medium text-sm underline"
            >
              View updates
            </a>
          ) : (
            status.signedOut && (
              <Button className="self-end rounded-full" onClick={signInAgain}>
                Sign in
              </Button>
            )
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}

/**
 * Says what holds the queue up, and is the way out when it will not end by itself: the change stays
 * first in line, so nothing after it is sent until it gets through or is discarded.
 */
function BlockedDetails({ change, reason }: { change: BlockedChange; reason: string }) {
  const [confirming, setConfirming] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  async function discard() {
    setDiscarding(true);
    try {
      const { discardBlocked } = await import('@/lib/discardBlocked');
      if ((await discardBlocked(change.id)) === 'saved')
        toast('The change was saved', { description: 'It got through before it was discarded.' });
    } catch {
      toast.error('The change could not be discarded', {
        description: 'Reload Catch and try again.',
      });
    } finally {
      setDiscarding(false);
    }
  }
  return (
    <PopoverContent
      align="end"
      sideOffset={12}
      collisionPadding={12}
      aria-label="Blocked change"
      className="flex w-[min(20rem,calc(100vw-1.5rem))] flex-col gap-2"
    >
      <p className="font-semibold">
        {confirming ? 'Discard this change?' : 'Something is blocking a change'}
      </p>
      <p className="break-words text-sm">{change.label}</p>
      <p className="text-muted-foreground text-sm">
        {confirming
          ? `${change.lost} It cannot be brought back. The changes after it are then sent.`
          : reason}
      </p>
      <div className="mt-1 flex justify-end gap-2">
        {confirming ? (
          <>
            <Button
              variant="ghost"
              className="min-h-11 rounded-full"
              disabled={discarding}
              onClick={() => setConfirming(false)}
            >
              Keep it
            </Button>
            <Button
              variant="destructive"
              className="min-h-11 rounded-full"
              disabled={discarding}
              onClick={() => void discard()}
            >
              Discard
            </Button>
          </>
        ) : (
          <Button
            variant="outline"
            className="min-h-11 rounded-full"
            onClick={() => setConfirming(true)}
          >
            Discard change…
          </Button>
        )}
      </div>
    </PopoverContent>
  );
}
