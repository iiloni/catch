import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { type Unsent, unsyncedWarning } from '@/lib/accounts';
import { haptics } from '@/lib/haptics';

/** Before a second question can be answered: the second click of a double click must not do it. */
const ASK_AGAIN_MS = 500;

export type SignOutQuestion = {
  title: string;
  /** How many unsent changes signing out deletes, or null if that is unknown. */
  pending: number | null;
  /** Whether there are more than the user agreed to lose, or was asked about. */
  again?: boolean;
  /** Signs out unless there are more unsent changes than `agreed`, which it then returns. */
  signOut: (agreed: number | null) => Promise<Unsent | null>;
};

/**
 * Asks before an account signs out, which deletes its copy on this device and whatever has not reached
 * the server. If there is more of that once this is confirmed, it stays open and asks again (ADR 0019).
 */
export function SignOutDialog({
  question,
  onAsk,
}: {
  question: SignOutQuestion | null;
  /** Gives the next question, or null once there is none. */
  onAsk: (question: SignOutQuestion | null) => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const [answerable, setAnswerable] = useState<SignOutQuestion | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!question?.again || leaving) return;
    // The button that was pressed could not keep the focus while it was off.
    cancel.current?.focus();
    const timer = setTimeout(() => setAnswerable(question), ASK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [question, leaving]);

  async function signOut({ pending, ...asked }: SignOutQuestion) {
    setLeaving(true);
    try {
      const unsent = await asked.signOut(pending);
      if (unsent) haptics.warning();
      onAsk(unsent && { ...asked, ...unsent, again: true });
    } catch {
      toast.error('Could not finish signing out. Try again.');
    } finally {
      setLeaving(false);
    }
  }

  return (
    <Dialog open={question !== null} onOpenChange={(open) => !open && !leaving && onAsk(null)}>
      {question && (
        <DialogContent showCloseButton={!leaving}>
          <DialogTitle>{question.title}</DialogTitle>
          <DialogDescription aria-live="polite">
            {question.again && question.pending !== null && 'There are new changes. '}
            {unsyncedWarning(question.pending) ??
              'This removes the local notes. Sign in again to sync them from the server.'}
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <Button
              ref={cancel}
              variant="ghost"
              className="rounded-full"
              disabled={leaving}
              onClick={() => onAsk(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="rounded-full"
              disabled={leaving || (question.again === true && answerable !== question)}
              onClick={() => signOut(question)}
            >
              {leaving ? 'Signing out…' : 'Sign out'}
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
