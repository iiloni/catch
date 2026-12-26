---
paths:
  - "e2e/**"
  - "playwright.config.ts"
---

# End-to-end tests

- Run the affected specs or cases with `./scripts/dev.sh e2e <file> [--grep <pattern>]` and the
  host-scaled worker count (`E2E_WORKERS` overrides it). Reserve `--workers=1` for low-memory hosts
  or isolating a flaky test. When to run Firefox or the full suite is in `docs/ci.md`.
- Import `test`, `expect` and Playwright types from `./fixtures` in E2E specs. Its browser
  fixture restarts app loads that Chromium drops with `net::ERR_NETWORK_CHANGED` when
  another stack changes the host's networks. The app retries its own data requests.
- E2E setup goes through `e2e/helpers.ts`: `signUp` makes the account through the API, and
  `seedNotes` adds the notes a test is not about writing.
- Open and reload the app with `openApp` and `reloadApp` (`e2e/helpers.ts`). `page.goto` returns
  before the app has drawn anything, so the wait after it needs `APP_LOAD_TIMEOUT` rather than
  the default five seconds. So does a wait for the editor of a note opened by its address.
- An element is visible before its
  animation ends, so a raw pointer gesture (`page.mouse`, CDP touch) first waits for its target
  to arrive (`settledBox`, `openDeck`, `waitForPageTransition`). A CDP touch lifted while still
  moving is a fling to Chrome, which drops the click of the next tap; rest before `touchEnd`.
- BlockNote is lazy-loaded (`LazyNoteEditor`). E2E tests must wait for the editor to be
  focused before typing.
- `NoteGrid` renders only cards near the viewport, so a note's card may not be in the DOM.
  A card builds its actions (and their tooltips) on hover or focus; E2E tests hover a card
  before clicking its toolbar.
- An E2E test that only uses `request` is tagged `@api` and runs once in the `api` project
  instead of once per layout. A test of behavior no layout changes (sync, the outbox,
  importers) skips one layout with `test.skip(isMobile, reason)`, provided another test in the
  file still drives the same screens on both.
- The dev server has no service worker, so a page cannot load code offline in development.
  E2E tests for offline behavior block `/api` instead, or warm lazy chunks before going offline.
- Dev stacks set `REGISTRATION=open`; production needs an invite after the first account.
- Traces slow every E2E test, so only the rerun of a failed test records one
  (`playwright.config.ts`). A test that passes on its rerun is reported as flaky, which fails CI.
