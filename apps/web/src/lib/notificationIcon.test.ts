import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryCaches } from '@/test/cacheStorage';
import {
  notificationIconUrl,
  rememberedNotificationIcon,
  rememberNotificationIcon,
} from './notificationIcon';

afterEach(() => vi.unstubAllGlobals());

describe('reminder notification icons', () => {
  // As vite-plugin-pwa lists them: relative to the worker, every channel's artwork in one build.
  const precached = [
    'apple-touch-icon.png',
    'dev/pwa-192x192.png',
    'dev/pwa-512x512.png',
    'preview/pwa-192x192.png',
    'pwa-192x192.png',
    'pwa-512x512.png',
  ];

  it('show the artwork of the icon the page shows', () => {
    expect(notificationIconUrl(precached, 'stable', false)).toBe('pwa-192x192.png');
    expect(notificationIconUrl(precached, 'preview', false)).toBe('preview/pwa-192x192.png');
    expect(notificationIconUrl(precached, 'stable', true)).toBe('pwa-192x192.png');
    expect(notificationIconUrl(precached, 'dev', true)).toBe('dev/pwa-192x192.png');
  });

  it("keep the build's default before the page has said, and never Dev's on a release", () => {
    expect(notificationIconUrl(precached, null, false)).toBe('pwa-192x192.png');
    expect(notificationIconUrl(precached, null, true)).toBe('dev/pwa-192x192.png');
    expect(notificationIconUrl(precached, 'dev', false)).toBe('pwa-192x192.png');
  });

  it("fall back to the build's default when the artwork is not precached", () => {
    expect(notificationIconUrl(['/pwa-192x192.png'], 'preview', false)).toBe('/pwa-192x192.png');
    expect(notificationIconUrl([], 'stable', false)).toBeUndefined();
  });

  it('reach the service worker through the Cache API', async () => {
    const { caches, stores } = memoryCaches();
    vi.stubGlobal('caches', caches);
    expect(await rememberedNotificationIcon()).toBeNull();
    await rememberNotificationIcon('preview');
    expect(await rememberedNotificationIcon()).toBe('preview');
    await rememberNotificationIcon('stable');
    expect(await rememberedNotificationIcon()).toBe('stable');
    for (const store of stores.values()) for (const key of store.keys()) store.set(key, 'nonsense');
    expect(await rememberedNotificationIcon()).toBeNull();
  });

  it('do without the Cache API', async () => {
    vi.stubGlobal('caches', undefined);
    await expect(rememberNotificationIcon('stable')).resolves.toBeUndefined();
    expect(await rememberedNotificationIcon()).toBeNull();
  });
});
