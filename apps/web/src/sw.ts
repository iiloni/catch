/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';
import { notificationIconUrl, rememberedNotificationIcon } from './lib/notificationIcon';
import { captureWebShare } from './lib/shareInbox';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: { url: string; revision: string | null }[];
};

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

type Route = { condition: { urlPattern: string }; source: 'network' | 'fetch-event' };
/** Not in TypeScript's types, nor in every browser. */
type RoutingEvent = ExtendableEvent & { addRoutes?: (routes: Route[]) => Promise<void> };

// What the page asks of the server goes past the worker, which has no answer to it. To let a new
// build take over, Chromium stops the old worker. A request that reaches it in that moment starts
// it again, and the new one then waits for good (`reloadForWebUpdate`).
self.addEventListener('install', (event: RoutingEvent) => {
  const route = (urlPattern: string, source: Route['source']): Route => ({
    condition: { urlPattern },
    source,
  });
  const routes = event.addRoutes?.([
    // The first match counts. Previews keep their pictures offline (below).
    route('/api/link-previews/assets/*', 'fetch-event'),
    route('/api/*', 'network'),
    route('/build.json', 'network'),
  ]);
  // Without them the app still opens offline, so a browser that turns them down installs it too.
  if (routes) event.waitUntil(routes.catch(() => {}));
});
clientsClaim();
cleanupOutdatedCaches();
const precached = self.__WB_MANIFEST;
const precachedUrls = precached.map((entry) => (typeof entry === 'string' ? entry : entry.url));
// Android's status bar shows this in place of the browser's own icon, drawn from its alpha alone.
const badge = precachedUrls.find((url) => url.endsWith('notification-badge.png'));
precacheAndRoute(precached);
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), { denylist: [/^\/api\//] }),
);
registerRoute(
  ({ url }) => url.pathname.startsWith('/api/link-previews/assets/'),
  new CacheFirst({
    cacheName: 'link-preview-assets',
    plugins: [
      new ExpirationPlugin({ maxEntries: 1000 }),
      {
        cacheWillUpdate: async ({ response }) =>
          response.status === 0 || response.status === 200 ? response : null,
      },
    ],
  }),
);

registerRoute(
  ({ url }) => url.origin === self.location.origin && url.pathname === '/share',
  async ({ request }) => {
    try {
      const id = await captureWebShare(await request.formData());
      return Response.redirect(new URL(`/share?id=${id}`, self.location.origin).href, 303);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Could not store the shared content on this device.';
      return Response.redirect(
        new URL(`/share?error=${encodeURIComponent(message)}`, self.location.origin).href,
        303,
      );
    }
  },
  'POST',
);

// Reminders arrive as Web Push messages from the Catch server (ADR 0018).
function pushMessage(event: PushEvent) {
  let data: unknown = null;
  try {
    data = event.data?.json();
  } catch {
    // Not ours, or not JSON. iOS withdraws push from an app that shows nothing for a message.
  }
  const field = (name: string) => {
    const value =
      data && typeof data === 'object' ? (data as Record<string, unknown>)[name] : undefined;
    return typeof value === 'string' ? value : null;
  };
  return {
    title: field('title') ?? 'Catch',
    body: field('body') ?? '',
    noteId: field('noteId'),
    userId: field('userId'),
  };
}

self.addEventListener('push', (event) => {
  event.waitUntil(showReminder(pushMessage(event)));
});

async function showReminder({ title, body, noteId, userId }: ReturnType<typeof pushMessage>) {
  // Every build precaches each channel's icons. Which one the page shows is read at each push,
  // so a change in Settings applies to the next reminder.
  const icon = notificationIconUrl(
    precachedUrls,
    await rememberedNotificationIcon(),
    import.meta.env.CATCH_CHANNEL === 'dev',
  );
  // `renotify` is in browsers but not yet in TypeScript's types.
  const options: NotificationOptions & { renotify: boolean } = {
    body,
    icon,
    badge,
    // A reminder that rings again replaces its last notification instead of stacking.
    tag: noteId ?? 'catch',
    // And alerts again when it does, which a replaced notification otherwise would not.
    renotify: true,
    // Whose note it is: the browser may be signed in to several accounts (ADR 0019).
    data: { noteId, userId },
  };
  await self.registration.showNotification(title, options);
}

/**
 * The window showing an account, when several are open: tabs can show different accounts
 * (ADR 0019), and a reminder is best opened where its account already is.
 */
async function windowShowing(windows: WindowClient[], userId: string) {
  const answers = await Promise.all(
    windows.map(
      (client) =>
        new Promise<WindowClient | null>((resolve) => {
          const channel = new MessageChannel();
          // A page that is still loading, or from before it could answer, says nothing.
          const timer = setTimeout(() => resolve(null), 300);
          channel.port1.onmessage = (message) => {
            clearTimeout(timer);
            resolve(message.data === userId ? client : null);
          };
          client.postMessage({ type: 'WHICH_ACCOUNT' }, [channel.port2]);
        }),
    ),
  );
  return answers.find((client) => client !== null) ?? null;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const noteId: unknown = event.notification.data?.noteId;
  const userId: unknown = event.notification.data?.userId;
  // A page that loads with `account` makes that account the one in use before it starts.
  const account = typeof userId === 'string' ? `&account=${encodeURIComponent(userId)}` : '';
  const path = typeof noteId === 'string' ? `/?note=${encodeURIComponent(noteId)}${account}` : '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Only the signed-in app listens for the message; a window at sign-in or setup does not.
      const outside = (client: WindowClient) =>
        /^(\/u\/\d+)?\/(login|setup|share|capture)\b/.test(new URL(client.url).pathname);
      const inside = windows.filter((client) => !outside(client));
      const showing =
        typeof userId === 'string' && inside.length > 1
          ? await windowShowing(inside, userId).catch(() => null)
          : null;
      const open = showing ?? inside[0] ?? windows[0];
      if (!open) {
        await self.clients.openWindow(path);
        return;
      }
      await open.focus();
      if (outside(open)) {
        await open.navigate(path).catch(() => self.clients.openWindow(path));
        return;
      }
      // Navigating would reload the app; it opens the note itself.
      if (typeof noteId === 'string') open.postMessage({ type: 'OPEN_NOTE', noteId, userId });
    })(),
  );
});
