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
  Playwright's own `click` waits by itself, but can scroll the page when it tries again. Use
  `settledBox` before it too when the test depends on where the page is scrolled.
- BlockNote is lazy-loaded (`LazyNoteEditor`). E2E tests must wait for the editor to be
  focused before typing.
- `NoteGrid` renders only cards near the viewport, so a note's card may not be in the DOM.
  A card builds its actions (and their tooltips) on hover or focus; E2E tests hover a card
  before clicking its toolbar.
- An E2E test that only uses `request` is tagged `@api` and runs once in the `api` project
  instead of once per layout. A test of behavior no layout changes (sync, the outbox,
  importers) skips one layout with `test.skip(isMobile, reason)`, provided another test in the
  file still drives the same screens on both.
- **CI runs the tests against a production build**, and `./scripts/dev.sh e2e` runs them against
  the development server, so a test has to pass on both. When one fails only in CI, run it with
  `./scripts/dev.sh e2e-production <file>` (`docs/ci.md`, "The production build").
- A test can `import('/src/lib/notes.ts')` inside `page.evaluate`. The build has a file at each path
  that a file in `e2e` names (`scripts/e2e-source.ts`): write it as a plain string in single quotes.
- To hold, drop or count a request for the app's own code, match it with `codeOf` in `e2e/builds.ts`,
  since a build has other file names. Assert that the request came, or the test passes without
  testing anything once the name changes.
- Tag a test `@development` only when a build can't run it, and write the reason above it.
- **Cut the server off with `cutOffServer` in `e2e/serverConnection.ts`**, not with `page.route` or
  `setOffline` alone. A build holds a request per table open for up to 20 seconds, which still brings
  what another device changes. A page that has not loaded yet has none open, so there `page.route` is
  enough, as `setOffline` is while nothing else changes anything. After a route that changes what the
  tables get, call `endOpenRequests`, or the app asks only 20 seconds later. `answerEverySecond` is for
  a test that needs a table read again and again.
- Tests block the service worker, so a page cannot load code offline: cut off `/api` alone, or load
  lazy code before going offline. Only the service worker's own test in `e2e/sharing.spec.ts` allows it.
- A build's security policy blocks `eval` and `new Function` in the page.
- Both stacks set `REGISTRATION=open`; a real server needs an invite after the first account.
- Traces slow every E2E test, so only the rerun of a failed test records one
  (`playwright.config.ts`). A test that passes on its rerun is reported as flaky, which fails CI.
