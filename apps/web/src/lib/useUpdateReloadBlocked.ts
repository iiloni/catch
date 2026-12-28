import { editorNote, quickNote, quickNoteMounted } from './dockState';
import { linkCaptureOpen } from './linkCapture';
import { waitsForSignOut } from './signInWait';

export function isUpdateReloadBlocked() {
  return (
    Boolean(editorNote.get()) ||
    quickNote.get() !== 'closed' ||
    quickNoteMounted.get() ||
    linkCaptureOpen.get() ||
    // The server has made a session that is not stored yet.
    waitsForSignOut.get()
  );
}

/** Composers and the editor flush on close; do not replace a page holding a draft. */
export function useUpdateReloadBlocked() {
  const note = editorNote.use();
  const composer = quickNote.use();
  const mounted = quickNoteMounted.use();
  const capture = linkCaptureOpen.use();
  return Boolean(note) || composer !== 'closed' || mounted || capture;
}
