/**
 * The app icon a reminder's Web Push notification wears (ADR 0018). Shared with `sw.ts`, so it
 * imports nothing the worker cannot load.
 */

import { APP_ICONS, type AppIcon, appIconBase, defaultAppIcon } from './appIconChannels';

// The page's app icon choice lives in local storage, which a service worker cannot read, so
// the page keeps a copy where the worker can find it.
const CACHE = 'catch-notification-icon';
const KEY = '/__catch/notification-icon';

/** Tells the service worker which app icon this device shows, for its notifications. */
export async function rememberNotificationIcon(icon: AppIcon) {
  try {
    const cache = await caches.open(CACHE);
    await cache.put(KEY, new Response(icon));
  } catch {
    // No Cache API (an insecure origin, a private window): notifications keep the build's icon.
  }
}

/** The app icon the page last showed, as `rememberNotificationIcon` kept it; null if none. */
export async function rememberedNotificationIcon(): Promise<AppIcon | null> {
  try {
    const cache = await caches.open(CACHE);
    const kept = await (await cache.match(KEY))?.text();
    return APP_ICONS.find((icon) => icon === kept) ?? null;
  } catch {
    return null;
  }
}

/**
 * The precached artwork a notification shows for the page's icon: the build's default when
 * there is none, or it is Dev's on a released build, which never wears that.
 */
export function notificationIconUrl(
  precachedUrls: readonly string[],
  shown: AppIcon | null,
  devBuild: boolean,
) {
  const fallback = defaultAppIcon(devBuild);
  const icon = shown && (devBuild || shown !== 'dev') ? shown : fallback;
  // The precache lists paths relative to the worker, which sits at the root.
  const find = (wanted: AppIcon) => {
    const path = `${appIconBase(wanted)}/pwa-192x192.png`.slice(1);
    return precachedUrls.find((url) => url.replace(/^\//, '') === path);
  };
  return find(icon) ?? find(fallback);
}
