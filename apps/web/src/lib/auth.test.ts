import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SuccessContext = { response: Response; request: { url: string }; data: unknown };
type ResponseContext = { response: Response; request: { url: string } };
type RequestContext = { url: URL; headers: Headers; credentials?: RequestCredentials };
const mocks = vi.hoisted(() => ({
  native: vi.fn(() => true),
  server: vi.fn(() => 'http://llm:24085'),
  updateUser: vi.fn(),
  success: undefined as ((context: SuccessContext) => Promise<void>) | undefined,
  response: undefined as ((context: ResponseContext) => Response) | undefined,
  request: undefined as ((context: RequestContext) => RequestContext) | undefined,
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: mocks.native } }));
vi.mock('./serverUrl', () => ({ getServerUrl: mocks.server }));
vi.mock('better-auth/react', () => ({
  createAuthClient: (options: {
    fetchOptions: {
      onSuccess: (context: SuccessContext) => Promise<void>;
      onRequest: (context: RequestContext) => RequestContext;
      onResponse: (context: ResponseContext) => Response;
    };
  }) => {
    mocks.success = options.fetchOptions.onSuccess;
    mocks.request = options.fetchOptions.onRequest;
    mocks.response = options.fetchOptions.onResponse;
    return { updateUser: mocks.updateUser };
  },
}));

let auth: typeof import('./auth');
/** Loads the page again: a page keeps the account it was loaded for until then. */
async function load() {
  vi.resetModules();
  auth = await import('./auth');
}

const user = { id: 'first-user', name: 'Test', email: 'test@example.com' };
const other = { id: 'second-user', name: 'Other', email: 'other@example.com' };
function respond(path: string, token: string | null, data: unknown) {
  return mocks.success?.({
    response: new Response(null, { headers: token ? { 'set-auth-token': token } : {} }),
    request: { url: `${mocks.server()}/api/auth/${path}` },
    data,
  });
}
const signIn = (token: string, signedInUser = user) =>
  respond('sign-in/email', token, { user: signedInUser });

/** Another tab: it shares the device's storage and has a session of its own. */
async function openTab() {
  sessionStorage.clear();
  await load();
}

beforeEach(async () => {
  mocks.updateUser.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  mocks.native.mockReturnValue(true);
  mocks.server.mockReturnValue('http://llm:24085');
  vi.stubEnv('CATCH_DEV_SERVER_URL', 'http://llm:24085');
  await load();
});
afterEach(() => vi.unstubAllEnvs());

describe('bundled development sessions', () => {
  it('does not reuse an unscoped session from another server or remove its data', async () => {
    localStorage.setItem('catch-auth-token', 'legacy-token');
    localStorage.setItem('catch-user', JSON.stringify(user));
    await load();
    expect(auth.getAuthToken()).toBeNull();
    expect(auth.getSignedInUser()).toBeNull();
    await signIn('current-token');
    auth.clearAuthToken();
    expect(auth.getAuthToken()).toBeNull();
    expect(localStorage.getItem('catch-auth-token')).toBe('legacy-token');
    expect(localStorage.getItem('catch-user')).toBe(JSON.stringify(user));
  });

  it('keeps sessions separate and restores the right one when switching worktrees', async () => {
    await signIn('first-token');
    mocks.server.mockReturnValue('http://llm:24086');
    await load();
    expect(auth.getAuthToken()).toBeNull();
    expect(auth.getSignedInUser()).toBeNull();
    await signIn('second-token', other);
    expect(auth.getSignedInUser()?.id).toBe('second-user');
    auth.clearAuthToken();
    mocks.server.mockReturnValue('http://llm:24085');
    await load();
    expect(auth.getAuthToken()).toBe('first-token');
    expect(auth.getSignedInUser()).toEqual(user);
  });

  it.each(['web', 'native release', 'native live reload'])(
    'keeps the existing storage keys for %s',
    async (platform) => {
      if (platform === 'web') mocks.native.mockReturnValue(false);
      else vi.stubEnv('CATCH_DEV_SERVER_URL', '');
      await signIn('ordinary-token');
      expect(localStorage.getItem('catch-auth-token')).toBe('ordinary-token');
      expect(auth.getSignedInUser()).toEqual(user);
      auth.clearAuthToken();
      expect(localStorage.getItem('catch-user')).toBeNull();
    },
  );
});

