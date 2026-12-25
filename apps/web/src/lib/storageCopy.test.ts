import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** The page's own script, which runs before the app. */
const restore = readFileSync('index.html', 'utf8')
  .split('<script>')
  .find((script) => script.includes('CatchStorageCopy'))
  ?.split('</script>')[0];

/** What Android keeps. It outlives the app's process, unlike what the WebView has not written. */
const copies = new Map<string, string>();
const account = (id: string) => ({
  user: { id, name: id, email: `${id}@example.com` },
  token: `${id}-token`,
});
const everything = () => [...copies.values()].join();
let stop = () => {};

/** A start of the app from what the WebView had on the disk. */
async function start(disk: Record<string, string> = {}) {
  stop();
  localStorage.clear();
  sessionStorage.clear();
  // Where the app opens, whichever account's page it was closed on.
  history.replaceState(null, '', '/');
  for (const [key, value] of Object.entries(disk)) localStorage.setItem(key, value);
  new Function(restore ?? 'throw new Error("no script")')();
  vi.resetModules();
  const [{ keepStorageCopy }, auth] = await Promise.all([
    import('./storageCopy'),
    import('./auth'),
  ]);
  stop = keepStorageCopy();
  return auth;
}
const onDisk = (): Record<string, string> => ({ ...localStorage });
function leave() {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  vi.restoreAllMocks();
}
const signedIn = (...ids: string[]) => ({
  'catch-accounts': JSON.stringify(ids.map(account)),
  'catch-auth-token': `${ids[0]}-token`,
  'catch-user': JSON.stringify(account(ids[0] ?? '').user),
  'catch-active-account': ids[0] ?? '',
});

beforeEach(() => {
  copies.clear();
  window.CatchStorageCopy = {
    read: (origin) => copies.get(origin) ?? null,
    write: (origin, copy) => Boolean(copies.set(origin, copy)),
  };
});
afterEach(() => {
  stop();
  stop = () => {};
  vi.restoreAllMocks();
  localStorage.clear();
  delete window.CatchStorageCopy;
});

it('puts back the settings the WebView had not stored', async () => {
  await start(signedIn('ada'));
  localStorage.setItem('catch-theme', '"dark"');
  localStorage.setItem('catch-snooze:ada', '10');
  leave();
  const disk = onDisk();
  localStorage.setItem('catch-reminder-times:ada', '{"morning":"07:00"}');
  localStorage.removeItem('catch-snooze:ada');
  // Kept by a listener on the document, in the same moment.
  document.addEventListener(
    'visibilitychange',
    () => localStorage.setItem('catch-theme', '"light"'),
    { once: true },
  );
  leave();

  await start(disk);
  expect(localStorage.getItem('catch-theme')).toBe('"light"');
  expect(localStorage.getItem('catch-reminder-times:ada')).toBe('{"morning":"07:00"}');
  expect(localStorage.getItem('catch-snooze:ada')).toBeNull();
});

it('never brings back an account that signed out, however the app ended', async () => {
  const before = await start(signedIn('ada', 'bob'));
  leave();
  // The disk may be from before the last copy, from after it, or have none of this.
  const disks = [signedIn('ada', 'bob'), onDisk(), {}];
  before.forgetAccount('bob');
  // Killed right here: the app was not left first, and the WebView has written nothing.
  for (const disk of disks) {
    const auth = await start(disk);
    expect(auth.getAccounts().map(({ user }) => user.id)).toEqual(['ada']);
  }
  expect(everything()).not.toMatch(/bob@example.com|bob-token/);
});

it('leaves the last account signed out', async () => {
  const before = await start(signedIn('ada'));
  leave();
  const disk = onDisk();
  before.clearAuthToken();
  const auth = await start(disk);
  expect(auth.getAccounts()).toEqual([]);
  expect(auth.getAuthToken()).toBeNull();
  // The number its address had stays, on purpose, by its id alone.
  expect(everything()).not.toMatch(/ada@example.com|ada-token/);
});

it('opens as the account last switched to', async () => {
  const before = await start(signedIn('ada', 'bob'));
  leave();
  const disk = onDisk();
  before.activateAccount('bob');
  expect((await start(disk)).getSignedInUser()?.id).toBe('bob');
});

it('holds nothing the user wrote, and nothing of the vault', async () => {
  await start(signedIn('ada'));
  const secrets = {
    'catch-recent-searches': '["secret"]',
    'catch-import-ada': '{"source":"secret"}',
    'catch-vault:ada': 'secret',
    'catch-vault-ada': 'secret',
    'catch-draft': 'secret',
    'catch-user-notes': 'secret',
    other: 'secret',
  };
  for (const [key, value] of Object.entries(secrets)) localStorage.setItem(key, value);
  leave();
  expect(everything()).toContain('ada@example.com');
  expect(everything()).not.toContain('secret');
  // What the copy does not speak for stays as the WebView has it.
  const disk = { ...onDisk(), 'catch-storage-copy': '0' };
  await start(disk);
  expect(onDisk()).toMatchObject(secrets);
});

it('leaves a storage that has the copy and more', async () => {
  await start(signedIn('ada'));
  leave();
  await start({ ...onDisk(), 'catch-theme': '"dark"' });
  expect(localStorage.getItem('catch-theme')).toBe('"dark"');
});

it('leaves a storage that is newer than a copy that could not be written', async () => {
  const before = await start(signedIn('ada', 'bob'));
  leave();
  if (window.CatchStorageCopy) window.CatchStorageCopy.write = () => false;
  before.forgetAccount('bob');
  const auth = await start(onDisk());
  expect(auth.getAccounts().map(({ user }) => user.id)).toEqual(['ada']);
});

it('does nothing in a browser, or before there is a copy', async () => {
  const { 'catch-storage-copy': _, ...plain } = { ...signedIn('ada'), 'catch-storage-copy': '' };
  await start(plain);
  expect(onDisk()).toMatchObject(plain);
  delete window.CatchStorageCopy;
  await start(plain);
  leave();
  expect(localStorage.getItem('catch-storage-copy')).toBeNull();
});
