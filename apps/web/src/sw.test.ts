import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberNotificationIcon } from '@/lib/notificationIcon';
import { memoryCaches } from '@/test/cacheStorage';

vi.mock('workbox-core', () => ({ clientsClaim: vi.fn() }));
vi.mock('workbox-expiration', () => ({ ExpirationPlugin: class {} }));
vi.mock('workbox-precaching', () => ({
  cleanupOutdatedCaches: vi.fn(),
  createHandlerBoundToURL: vi.fn(),
  precacheAndRoute: vi.fn(),
}));
vi.mock('workbox-routing', () => ({ NavigationRoute: class {}, registerRoute: vi.fn() }));
vi.mock('workbox-strategies', () => ({ CacheFirst: class {} }));
vi.mock('./lib/shareInbox', () => ({ captureWebShare: vi.fn() }));

const listeners = new Map<string, (event: unknown) => void>();
const showNotification = vi.fn();
const scope = {
  // Every build precaches each channel's artwork, for the app icon picker.
  __WB_MANIFEST: [
    { url: 'pwa-192x192.png', revision: '1' },
    { url: 'notification-badge.png', revision: '1' },
    { url: 'preview/pwa-192x192.png', revision: '1' },
    { url: 'dev/pwa-192x192.png', revision: '1' },
  ],
  location: new URL('https://catch.example/'),
  addEventListener: (type: string, listener: (event: unknown) => void) =>
    listeners.set(type, listener),
  registration: { showNotification },
};

/** Delivers a push message, as the browser does, and gives the notification's options. */
async function push(data: unknown) {
  let shown: unknown;
  listeners.get('push')?.({
    data: { json: () => data },
    waitUntil: (promise: unknown) => {
      shown = promise;
    },
  });
  await shown;
  return showNotification.mock.lastCall?.[1];
}

beforeAll(async () => {
  vi.stubGlobal('self', scope);
  await import('./sw');
});
beforeEach(() => {
  vi.stubEnv('CATCH_CHANNEL', 'preview');
  vi.stubGlobal('caches', memoryCaches().caches);
  showNotification.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('a reminder’s push message', () => {
  const reminder = { title: 'Call the bank', body: 'Today', noteId: 'note', userId: 'ada' };

  it('shows the reminder as the note and account it is for', async () => {
    expect(await push(reminder)).toEqual({
      body: 'Today',
      icon: 'pwa-192x192.png',
      badge: 'notification-badge.png',
      tag: 'note',
      renotify: true,
      data: { noteId: 'note', userId: 'ada' },
    });
    expect(showNotification.mock.lastCall?.[0]).toBe('Call the bank');
  });

  it('wears the app icon the page shows, read at each push', async () => {
    await rememberNotificationIcon('preview');
    expect((await push(reminder)).icon).toBe('preview/pwa-192x192.png');
    await rememberNotificationIcon('stable');
    expect((await push(reminder)).icon).toBe('pwa-192x192.png');
  });

  it('wears Dev’s icon on dev builds, and their other choices', async () => {
    vi.stubEnv('CATCH_CHANNEL', 'dev');
    expect((await push(reminder)).icon).toBe('dev/pwa-192x192.png');
    await rememberNotificationIcon('stable');
    expect((await push(reminder)).icon).toBe('pwa-192x192.png');
  });

  it('still shows without the Cache API', async () => {
    vi.stubGlobal('caches', undefined);
    expect((await push(reminder)).icon).toBe('pwa-192x192.png');
  });
});
