import '@fontsource-variable/bricolage-grotesque/standard.css';
import '@fontsource-variable/figtree';
import { Capacitor } from '@capacitor/core';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { onAccountNumberChange, routerRewrite } from './lib/auth';
import { pageTransition } from './lib/dockState';
import { rememberHomePage, restoreHomePage } from './lib/homePage';
import { startKeyboardTracking } from './lib/keyboard';
import { keepScrollAcrossNotes } from './lib/openNote';
import { keepStorageCopy } from './lib/storageCopy';
import { unfinishedSignOuts } from './lib/unfinishedSignOuts';
import { initializeWebUpdates } from './lib/webUpdates';
import { prepareInitialWidgetLaunch } from './lib/widgetLaunch';
import { routeTree } from './routeTree.gen';
import './styles.css';

document.documentElement.dataset.platform = Capacitor.getPlatform();
const switchingWidgetAccount = await prepareInitialWidgetLaunch();
restoreHomePage();

const router = createRouter({
  routeTree,
  // A page of one of several accounts is at `/u/<number>/…` (ADR 0019); routes never say so.
  // Not a `basepath`, which is fixed: reordering the accounts changes the number.
  rewrite: routerRewrite,
  // Pages slide in the direction of travel (see the view transition styles in styles.css).
  // Without transition types the router would cross-fade every navigation, opening notes too.
  defaultViewTransition: CSS.supports('selector(:active-view-transition-type(a))')
    ? {
        types: ({ fromLocation, toLocation }) =>
          pageTransition(fromLocation?.pathname, toLocation.pathname),
      }
    : false,
});

// A rewrite the router has not seen makes it parse the address again and its links rebuild
// theirs, now with the account's new number.
onAccountNumberChange(() => router.update({ ...router.options, rewrite: { ...routerRewrite } }));

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

keepScrollAcrossNotes(router);
router.subscribe('onResolved', ({ toLocation }) => rememberHomePage(toLocation.pathname));
startKeyboardTracking();
initializeWebUpdates();
keepStorageCopy();
// Also on the sign-in page, which does not load the accounts' code otherwise.
if (unfinishedSignOuts().length > 0)
  void import('./lib/accounts').then(({ finishSignOuts }) => finishSignOuts());

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

if (!switchingWidgetAccount)
  createRoot(root).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
