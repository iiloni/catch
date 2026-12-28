import { AnimatePresence } from 'motion/react';
import { useEffect, useState } from 'react';
import { StatusPill } from '@/components/SaveStatus/SaveStatus';
import { showsSyncIndicator } from '@/components/SyncIndicator/SyncIndicator';
import { catchUp } from '@/lib/catchUp';
import { useSyncStatus } from '@/lib/syncStatus';

let announced = false;

/**
 * Says above the dock that newer changes may still arrive, after the app opens or comes back. The
 * header's `SyncIndicator` takes its place, and so does the pill of an open note (`SaveStatus`),
 * so that only one of them speaks. It lies over the page and lets touches through.
 */
export function SyncingPill({ noteOpen }: { noteOpen: boolean }) {
  const catchingUp = catchUp.useShown();
  const status = useSyncStatus();
  const syncing = catchingUp && !showsSyncIndicator(status);
  const [speaking, setSpeaking] = useState(false);
  // A return to the app is not worth interrupting a screen reader for each time.
  useEffect(() => {
    if (!syncing) setSpeaking(false);
    else if (!announced) {
      announced = true;
      setSpeaking(true);
    }
  }, [syncing]);
  return (
    <>
      <div
        data-syncing
        // Below the dock, whose menus open over it.
        className="pointer-events-none fixed right-[var(--note-pane)] bottom-[calc(var(--dock-bottom)+var(--dock-height)+0.75rem)] left-0 z-[31] flex justify-center"
      >
        <AnimatePresence initial={false}>
          {syncing && !noteOpen && <StatusPill key="pill" mode="syncing" from="below" />}
        </AnimatePresence>
      </div>
      <div aria-live="polite" className="sr-only">
        {speaking && 'Syncing. Newer changes may still arrive.'}
      </div>
    </>
  );
}
