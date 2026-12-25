/** What `StorageCopyPlugin.java` adds to the page in the Android app. It answers at once. */
type StorageCopy = {
  read: (origin: string) => string | null;
  write: (origin: string, copy: string) => boolean;
};
declare global {
  interface Window {
    CatchStorageCopy?: StorageCopy;
  }
}

/**
 * The entries of `localStorage` the copy speaks for, by name, some with a user or server after a
 * colon. Only what the user would miss goes here. Nothing they wrote does: not their searches, which
 * can be of the vault, nor an import's progress, nor anything about the vault but two switches.
 */
const COVERED = [
  // The signed-in accounts. `lib/auth.ts` copies these as they change (`copyStorage`).
  'server-url',
  'auth-token',
  'user',
  'accounts',
  'active-account',
  'account-numbers',
  'account-removed',
  'unfinished-sign-outs',
  // What an account chose.
  'reminder-times',
  'snooze',
  'time-zone',
  'deck-collapsed',
  // What was chosen for the device.
  'theme',
  'clock',
  'system-clock',
  'app-icon',
  'home-page',
  'link-previews',
  'gallery-layout',
  'gallery-layouts',
  'gallery-order',
  'gallery-expanded',
  'split',
  'history-changes',
  'search-filter-tab',
  'search-show-archived',
  'show-vault-button',
  'pull-for-vault',
  'update-prompt',
];
const covers = new RegExp(`^catch-(?:${COVERED.join('|')})(?::.*)?$`);

/** Counts the copies. In both, it says which one the storage has at least caught up with. */
const MARK = 'catch-storage-copy';

/** What Android has, when this page gave it. */
let copied: string | null = null;

/**
 * Gives Android a copy of what `localStorage` holds of the names above. The WebView writes that to
 * the disk up to a minute late, so swiping the app away lost what was stored last. `index.html` puts
 * the copy back before anything reads the storage, if the mark says that the WebView's own is older.
 *
 * It is on the disk when this returns. Whatever changes who is signed in calls it, so that no older
 * copy is left to bring back an account that has signed out.
 */
export function copyStorage() {
  const storage = window.CatchStorageCopy;
  if (!storage) return;
  try {
    const items = Object.fromEntries(
      Object.entries({ ...localStorage }).filter(([key]) => covers.test(key)),
    );
    const state = JSON.stringify(items);
    if (state === copied) return;
    const mark = Number(localStorage.getItem(MARK)) + 1;
    localStorage.setItem(MARK, String(mark));
    const copy = JSON.stringify({ mark, covers: covers.source, items });
    copied = storage.write(location.origin, copy) ? state : null;
  } catch (error) {
    console.warn('Could not copy the settings on this device.', error);
  }
}

/** Copies the storage each time the app is left. Returns what stops it. */
export function keepStorageCopy() {
  // On the window, after what the document's listeners still store.
  const leave = () => {
    if (document.visibilityState === 'hidden') copyStorage();
  };
  window.addEventListener('visibilitychange', leave);
  return () => window.removeEventListener('visibilitychange', leave);
}
