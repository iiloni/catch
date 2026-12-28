import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { createFileRoute, Outlet, redirect, useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { AppUpdatePrompt } from '@/components/AppUpdatePrompt/AppUpdatePrompt';
import { Dock } from '@/components/Dock/Dock';
import { GpuWarmup } from '@/components/GpuWarmup/GpuWarmup';
import { LinkCapture } from '@/components/LinkCapture/LinkCapture';
import { LinkPreviewOverlay } from '@/components/LinkPreviewOverlay/LinkPreviewOverlay';
import { MainPagePager } from '@/components/MainPagePager/MainPagePager';
import { preloadNoteEditor } from '@/components/NoteEditor/LazyNoteEditor';
import { NoteEditorOverlay } from '@/components/NoteEditorOverlay/NoteEditorOverlay';
import { PageBottomBlur } from '@/components/PageBottomBlur/PageBottomBlur';
import { QuickNote } from '@/components/QuickNote/QuickNote';
import { SplitHandle } from '@/components/SplitHandle/SplitHandle';
import { SyncingPill } from '@/components/SyncingPill/SyncingPill';
import { VaultEntry } from '@/components/VaultEntry/VaultEntry';
import { WebUpdatePrompt } from '@/components/WebUpdatePrompt/WebUpdatePrompt';
import { arrivedBySwitching, followAccountChanges, openAccountNote } from '@/lib/accounts';
import { getAuthToken, getSignedInUser } from '@/lib/auth';
import { startNoteCollections } from '@/lib/collections';
import { editorNote, quickNote, searchFiltersOpen, searchFocusRequest } from '@/lib/dockState';
import { linkCaptureControls } from '@/lib/linkCapture';
import { watchNativeReminders } from '@/lib/nativeReminders';
import { watchNativeWidgets } from '@/lib/nativeWidgets';
import { useOpenNote } from '@/lib/openNote';
import { onNotificationOpen, syncPush } from '@/lib/push';
import { syncReminderSettings } from '@/lib/reminders';
import { pageBounceY, watchScrollBounce } from '@/lib/scrollBounce';
import { needsServerUrl } from '@/lib/serverUrl';
import { useNotePaneLayout } from '@/lib/splitView';
import { watchSystemGestureScroll } from '@/lib/systemGestures';
import { watchUpdates } from '@/lib/updates';
import { inVaultFor } from '@/lib/vault';
import { watchWidgetLaunch } from '@/lib/widgetLaunch';
import { widgetNoteOpening } from '@/lib/widgetNavigation';

/**
 * Signed-in layout: the page, the dock, the quick-note window, and the editor for `?note=<id>`.
 * On wide screens the editor is a pane beside the page rather than covering it.
 */
export const Route = createFileRoute('/_app')({
  validateSearch: z.object({ note: z.string().optional() }),
  beforeLoad: ({ location }) => {
    const search = { redirect: location.href };
    if (needsServerUrl()) throw redirect({ to: '/setup', search });
    if (!getAuthToken()) throw redirect({ to: '/login', search });
  },
  // Get what the first note opened needs in the background once the page is up, without
  // blocking it: the editor's code, and the collections only an open note reads.
  onEnter: () =>
    setTimeout(() => {
      preloadNoteEditor();
      startNoteCollections();
    }, 1000),
  component: AppLayout,
});

function AppLayout() {
  useEffect(watchUpdates, []);
  useEffect(watchScrollBounce, []);
  useEffect(watchSystemGestureScroll, []);
  const { open, close } = useOpenNote();
  useEffect(
    () =>
      onNotificationOpen((noteId, userId) => {
        // A reminder rings for every account on the device; this one may be another's.
        if (!userId || userId === getSignedInUser()?.id) {
          if (!inVaultFor(noteId, () => open(noteId))) open(noteId);
        } else openAccountNote(userId, noteId);
      }),
    [open],
  );
  useEffect(watchNativeReminders, []);
  useEffect(watchNativeWidgets, []);
  const navigate = useNavigate();
  useEffect(
    () =>
      watchWidgetLaunch(async (launch) => {
        if (launch.action === 'note' && launch.noteId) {
          await open(launch.noteId);
        } else {
          await navigate({
            to: launch.action === 'search' ? '/search' : '/',
            search: {},
            replace: true,
            resetScroll: false,
          });
        }
        if (launch.action === 'search') searchFocusRequest.set(searchFocusRequest.get() + 1);
      }, close),
    [navigate, open, close],
  );
  useEffect(followAccountChanges, []);
  useEffect(() => {
    // The page looks much the same for every account, so a switch says whose it is now.
    const user = getSignedInUser();
    if (user && arrivedBySwitching()) toast(`Switched to ${user.name || user.email}`);
  }, []);
  useEffect(() => {
    void syncPush();
    const user = getSignedInUser();
    if (!user) return;
    // A phone that has travelled reports its new zone when the app comes back into view,
    // and picks up quick times changed on another device.
    const report = () => {
      if (document.visibilityState === 'visible') void syncReminderSettings(user.id);
    };
    report();
    document.addEventListener('visibilitychange', report);
    // Android does not always tell the page it is visible again when the app resumes.
    const resumed = Capacitor.isNativePlatform()
      ? App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) void syncReminderSettings(user.id);
        })
      : null;
    return () => {
      document.removeEventListener('visibilitychange', report);
      void resumed?.then((listener) => listener.remove());
    };
  }, []);
  const { note } = Route.useSearch();
  const pane = useNotePaneLayout();
  const noteState = quickNote.use();
  const capture = linkCaptureControls.use();
  const widgetNote = widgetNoteOpening.use();
  const activeNote = editorNote.use();
  const filtersOpen = searchFiltersOpen.use();
  const directNote = Boolean(note && widgetNote === note);
  const waitingForWidgetNote = directNote && activeNote?.id !== note;
  const hideBrowsingPage =
    (directNote && (waitingForWidgetNote || !pane.split)) || (pane.shown && pane.covered);

  return (
    <>
      {/* No transform or filter here: either would break the pages' fixed headers. */}
      {/* Inert under an open note: the editor is not a modal dialog (the dock stays usable). */}
      {/*
        Padded for the pane rather than given a margin, so it spans the screen and clips there:
        a card still moving to a narrower page reaches under the pane, and anything wider than
        the screen would widen the layout viewport on Android, and the fixed headers with it.
      */}
      {/* The edge bounce moves it by `top`, which leaves those headers on the viewport. */}
      <motion.div
        className="relative min-h-dvh overflow-x-clip pb-[var(--dock-space)]"
        style={{
          paddingRight: pane.shown ? pane.noteWidth : 0,
          top: pageBounceY,
          visibility: hideBrowsingPage ? 'hidden' : undefined,
          // Headers set their own visibility; opacity also hides those descendants.
          opacity: hideBrowsingPage ? 0 : undefined,
        }}
        inert={
          (Boolean(note) && (!pane.split || pane.expanded)) ||
          noteState === 'open' ||
          noteState === 'capture' ||
          Boolean(capture)
        }
      >
        <MainPagePager
          enabled={
            !note && noteState !== 'open' && noteState !== 'capture' && !capture && !filtersOpen
          }
        >
          <Outlet />
        </MainPagePager>
      </motion.div>
      <QuickNote />
      <LinkCapture />
      <PageBottomBlur />
      {/* Until the editor is up it says nothing itself, as for a note that has yet to arrive. */}
      <SyncingPill noteOpen={Boolean(note && activeNote?.id === note)} />
      {!waitingForWidgetNote && <Dock />}
      {waitingForWidgetNote && (
        <div
          role="status"
          className="fixed inset-0 grid place-items-center bg-background text-muted-foreground"
        >
          Opening note…
        </div>
      )}
      <NoteEditorOverlay noteId={note} direct={directNote} />
      <GpuWarmup skip={Boolean(note)} />
      <LinkPreviewOverlay />
      <VaultEntry />
      <AppUpdatePrompt />
      <WebUpdatePrompt />
      <AnimatePresence>
        {pane.shown && !pane.expanded && note && (
          <SplitHandle listWidth={pane.listWidth} viewportWidth={pane.viewport.width} />
        )}
      </AnimatePresence>
    </>
  );
}
