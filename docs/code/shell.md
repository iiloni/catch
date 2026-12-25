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
Gallery's header. The server's part is only invites (`lib/invites.ts`, ADR 0015).

## Updates

`lib/webUpdates.ts` and `WebUpdatePrompt/` update the web app; `lib/updates.ts` and
`AppUpdatePrompt/` the Android app. `lib/useUpdateReloadBlocked.ts` holds a reload back while a
draft is open.
