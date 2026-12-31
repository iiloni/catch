# The app's shell: where the code is

A map of what surrounds the pages. [The index](README.md) says how paths are shortened.

Decisions: ADR 0003 (look, navigation, motion), 0011 (admin settings), 0019 (several accounts).

## Dock, header and page motion

`Dock/` holds the tabs and the compose button; with a note open it shows `NoteDock/` instead
([notes.md](notes.md)). Distant components share its state through the small stores in
`lib/dockState.ts`, which also decides each page transition (`pageTransition`). `lib/dockScroll.ts`
hides it while scrolling. `GallerySwitcher/` is the menu above the Gallery tab.

`MainPagePager/` owns the Deck, Gallery and Search views (`routes/_app/-pages`) and slides between
them; the three route files only select their addresses. Other routes use View Transitions.
`PageHeader/` draws the title and the corner toolbars. `lib/scrollBounce.ts` bounces every scroller,
and `PagePull/` handles the pull at the top of a page.

## The syncing pill

"Syncing…" says that newer changes from other devices may still arrive. `lib/catchUp.ts` knows it from
the requests that each table's stream makes, which `lib/shapeFetch.ts` passes through it unchanged, and
from when their rows are on screen (`Stream.shown` in `lib/shapeLog.ts`):

- Electric's client asks without `live` until a stream has everything, and once more on a return from
  the background. Requests with `live`, and the changes they bring, do not count.
- After a lost connection it asks with `live`, which the server answers at once if it has a change and
  holds if not. A table that failed is first asked for without it, mostly (`lib/shapeFetch.ts`), and says
  at once how far it is. Four seconds of silence count as "nothing new", from when the request has left
  (`sent`, from `lib/compatibility.ts`).
- Notes count from the start. Every other table counts from its first request, as pages start them when
  they need them, and no longer once its collection is cleaned up (`Stream.onStopped`) or the server
  refuses its shape.
- It shows after 0.8 seconds, stays at least as long, and gives up on a table after a minute without any answer.

One display speaks at a time. `SyncIndicator/` in the page header takes precedence over it (signed out,
an update, offline, a blocked change). With a note open, `SaveStatus/` in its header says it, and says
"Synced" only once nothing is on its way either (`catchUp.useMissing`). Otherwise `SyncingPill/` draws
the same pill above the dock, and tells a screen reader once per page load. The vault's two tables count
like any other, and the pill never says which table it waits for. Tests: `lib/catchUp.test.ts`,
`e2e/syncingPill.spec.ts`.

## Split view

On wide screens an open note sits in a pane beside the page. `lib/splitView.ts` decides when a page
can split and holds the widths, and `SplitHandle/` resizes them. Fixed UI follows `--note-pane`.

## Launch

`lib/launchScreen.ts` and `MainActivity.java` keep Android's launch screen up until the first page
has its notes. `lib/homePage.ts` reopens an installed app on its last page, and `GpuWarmup/` draws
its samples just after launch.

## Keyboard and system bars

`lib/keyboard.ts` sets `--keyboard`, from `KeyboardInsetsPlugin.java` on Android and the browser's
viewport elsewhere. `lib/backButton.ts` closes the newest open overlay on Android Back.

## Settings

`SETTINGS_TABS` in `lib/settings.ts` lists the pages; the desktop list (`SettingsLayout/`) and the
dock's picker (`SettingsTabPicker/`) both read it. Each page is a route file in
`routes/_app/settings/`, built from `SettingsSection/`.

## Several accounts

`lib/auth.ts` keeps the device's list of accounts, the page's own account and the account numbers in
addresses. `lib/accounts.ts` switches and signs out, and `AccountSwitcher/` is the avatar in the
Gallery's header. `lib/signOutMark.ts` tells the tabs that an account is signing out, or has its unsent
changes counted, and `lib/signOutLock.ts` which tab does it. `SignOutDialog/` asks, for the list and for
Settings. The server's part is only invites (`lib/invites.ts`, ADR 0015).

## Updates

`lib/webUpdates.ts` and `WebUpdatePrompt/` update the web app; `lib/updates.ts` and
`AppUpdatePrompt/` the Android app. `lib/useUpdateReloadBlocked.ts` holds a reload back while a
draft is open.
