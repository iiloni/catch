import { createStore } from './store';

/**
 * Whether a sign-in on this page waits for a sign-out of the same account to finish
 * (`afterSignOut`). Here by itself, so that whoever asks doesn't load the accounts.
 */
export const waitsForSignOut = createStore(false);