describe('several accounts on one device', () => {
  beforeEach(() => mocks.native.mockReturnValue(false));

  /** Two accounts signed in one after the other, on a page loaded for the second. */
  async function signInBoth() {
    await signIn('first-token');
    await load();
    await signIn('second-token', other);
    await load();
  }

  it('keeps the earlier account signed in when another signs in', async () => {
    await signInBoth();
    expect(auth.getSignedInUser()).toEqual(other);
    expect(auth.getAuthToken()).toBe('second-token');
    expect(auth.getAccounts()).toEqual([
      { user, token: 'first-token' },
      { user: other, token: 'second-token' },
    ]);
  });

  it('keeps sending the first account’s token until the page loads for the one added', async () => {
    await signIn('first-token');
    await load();
    await signIn('second-token', other);
    // The first account's collections and outbox are still running on this page.
    expect(auth.getAuthToken()).toBe('first-token');
    expect(auth.getSignedInUser()).toEqual(user);
    expect(localStorage.getItem('catch-auth-token')).toBe('second-token');
    await load();
    expect(auth.getAuthToken()).toBe('second-token');
  });

  it('lists a session saved before accounts were listed', async () => {
    localStorage.setItem('catch-auth-token', 'legacy-token');
    localStorage.setItem('catch-user', JSON.stringify(user));
    await load();
    expect(auth.getAccounts()).toEqual([{ user, token: 'legacy-token' }]);
    await signIn('second-token', other);
    expect(auth.getAccounts().map((account) => account.token)).toEqual([
      'legacy-token',
      'second-token',
    ]);
  });

  it('learns the user of a session saved before users were remembered', async () => {
    localStorage.setItem('catch-auth-token', 'legacy-token');
    await load();
    expect(auth.getAuthToken()).toBe('legacy-token');
    await respond('get-session', null, { user });
    expect(auth.getSignedInUser()).toEqual(user);
    expect(auth.getAccounts()).toEqual([{ user, token: 'legacy-token' }]);
  });

  it('replaces the session of an account that signs in again', async () => {
    await signInBoth();
    await signIn('newer-token');
    expect(auth.getAccounts()).toEqual([
      { user, token: 'newer-token' },
      { user: other, token: 'second-token' },
    ]);
  });

  it('keeps using the account the page loaded for until it loads again', async () => {
    await signInBoth();
    expect(auth.activateAccount(user.id)).toBe(true);
    expect(localStorage.getItem('catch-auth-token')).toBe('first-token');
    expect(auth.getAuthToken()).toBe('second-token');
    expect(auth.getSignedInUser()).toEqual(other);
    // A switch loads the address of the account it chose.
    window.history.replaceState(null, '', auth.accountPath(user.id));
    await load();
    expect(auth.getSignedInUser()).toEqual(user);
  });

  it('keeps a tab on its account, across reloads, while another tab switches', async () => {
    await signInBoth();
    const tab = sessionStorage.getItem('catch-tab-account');
    // The other tab starts as the account last used, then switches to the first.
    await openTab();
    expect(auth.getSignedInUser()).toEqual(other);
    auth.activateAccount(user.id);
    window.history.replaceState(null, '', auth.accountPath(user.id));
    await load();
    expect(auth.getSignedInUser()).toEqual(user);
    // Back in the first tab, which reloads.
    window.history.replaceState(null, '', auth.accountPath(other.id));
    sessionStorage.clear();
    sessionStorage.setItem('catch-tab-account', tab ?? '');
    await load();
    expect(auth.getSignedInUser()).toEqual(other);
    expect(auth.getAuthToken()).toBe('second-token');
    expect(auth.pageAccountGone()).toBe(false);
  });

  it('knows when its account was signed out in another tab, and starts over after', async () => {
    await signInBoth();
    // As the other tab would, with this page still open.
    const accounts = auth.getAccounts().filter((account) => account.user.id !== other.id);
    localStorage.setItem('catch-accounts', JSON.stringify(accounts));
    localStorage.setItem('catch-auth-token', 'first-token');
    localStorage.setItem('catch-user', JSON.stringify(user));
    localStorage.setItem('catch-active-account', user.id);
    expect(auth.pageAccountGone()).toBe(true);
    expect(auth.getAuthToken()).toBeNull();
    await load();
    expect(auth.getSignedInUser()).toEqual(user);
    expect(auth.pageAccountGone()).toBe(false);
  });

  it('gives a new token to the account the page uses, not the one the device switched to', async () => {
    await signInBoth();
    auth.activateAccount(user.id);
    await respond('change-password', 'changed-token', {});
    expect(localStorage.getItem('catch-auth-token')).toBe('first-token');
    expect(auth.getAccounts()).toEqual([
      { user, token: 'first-token' },
      { user: other, token: 'changed-token' },
    ]);
  });

  it('remembers a changed name after reload and keeps the session', async () => {
    await signIn('first-token');
    mocks.updateUser.mockResolvedValue({ error: null, data: { status: true } });
    await auth.changeAccountName('New Name');
    expect(mocks.updateUser).toHaveBeenCalledWith({ name: 'New Name' });
    expect(auth.getSignedInUser()).toEqual({ ...user, name: 'New Name' });
    await load();
    expect(auth.getSignedInUser()?.name).toBe('New Name');
    expect(auth.getAuthToken()).toBe('first-token');
  });

  it('updates the page’s account while the device is using another account', async () => {
    await signInBoth();
    auth.activateAccount(user.id);
    mocks.updateUser.mockResolvedValue({ error: null, data: { status: true } });
    await auth.changeAccountName('Changed Other');
    expect(auth.getAccounts()).toEqual([
      { user, token: 'first-token' },
      { user: { ...other, name: 'Changed Other' }, token: 'second-token' },
    ]);
    expect(JSON.parse(localStorage.getItem('catch-user') ?? '')).toEqual(user);
    expect(auth.getAuthToken()).toBe('second-token');
  });

  it('keeps the remembered name when the server refuses the change', async () => {
    await signIn('first-token');
    mocks.updateUser.mockResolvedValue({ error: { message: 'Session expired' } });
    await auth.changeAccountName('New Name');
    expect(auth.getSignedInUser()).toEqual(user);
  });

  it('does not restore an account signed out while its name was saving', async () => {
    await signInBoth();
    mocks.updateUser.mockImplementation(async () => {
      auth.forgetAccount(other.id);
      auth.activateAccount(user.id);
      return { error: null, data: { status: true } };
    });
    await auth.changeAccountName('New Name');
    expect(auth.getAccounts()).toEqual([{ user, token: 'first-token' }]);
    expect(auth.getSignedInUser()).toBeNull();
  });

  it('saves no new name for an account that another tab is signing out', async () => {
    await signInBoth();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    mocks.updateUser.mockImplementation(async () => {
      // Marked first and forgotten last, which this tab may not have read when it saves.
      localStorage.setItem(auth.removedKey(other.id), 'true');
      setItem.mockClear();
      return { error: null, data: { status: true } };
    });
    await auth.changeAccountName('New Name');
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('forgets one account and leaves the rest', async () => {
    await signInBoth();
    auth.forgetAccount(user.id);
    expect(auth.getAccounts()).toEqual([{ user: other, token: 'second-token' }]);
    expect(auth.getAuthToken()).toBe('second-token');
    auth.clearAuthToken();
    expect(auth.getAccounts()).toEqual([]);
    expect(auth.getAuthToken()).toBeNull();
    expect(localStorage.getItem('catch-user')).toBeNull();
  });

  it('has no session once its account signs out, though the device moves to another', async () => {
    await signInBoth();
    auth.clearAuthToken();
    auth.activateAccount(user.id);
    expect(auth.getAuthToken()).toBeNull();
    expect(auth.getSignedInUser()).toBeNull();
    // An answer that was already on its way must not sign the account back in.
    await respond('get-session', null, { user: other });
    expect(auth.getAccounts()).toEqual([{ user, token: 'first-token' }]);
    expect(localStorage.getItem('catch-auth-token')).toBe('first-token');
    expect(JSON.parse(localStorage.getItem('catch-user') ?? '')).toEqual(user);
  });

  it('saves nothing from the answer of a session that has ended', async () => {
    await signInBoth();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    // Another tab has signed this account out, and Better Auth asks every tab for its session.
    await respond('get-session', null, null);
    // Not even what is there: landing after that tab forgets the account, it would bring it back.
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
    expect(auth.getAccounts()).toEqual([
      { user, token: 'first-token' },
      { user: other, token: 'second-token' },
    ]);
  });

  it('saves nothing for an account that is signing out in another tab', async () => {
    await signInBoth();
    localStorage.setItem('catch-account-removed:second-user', 'true');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    // Answers on their way when that tab marked it, before it has forgotten it.
    await respond('get-session', null, { user: other });
    await respond('get-session', 'second-token', { user: other });
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('keeps a new token although a sign-out in another tab was cut short', async () => {
    await signInBoth();
    // That tab closed after marking the account, which is still signed in.
    localStorage.setItem('catch-account-removed:second-user', 'true');
    // The change ended the session the old token was for.
    await respond('change-password', 'changed-token', {});
    expect(auth.getAuthToken()).toBe('changed-token');
  });

  it('saves the answers of an account that signs in again after it was removed', async () => {
    localStorage.setItem('catch-account-removed:first-user', 'true');
    await signIn('new-token');
    await respond('get-session', null, { user: { ...user, name: 'Renamed' } });
    expect(auth.getSignedInUser()?.name).toBe('Renamed');
  });

  it('does not sign a removed account back in when a late response arrives', async () => {
    await signIn('first-token');
    localStorage.clear();
    await respond('get-session', null, { user });
    expect(auth.getAccounts()).toEqual([]);
  });

  it('drops an account that an older build signed out', async () => {
    await signInBoth();
    // The older build knows only the session in use.
    localStorage.removeItem('catch-auth-token');
    localStorage.removeItem('catch-user');
    await load();
    expect(auth.getAccounts()).toEqual([{ user, token: 'first-token' }]);
    expect(auth.getAuthToken()).toBeNull();
  });

  it('drops an account that an older build replaced with another', async () => {
    await signInBoth();
    const third = { id: 'third-user', name: '', email: 'third@example.com' };
    localStorage.setItem('catch-auth-token', 'third-token');
    localStorage.setItem('catch-user', JSON.stringify(third));
    await load();
    expect(auth.getAccounts()).toEqual([
      { user, token: 'first-token' },
      { user: third, token: 'third-token' },
    ]);
  });

  it('loads as the account a notification names', async () => {
    await signInBoth();
    window.history.replaceState(null, '', `/?note=abc&account=${user.id}`);
    await load();
    expect(auth.getSignedInUser()).toEqual(user);
    expect(auth.getAccounts()).toHaveLength(2);
    expect(window.location.pathname + window.location.search).toBe('/u/1/?note=abc');
    // An account that is not signed in here changes nothing, and its note is not opened.
    window.history.replaceState(null, '', '/?note=abc&account=nobody');
    await load();
    expect(auth.getSignedInUser()).toEqual(user);
    expect(window.location.pathname + window.location.search).toBe('/u/1/');
  });

  describe('addresses', () => {
    const address = () => window.location.pathname + window.location.search;

    it('leaves addresses alone while one account is signed in', async () => {
      await signIn('first-token');
      window.history.replaceState(null, '', '/archive');
      await load();
      expect(address()).toBe('/archive');
      expect(auth.basePath()).toBe('');
      expect(auth.accountPath(user.id, '/archive')).toBe('/archive');
    });

    it('numbers the page of each account once there are several', async () => {
      await signInBoth();
      window.history.replaceState(null, '', '/archive?note=abc');
      await load();
      expect(address()).toBe('/u/2/archive?note=abc');
      expect(auth.basePath()).toBe('/u/2');
      expect(auth.currentPath()).toBe('/archive');
      expect(auth.pagePath('/settings/update')).toBe('/u/2/settings/update');
      expect(auth.accountPath(user.id)).toBe('/u/1/');
      expect(auth.accountPath(user.id, '/u/2/archive?note=abc')).toBe('/u/1/archive?note=abc');
      expect(auth.accountPath(user.id, '/u/2')).toBe('/u/1/');
    });

    it('loads as the account an address names, in a tab showing another', async () => {
      await signInBoth();
      window.history.replaceState(null, '', '/u/1/archive');
      await load();
      expect(auth.getSignedInUser()).toEqual(user);
      expect(auth.getAuthToken()).toBe('first-token');
      expect(address()).toBe('/u/1/archive');
      // Arriving by an address is not announced the way a notification's switch is.
      expect(sessionStorage.getItem(auth.SWITCHED_KEY)).toBeNull();
      // A new tab starts on the account last opened, and its address says which.
      window.history.replaceState(null, '', '/');
      await openTab();
      expect(address()).toBe('/u/1/');
    });

    it('keeps an address that names the only account', async () => {
      await signIn('first-token');
      window.history.replaceState(null, '', '/u/1/deck');
      await load();
      expect(auth.getSignedInUser()).toEqual(user);
      expect(address()).toBe('/u/1/deck');
      expect(auth.basePath()).toBe('/u/1');
    });

    // Browsers read a backslash as a slash, and skip tabs and line breaks.
    const starts = ['//', '///', '\\\\', '/\\', '/\t/', '\n//', '\r\n/\t/'];
    it.each(starts)('stays on this site when a page’s path starts with %j', async (start) => {
      const host = (path: string) =>
        new URL(auth.accountPath(user.id, path), 'https://catch.example').host;
      const paths = [`${start}elsewhere`, `/u/1${start}elsewhere`];
      await signIn('first-token');
      await load();
      expect(paths.map(host)).toEqual(['catch.example', 'catch.example']);
      await signIn('second-token', other);
      expect(paths.map(host)).toEqual(['catch.example', 'catch.example']);
      mocks.native.mockReturnValue(true);
      expect(paths.map(host)).toEqual(['catch.example', 'catch.example']);
    });

    it('asks to sign in for an address that names nobody signed in', async () => {
      await signInBoth();
      window.history.replaceState(null, '', '/u/7/archive?note=abc');
      await load();
      expect(auth.getSignedInUser()).toEqual(other);
      expect(address()).toBe(
        `/u/2/login?${new URLSearchParams({ redirect: '/archive?note=abc' })}`,
      );
      localStorage.clear();
      sessionStorage.clear();
      window.history.replaceState(null, '', '/u/7/');
      await load();
      expect(address()).toBe('/login');
    });

    it('gives an account its number back when it signs in again, and to nobody else', async () => {
      await signInBoth();
      auth.forgetAccount(user.id);
      await signIn('third-token', { id: 'third-user', name: '', email: 'third@example.com' });
      expect(auth.accountPath('third-user')).toBe('/u/3/');
      await signIn('first-again');
      expect(auth.accountPath(user.id)).toBe('/u/1/');
    });

    it('numbers the accounts in the order they are put in', async () => {
      await signInBoth();
      window.history.replaceState({ key: 'entry' }, '', '/u/2/archive?note=abc#top');
      await load();
      auth.reorderAccounts([other.id, user.id]);
      expect(auth.getAccounts().map(({ user }) => user.id)).toEqual([other.id, user.id]);
      expect(auth.accountPath(other.id)).toBe('/u/1/');
      expect(auth.accountPath(user.id)).toBe('/u/2/');
      // The page stays as it was and its address follows its account's new number.
      expect(auth.getSignedInUser()).toEqual(other);
      expect(window.location.href).toBe(`${window.location.origin}/u/1/archive?note=abc#top`);
      expect(window.history.state).toEqual({ key: 'entry' });
      expect(auth.basePath()).toBe('/u/1');
      expect(auth.pagePath('/deck')).toBe('/u/1/deck');
      expect(auth.currentPath()).toBe('/archive');
      // The new numbers hold when the page loads again.
      await load();
      expect(auth.getSignedInUser()).toEqual(other);
      expect(address()).toBe('/u/1/archive?note=abc');
    });

    it('moves another tab’s address when it hears of a reorder', async () => {
      await signInBoth();
      window.history.replaceState(null, '', '/u/2/archive');
      await load();
      // Another tab put the second account first.
      const accounts = auth.getAccounts();
      localStorage.setItem('catch-accounts', JSON.stringify([...accounts].reverse()));
      localStorage.setItem(
        'catch-account-numbers',
        JSON.stringify({ [other.id]: 1, [user.id]: 2 }),
      );
      auth.followAccountNumber();
      expect(address()).toBe('/u/1/archive');
      expect(auth.getSignedInUser()).toEqual(other);
    });

    it('takes any account number off the router’s paths, and adds the page’s', async () => {
      await signInBoth();
      window.history.replaceState(null, '', '/u/2/');
      await load();
      const url = (path: string) => new URL(path, window.location.origin);
      // An entry made before a reorder still names the old number.
      expect(auth.routerRewrite.input({ url: url('/u/1/archive') }).pathname).toBe('/archive');
      expect(auth.routerRewrite.input({ url: url('/u/2') }).pathname).toBe('/');
      expect(auth.routerRewrite.output({ url: url('/archive') }).pathname).toBe('/u/2/archive');
    });

    it('gives a signed-out account a number nobody has once a reorder takes its own', async () => {
      await signInBoth();
      await signIn('third-token', { id: 'third-user', name: '', email: 'third@example.com' });
      auth.forgetAccount(other.id);
      // First 1, third 3: the reorder makes them 1 and 2, and the second, signed out, moves on.
      auth.reorderAccounts(['third-user', user.id]);
      expect(auth.accountPath('third-user')).toBe('/u/1/');
      expect(auth.accountPath(user.id)).toBe('/u/2/');
      await signIn('second-again', other);
      expect(auth.accountPath(other.id)).toBe('/u/3/');
    });

    it('puts an account that signs in again back in its numbered place', async () => {
      await signInBoth();
      await signIn('third-token', { id: 'third-user', name: '', email: 'third@example.com' });
      auth.forgetAccount(other.id);
      await signIn('second-again', other);
      expect(auth.getAccounts().map(({ user }) => user.id)).toEqual([
        user.id,
        other.id,
        'third-user',
      ]);
    });

    it('has no numbers in the phone’s app', async () => {
      await signInBoth();
      mocks.native.mockReturnValue(true);
      vi.unstubAllEnvs();
      window.history.replaceState(null, '', '/archive');
      await load();
      expect(address()).toBe('/archive');
      expect(auth.accountPath(user.id)).toBe('/');
    });
  });

  it('sends the browser’s cookies only beside a token, or to sign in', async () => {
    const credentials = (path: string, headers: HeadersInit = {}) =>
      mocks.request?.({
        url: new URL(`http://server/api/auth/${path}`),
        headers: new Headers(headers),
        credentials: 'include',
      }).credentials;
    expect(credentials('get-session')).toBe('omit');
    expect(credentials('update-user')).toBe('omit');
    expect(credentials('get-session', { Authorization: 'Bearer token' })).toBe('include');
    expect(credentials('sign-in/email')).toBe('include');
    expect(credentials('sign-up/email')).toBe('include');
  });

  it('refuses to switch to an account that is not signed in', async () => {
    await signIn('first-token');
    expect(auth.activateAccount('nobody')).toBe(false);
    expect(auth.getAuthToken()).toBe('first-token');
  });
});

describe('a 401 to the question whether the session stands', () => {
  const passedOn = (path: string, headers: Record<string, string> = {}) =>
    mocks.response?.({
      request: { url: `${mocks.server()}/api/auth/${path}` },
      response: new Response(null, { status: 401, headers }),
    }).status;

  it('is no answer when a proxy gave it, so the user is kept', async () => {
    expect(passedOn('get-session')).toBe(511);
    expect(passedOn('get-session?disableCookieCache=true')).toBe(511);
  });

  it('counts when the server gave it, and so does one to anything else', async () => {
    expect(passedOn('get-session', { 'X-Catch-Protocol': '6' })).toBe(401);
    expect(passedOn('sign-in/email')).toBe(401);
  });
});
