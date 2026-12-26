/** Held while a tab signs the account out. The browser lets go of it when the tab closes. */
const lockName = (userId: string) => `catch-signing-out:${userId}`;

/**
 * Runs a sign-out so that every tab can see it is running. Shared: two tabs signing the same
 * account out must not wait for each other. Web Locks and push both need HTTPS, so where there
 * are no locks there are no notifications to look after either.
 */
export function whileSigningOut<T>(userId: string, leave: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return leave();
  return navigator.locks.request(lockName(userId), { mode: 'shared' }, leave);
}

/** Whether a tab, this one or another, is signing the account out now. */
export async function isSigningOut(userId: string) {
  const held = (await navigator.locks?.query())?.held ?? [];
  return held.some(({ name }) => name === lockName(userId));
}
