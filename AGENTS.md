# Catch — agent guide

Catch is a self-hosted, offline-first alternative to Google Keep. It ships as a
web app (installable PWA) and a native Android app built from the same code.

Read `docs/decisions/` before changing architecture. If a decision there no
longer holds, update it in the same change rather than working around it.

## Layout

| Path | What lives there |
| --- | --- |
| `apps/web` | Vite + React SPA, TanStack Router (file routes in `src/routes`), TanStack DB, Tailwind v4 + shadcn/ui. Also the Capacitor Android project (`android/`). |
| `apps/server` | Hono API on Node. Better Auth, Drizzle (Postgres), Electric shape proxy. Serves the built web app in production. |
| `apps/site` | The public site at `catchnotes.site` (ADR 0020): Next.js and Fumadocs, built as static files. Marketing page, `/docs` (MDX in `content/docs`) and `/changelog`. Shares nothing with the app at runtime. |
| `packages/shared` | Zod schemas, types and pure helpers used by both apps. Exported as TypeScript source (no build step). |
| `e2e` | Playwright tests that drive the real app against the dev database. |
| `docs/decisions` | Short architecture decision records. |

## Commands

Development runs in Docker, one isolated stack per Git worktree (see `WORKTREES.md`).
Always go through `./scripts/dev.sh` from the checkout you are working in; it targets that
checkout's stack. Never hard-code container or project names.

- `./scripts/dev.sh up`: start this worktree's stack and print its URL. Hot reload is on.
- `./scripts/dev.sh check`: lint, typecheck, unit tests, build. **Must pass before you finish.**
- `./scripts/release.sh <stable|preview> <major|minor|patch> [--dry-run]`: tag HEAD locally.
  Use `stable promote [preview-tag]` to preserve a tested preview's version and commit.
  See `docs/releases.md`; pushing a tag explicitly can trigger release builds.
- `./scripts/release.sh changelog [tag] [--all] [--json]`: release notes derived from tags and
  commits (ADR 0017); no tag means the unreleased commits on HEAD. Commit subjects and
  `BREAKING CHANGE:` footers are published in them.
- `./scripts/dev.sh e2e <file> [--grep <pattern>]`: targeted Playwright tests
  against this worktree's stack. Select the affected specs or cases; see the E2E policy below.
- `E2E_FIREFOX=1 ./scripts/dev.sh e2e <file> [--grep <pattern>] --project=firefox`:
  targeted Firefox tests. Install its browser once with `pnpm exec playwright install firefox`.
- `check`, `test`, `build` and `e2e` take turns across every worktree on the machine, in a
  slot queue shared with the companion repos (`WORKTREES.md`): a run waits for a free slot
  and prints what it is waiting for. Give these commands a
  long timeout or run them in the background, and let a waiting one wait. Do not go around
  the queue by calling `playwright test` or the container's `pnpm check` directly.
- `./scripts/dev.sh generate`: create a migration after editing `apps/server/src/db/schema.ts`.
  Commit the generated SQL and journal.
- `./scripts/dev.sh site`: run the public site with hot reload and print its URL. It is not
  part of the stack and does not need it running; `check` lints, typechecks and builds it.
- `./scripts/dev.sh screenshots` (host): recapture the site's app screenshots, in light and
  dark, from this worktree's running stack. Commit the changed pictures.
- `./scripts/dev.sh logs app`, `psql`, `shell`, `seed`, `reset -y`: see `./scripts/dev.sh help`.
- `./scripts/dev.sh backup <create|list|inspect|restore|...>`: the server backup tool against
  this worktree's stack. `scripts/backup.sh` and `scripts/update.sh` are the production host
  wrappers (see `docs/backups.md`); do not run them against a dev stack.
- `pnpm format` (host): apply Biome formatting and import sorting.
- `./scripts/dev.sh android [--static] [--usb]` (host): install Catch Dev on a connected
  phone. By default it loads Vite with live reload; `--static` bundles the frontend while
  using this worktree's HTTP API. Static installs need rerunning after web or native changes.
  Live reload runs until Ctrl+C. On Linux, `down`, `destroy` and worktree removal use
  `/proc` to stop it. On other hosts, stop it with Ctrl+C before teardown.
  `--usb` reaches the backend through adb instead of Tailscale in either mode.
- `pnpm --filter @catch/web android:sync` (host): build the web app into the Android project.

Seeded logins: `admin@example.com` / `adminadmin` and `user@example.com` / `userpassword`.

### Pull requests and CI

- For new features and code fixes, use a draft PR targeting `main` by default unless the
  user explicitly requests a different workflow. Work in the assigned checkout; if it is
  on `main`, create a feature branch there. If the assigned checkout is on a worktree
  placeholder branch (e.g. `t3/<id>`), rename it to a semantic name — `<type>/<short-description>`
  using the Conventional Commit type as prefix (e.g. `docs/squash-merge-policy`) — before
  opening the PR, so CI runs once against the final name.
  Commit and push reviewable changes, open the
  draft PR and include its link in progress updates. Reuse an existing PR for the branch
  rather than creating a duplicate. Read-only questions do not require a PR.
- Assign the PR to its creator by default. With `gh pr create`, use `--assignee @me`;
  when reusing an existing PR, check its author and add that author as an assignee.
- Add a small set of existing descriptive labels when opening the draft: `enhancement`
  for features or improvements, `bug` for defect fixes, `documentation` for substantive
  documentation changes, `accessibility` for accessibility work and `maintenance` for CI,
  build tooling, dependencies, refactoring or test infrastructure. Choose labels that
  reflect the actual scope; do not create new labels or apply unrelated issue-status
  labels during routine PR work. Descriptive label edits neither restart tests nor authorize
  merging. Only `run e2e` and `merge on pass` affect CI.
- Iterate on the draft without `merge on pass`. Regular checks run on updates.
  Run targeted local E2E for affected behavior with the host-scaled worker count (four on
  hosts with at least 12 logical CPUs and 24 GiB of RAM, two otherwise and in CI;
  `E2E_WORKERS` overrides it). Reserve `--workers=1` for low-memory hosts or isolating a
  flaky test. Do not run the full local E2E suite as a routine finishing check.
  Also run the affected cases in Firefox when changing navigation/transitions, scrolling or
  fixed/sticky layers, focus/keyboard handling, or browser APIs with different engine support,
  and whenever a bug is reported in Firefox or a Firefox-based browser such as Zen. Keep
  this targeted; ordinary features and the default Chromium/Android checks do not need a
  second full suite. Report the tested browser version and any remaining coverage limits.
  For visual rendering bugs, verify painted frames rather than computed CSS alone. Firefox's
  screenshot API can omit active view transitions; use an isolated display recording for
  those transitions (see `docs/ci.md`).
  Request an early full suite only for sweeping changes that benefit from broad regression
  coverage (for example, shared navigation, sync or test infrastructure changes), or when
  the user explicitly requests one. Offload it to GitHub by adding `run e2e` to the draft
  with `gh pr edit <number> --add-label 'run e2e'`; agents may do this without merge approval.
  For other changes, `merge on pass` requests the tests selected for the entire PR.
  `run e2e` forces the full suite, including on later pushes while it remains.
  After the requested E2E jobs finish, inspect their results and remove `run e2e` with
  `gh pr edit <number> --remove-label 'run e2e'` if upcoming commits do not need another
  full run. Keep it while fixing E2E failures or iterating on sweeping changes that still
  warrant full coverage, and reapply it later when another full run is justified.
  Wait until the run finishes before removing it. CI label changes cancel superseded runs.
  `run e2e` requests tests only: keep the PR a draft and do not enable auto-merge or merge
  without separate approval. See `docs/ci.md` for repository setup and commands.
- Use the AI review process below when the developer requests or approves a review,
  or has applied `ai review`. Recommend a review for changes to the areas listed
  there, but wait for developer approval before requesting it. The label is advisory
  and does not authorize merging.
- A PR without `merge on pass` deliberately fails `validation`, even if `run e2e` tests
  pass; require that check in branch protection so testing alone cannot permit merging.
  `merge on pass` means functionality and design are approved and authorizes merging
  once required checks pass. The gate rechecks approval for the tested head and can
  reuse a verified full draft run on the same PR merge commit.
- CI lints and typechecks the workspace and runs script tests. For isolated web, server
  or site source changes, it tests and builds that package. Changes limited to ordinary
  added or modified `e2e/*.spec.ts` files run those files in all applicable projects.
  Shared inputs, CI tooling and ambiguous diffs get full coverage. See `docs/ci.md`.
- A change confined to E2E-exempt paths runs `check` and skips E2E, on its PR and on
  a single-commit push to `main`. The list in `scripts/change-scope.ts` covers documentation (`docs/`, root and
  `branding/` Markdown, the PR template, `LICENSE`, `.gitignore`, `cubic.yaml`), the
  `release.yml`, `site.yml`, `tag-release.yml`, `promote-release.yml` and `ai-review.yml`
  workflows, and `scripts/release-workflows.test.ts`. It still needs `merge on pass` to
  pass `validation`. Every changed path must be exempt; `ci.yml`, other scripts and app,
  image or E2E inputs still require E2E. The `run e2e` label overrides the exemption
  and requests the full suite.
- After the user approves functionality and design for merging, mark the PR ready and add
  `merge on pass`. Fix failures with the label left in place, then squash-merge. If a fix changes the approved functionality or design, disable pending
  auto-merge, return the PR to draft, remove the label and obtain renewed approval.
  The local `./scripts/dev.sh check` requirement still applies.
- Once the user approves the feature for `merge on pass`, shut down this worktree's dev
  stack with `./scripts/dev.sh down` from this checkout. Approval means the user is done
  manually testing the feature, so free those resources while CI runs. If failed tests
  need local investigation or fixes, bring it back with `./scripts/dev.sh up`, then run
  `./scripts/dev.sh down` again when the local work and checks are finished.
- A PR does not have to be up to date with `main` to merge: its checks ran on GitHub's
  merge of the branch with `main` as it stood then, and a passing result stays valid when
  other PRs land. Do not update the branch just because `main` advanced, since every
  update reruns the selected tests. After a squash, `main` can reuse the PR results only
  for the same tested parent and tree with proof of the required jobs. Releases still
  need full CI on the exact tagged commit, or from its PR on the same parent and tree.
- When validation passes, look at what reached `main` since the branch last included it
  (`git fetch origin main`, then `git diff --stat HEAD...origin/main`) before merging. If
  none of it touches the files or the behavior your PR changes, squash-merge as it is (`gh pr merge <number> --squash`;
  the repo ruleset only allows squash merges). If it
  does, or the branch conflicts, merge `main` into the branch yourself, read how the two
  changes combine, fix what does not fit, run targeted checks and push; that update is
  worth the rerun. Squash-merge by hand after this look rather than enabling auto-merge ahead
  of it. Also update to pick up a fix for a failure that came from `main`.
- After approval, monitor the latest commit's checks (`gh pr checks <number> --watch`),
  investigate failures, fix them and push updates until required validation passes.
  Continue through the authorized squash-merge and verify the PR is actually merged, then update
  local `main` and clean up the worktree. Opening a PR or enabling auto-merge alone does
  not complete the task.
- Your task ends with your PR merged. Do not watch `main` CI afterwards or take on a
  failure there: a red `main` only blocks releasing that commit, and the user starts an
  agent for it when needed. Do not fix a failure that comes from `main` inside an
  unrelated PR; report it instead.
- Write PR descriptions for a reviewer who has not seen the conversation. Lead with the
  feature, improvement or fix and what it enables or changes. Include motivation or a
  before/after example when useful; a linked issue is optional.
  Summarize the final scope, relevant validation (passed, failed or still pending) and
  material limitations. Scale detail to the change: simple PRs need only a short paragraph
  plus validation. Use a Conventional Commit title, update the title/description when scope
  changes and use `.github/pull_request_template.md` for the body, including when creating
  PRs through a CLI or API. Fill its sections, remove instructional comments and omit empty
  optional review notes. Omit conversation history or abandoned approaches unless they
  explain a review-relevant tradeoff. Report screenshots or recordings for visual changes
  when available; link relevant issues and docs.

### AI code review

- AI review is advisory and never required for merging unless the developer requires
  it. Recommend one to the developer when the PR changes any of:
  - API requests/responses, synced shapes, note encoding or write/replay behavior
    (anything ADR 0013 covers), or the protocol version;
  - auth, sessions, invites, admin guards, the CSP, `safeFetch` or shape-proxy
    user filters and column allowlists;
  - the Drizzle schema or a migration, or backup/restore code;
  - the outbox, local persistence (`localStore.ts`, `schemaVersion`) or device
    migrations;
  - CI, release or deployment workflows and scripts.

  Skip it for docs-only, test-only, formatting, copy and styling changes, and for
  small fixes confined to one component, unless the developer asks. When unsure,
  explain in a progress update whether you recommend a review and why.
- Follow `docs/ai-reviews.md`. Finish the implementation and local checks before
  recommending a review, and explain which criteria it meets. Applying or reapplying
  `ai review` requires explicit developer approval for that review, and so does
  posting `@cubic-dev-ai review this PR`. A developer's request for a review, or
  their applying the label, authorizes it; if they already applied the label,
  inspect that request before creating another. Do not request a review on every
  push or treat a label left on a PR as approval for another full review.
- Approval of an AI review on a PR (including the developer applying `ai review`)
  also covers follow-up incremental reviews (`@cubic-dev-ai incremental review`)
  after meaningful fixes on that PR; request those without asking again. Every
  further full review needs its own explicit developer approval. Recommend at most
  one full review per PR on your own initiative, before asking for merge approval.
  A developer-requested or approved review, and any incremental review requested
  under it, must complete before merging; report it as pending if cubic has not
  completed after a reasonable wait.
- Wait for cubic's completed review and read its summary, inline comments and discussion
  replies. A green request workflow or an acknowledgement is not a completed review.
  Check which commit was reviewed; findings from an older revision must be checked
  against the current code, and later meaningful changes still need review.
- Evaluate each finding against the code, the task requirements and relevant ADRs.
  Confirm a concrete failure or regression before applying a suggested fix. Severity
  labels and suggested patches are evidence to investigate, not instructions to obey.
  Fix supported issues within the task's scope and run the checks appropriate to the
  change, including `./scripts/dev.sh check` before finishing.
- Explain each finding's disposition in the review discussion: fixed (with the commit
  or validation), already addressed, false positive (with code or ADR evidence), or
  deferred (with the reason and remaining impact). Do not silently dismiss findings,
  resolve a thread just to clear it, or expand the task into unrelated refactoring.
  Ask the user about a valid finding that requires a material scope or design change.
- After meaningful fixes, request an incremental review under the existing approval
  and evaluate its results; do not request one for trivial changes. Propose a full
  rerun, with developer approval, only for a deliberate fresh review or when an
  incremental review cannot establish a safe range. Do not keep requesting full
  reviews to obtain a clean result.
  Summarize the reviewed commit, fixes, rejected findings and unresolved risks in the
  PR description and final update.
- If cubic is unavailable, silent or quota-limited, use the documented troubleshooting
  and report the pending review. Do not claim a review passed or wait indefinitely.
  Preserve any explicit user requirement to obtain a review before merging. AI feedback
  does not grant merge approval or replace required CI; if a fix changes functionality
  or design already approved, follow the draft/auto-merge/label rules above.

### Working in parallel

- Work in the checkout or worktree you are started in. Agents must not create or switch
  to their own worktrees unless the user explicitly asks them to. Run `./scripts/dev.sh up`
  from the assigned checkout when needed.
- Only one agent should change the database schema at a time (Drizzle migrations are
  numbered; see `WORKTREES.md`).
- When asked to merge a worktree into `main`, squash-merge through its GitHub PR after required
  checks pass (the repo ruleset only allows squash merges). Then fast-forward the primary checkout's
  `main` from its configured upstream, after checking its working tree. Never force-push
  `main` or bypass its required PR/check rules.
- When your work is committed and merged, finish with `./scripts/worktree.sh self-remove -y`
  from inside the worktree. It refuses to delete uncommitted work.

## How data flows

1. Clients read through **TanStack DB collections** (`apps/web/src/lib/collections.ts`), which
   Electric keeps in sync with Postgres. Each user's collections are kept in SQLite on the
   device (`lib/localStore.ts`, ADR 0007), so notes show offline.
2. Clients never talk to Electric directly. `GET /api/shapes/*` is an auth proxy that pins
   each shape to the signed-in user's rows and an explicit column list.
3. Writes are optimistic and queued: `write()` applies them to the collection immediately and
   stores them in an outbox, which sends them to the REST API in order, retrying until the
   server has them. The API returns the Postgres `txid` so the optimistic state is dropped
   once Electric streams that transaction back, or `{ txid: null }` for a replayed write it
   already applied. A write the server has leaves the outbox at once, and is kept beside it and
   shown, but never sent again, until its rows are saved on the device (`lib/takenWrites.ts`).
4. IDs are UUIDv7 and are generated **on the client** so notes can be created offline.
5. Note content is BlockNote JSON (`blocks`). The server derives `searchText` from it on
   write; Markdown only appears at import and export boundaries.
6. Components call the note actions in `apps/web/src/lib/notes.ts` (pin, archive, trash, ...)
   rather than mutating the collection directly. Those actions wrap their changes in `write()`;
   collections have no mutation handlers, so a change outside `write()` throws.

When adding a synced table: add it to the Drizzle schema, generate a migration, add a Zod
schema to `packages/shared`, add a shape route with a user filter and a column allowlist, add
write routes that return `{ txid }` (and are safe to replay), then add a persisted collection.
If clients write to it, add it to `writableCollections` and `send()` in `collections.ts`.

## Conventions

### API compatibility

- Read [ADR 0013](docs/decisions/0013-api-compatibility.md) when changing API requests,
  responses, synced shapes, note encoding or write/replay behavior. Review old client → new
  server **and** new client → old server; shared TypeScript types only check one build.
- Keep `API_PROTOCOL_VERSION` and `SUPPORTED_API_PROTOCOLS` in
  `packages/shared/src/protocol.ts` unchanged for UI changes, compatible fixes and additions
  with working fallbacks. No bump is required per push or release. A new client depending on
  an added endpoint/field without a fallback also changes compatibility.
- For an incompatible contract, increment the client protocol and server maximum. Raise the
  minimum when old clients cannot work; keep it lower only with implemented, tested support
  for every protocol in the range. Add boundary/mixed-version tests, document the decision
  and upgrade order, and use a breaking Conventional Commit. Do not infer compatibility
  from SemVer, a Git hash or the database migration number.
- Shape column changes also require the collection's `schemaVersion` bump. Changes to queued
  write formats or persisted note content need a lossless device migration/adapter; the
  protocol gate and schemaVersion do not migrate the outbox. Never clear local data or
  classify protocol rejection as a permanent write failure to resolve incompatibility.
- New data routes are gated by default. Use `compatibleFetch` for client REST/attachment
  requests and `compatibleShapeFetch` for Electric. Keep bootstrap/auth/update metadata and
  GET/HEAD byte-download contracts backward compatible; do not add mutation exemptions.

### General

- Use Conventional Commits: `<type>(<optional scope>): <description>`, for example
  `feat(android): add preview releases` or `fix(sync): retry interrupted writes`.
  Use `!` or a `BREAKING CHANGE:` footer for breaking changes.
- TypeScript strict everywhere. No `any`; validate unknown data with Zod.
- Request and response shapes come from `packages/shared`. Do not redeclare them in an app.
- Style with Tailwind utilities and the tokens in `apps/web/src/styles.css`. Tokens already
  handle dark mode via `light-dark()`, so avoid `dark:` variants. The look and motion rules are
  in `docs/decisions/0003-design-system-and-motion.md`.
- Trigger haptics through the named events in `apps/web/src/lib/haptics.ts`.
- A new Settings page is an entry in `SETTINGS_TABS` (`apps/web/src/lib/settings.ts`) plus a
  route file in `apps/web/src/routes/_app/settings/`, built from `SettingsSection` and
  `SettingsRow`. The desktop list and the dock's picker both read `SETTINGS_TABS`.
- Add UI primitives with `pnpm dlx shadcn@latest add <component>` from `apps/web`; they land
  in `src/components/ui` and are ours to edit.
- Feature components go in `apps/web/src/components/<Name>/<Name>.tsx` with a
  `<Name>.test.tsx` next to them.
- Design for touch first: no hover-only controls on mobile widths.
- Every Postgres query that touches user data filters by `userId`.
- Keep comments for the *why*; do not narrate the code.

### Shared files

`foundation.json` lists the files kept the same in Catch, Throw, Bounce and Dial through
[foundation](https://github.com/iiloni/foundation). `check` and CI fail when one was edited only
here. To change one:

1. Edit and test it here as usual.
2. Carry the edit into a worktree of the `foundation` checkout beside this repo, on a new branch:
   `node scripts/foundation.ts propose <worktree>`. Open a draft PR there that names every app it
   affects. The owner approves it like any other PR.
3. Once it has merged, run `node scripts/foundation.ts sync` here and commit the result with the
   change that needed it. The other apps get their own sync PRs.

If this app has to go first or needs a lasting difference, add the file to `forks` in
`foundation.json` with the reason. Foundation's sync PRs (`foundation/sync`) merge when CI passes,
without another approval; leave them alone unless one fails.

### The public site

- `apps/site` is a separate product from the app: do not import from `apps/web/src` or
  `@catch/shared`, and do not add it to the production image. It reads brand colors from
  `branding/catch-brand-tokens.json` and lockups from `apps/web/public/wordmark`; the other
  tokens in its `global.css` are a copy of `apps/web/src/styles.css`, so change both.
- Everything the marketing page says must be true of the released product. Check a claim
  against the code before adding it, and say plainly what Catch lacks.
- The site is deployed from the latest stable tag on each release, never from `main`
  (ADR 0020). Document a user-facing feature in the PR that adds it, so its docs ship in
  the same release; docs merged after a preview is cut miss that preview's promotion.
- The comparison is data in `apps/site/src/lib/comparison.ts`. Take each cell about another
  product from that product's own pages, list the page in `sources` and update `checkedOn`.
- Pictures of the app come from `./scripts/dev.sh screenshots` (`apps/site/scripts/screenshots.ts`),
  never from a mockup or an edited file. Add a screen there and to `src/lib/screenshots.ts`.
- It is a static export: no server code, no request-time data, no image optimizer. A page
  with dynamic segments needs `generateStaticParams`.
- The changelog page renders the JSON of `scripts/changelog.ts` (ADR 0017), generated at
  build time when Git history with tags is available. In the dev container and CI's check
  job it is not, and the page shows a placeholder; run the site on the host
  (`pnpm --filter @catch/site dev`) to see real releases.
- Cloudflare resources, DNS and the deploy workflow's secrets are the user's to create.

## Gotchas

- A new workspace package needs its own `node_modules` volume in `docker-compose.dev.yml`,
  or the container will install dependencies into the bind-mounted checkout.
- `docker-compose.yml` runs the published image and has no `build:` for the app. The dev
  override and `docker-compose.build.yml` (building a checkout in production) add one.

- Electric rows skip the collection's Zod schema, so column types that need parsing (such as
  `timestamptz` into `Date`) go in the `parser` option in `collections.ts`.
- BlockNote is lazy-loaded (`LazyNoteEditor`). E2E tests must wait for the editor to be
  focused before typing.
- `catch` is a Java keyword, so the Android application id is `org.iloni.catchnotes`.
- A build with no `CATCH_CHANNEL` is the `dev` channel (`scripts/build-channel.ts`, ADR 0009).
  On Android it is the Catch Dev app, `org.iloni.catchnotes.dev`, so development installs sit
  beside the released stable and preview apps instead of replacing them.
- The Android app runs on `https://localhost`, a different origin than the server, so all
  clients authenticate with Better Auth bearer tokens (`set-auth-token` header), not cookies.
- Android blocks cleartext HTTP by default, so the Android app needs the server on HTTPS.
- Android WebView can drop the page's tiles while the app is in the background and then show
  only its background on return until the first touch. `MainActivity` asks for a fresh frame on
  every warm resume (`ResumeRepaint.java`); keep that in place when changing its lifecycle.
  A background memory trim handled once the window is shown again blanks it the same way, so
  `onTrimMemory` redraws the WebView then.
- The on-screen keyboard overlays the page instead of resizing it (see ADR 0003). Keep fixed
  bottom UI above it with `var(--keyboard)`, and keep focus in editors by calling
  `preventDefault()` on `pointerdown` in buttons that act on them.
- The app draws edge to edge. Pad fixed UI with the `--safe-top` / `--safe-bottom` tokens and
  leave `--dock-space` at the bottom of pages. A transform or filter on an ancestor breaks the
  fixed page headers and dock.
- A `view-transition-name`, `filter` or `opacity` below 1 on the dock or its ancestors makes a
  backdrop root, and the dock's glass stops blurring the page behind it. The dock is named
  only during a transition (`html:active-view-transition [data-dock]` in `styles.css`).
- On wide screens an open note sits in a pane beside the page (`lib/splitView.ts`, ADR 0003).
  Fixed UI over the page spans `left-0 right-[var(--note-pane)]`, not `inset-x-0` (except the
  dock, which pads the pane away so its view-transition box keeps one size), and layout
  inside a page should follow its own width (container queries, `ResizeObserver`), not the
  viewport's breakpoints.
- `GpuWarmup` (ADR 0003) draws a nearly invisible sample of an open note and its dock just
  after launch, so a phone builds its GPU pipelines before the first note opens instead of
  during it. When a note or its dock gains a new kind of element, add one to its samples.
  Keep roles, labels and `data-` hooks out of it: tests and screen readers must not find it.
- The note editor grows out of the element passed to `open(id, element)` (see `lib/openNote.ts`);
  anything that shows a note as a card should pass itself and set `data-note-card={note.id}`.
- `NoteGrid` renders only cards near the viewport, so a note's card may not be in the DOM.
  A card builds its actions (and their tooltips) on hover or focus; E2E tests hover a card
  before clicking its toolbar.
- While a note is open, its actions live in the dock (`NoteDock`), outside the editor dialog.
  The dialog is non-modal and ignores interactions inside `[data-dock]`; the page behind is
  `inert`. The editor publishes its note and controls through `editorNote`/`editorControls`
  in `lib/dockState.ts`.
- Notes are ordered by `position`, a fractional index (ADR 0004). Compare positions with
  `comparePositions` (code units); `localeCompare` and Postgres collations order them wrongly.
- A note's preview cutoff (ADR 0024) is a `divider` with `previewEnd: true`, not a block of its
  own: a new block type would stop older clients opening the note. Anything that shows a note
  as a card reads it through `cardBlocks`. The editor and version history show the marker;
  only the public share page and text copies drop it, with `withoutPreviewCutoff`. `NotePreview` must not import `previewCutoff.tsx`, which
  would pull BlockNote into the gallery's bundle.
- Link previews are derived from a note's links, not stored in it (ADR 0006). Read a note's
  previews with `useNoteLinks` (`lib/linkPreviews.ts`), which shares one subscription across
  every card. Server-side page fetches must go through `safeFetch`, which blocks private
  addresses.
- TanStack DB is pre-1.0. Keep its usage inside `src/lib/collections.ts`, `src/lib/localStore.ts`,
  `src/lib/outboxLeader.ts` (which wraps two private methods of the outbox library),
  `src/lib/takenWrites.ts` and `src/lib/shapeLog.ts` (which draw over its synced rows and wrap its
  sync) and route files so upgrades stay contained.
- Every tab streams and saves rows by itself. `saveInOrder` (`localStore.ts`) keeps the saved rows
  those of the offset saved with them, which the taken writes rely on (ADR 0007). It needs every
  collection to sync eagerly and to fetch through `shapeLogs.fetchFor`. A request that sets other
  fields than the mutation's `changes` needs a case in `sentFields` (`collections.ts`).
- Bump a collection's `schemaVersion` in `collections.ts` whenever the columns its shape syncs
  change, or devices keep reading rows of the old shape from their local database.
- Collections open the signed-in user's local database when the module loads (top-level
  await), so signing in does a full page load. Offline, collections never become ready (that
  needs the server); pages wait with `useAwaitingSync`, not `isLoading`.
- A device can hold several signed-in accounts (ADR 0019, `lib/auth.ts`, `lib/accounts.ts`).
  `getAuthToken` and `getSignedInUser` answer for the account the page loaded for; changing
  it is a full page load (`switchAccount`). Each tab keeps its own account, so two tabs can
  show different ones: never read the device's active session to decide whose data this is.
  With several signed in, addresses carry the account's number (`/u/2/archive`) and the
  router's `basepath` hides it: read the path with `currentPath()`, not
  `window.location.pathname`, and build a full-load address with `accountPath` or `pagePath`. Anything kept on the device for a user is named
  after the user id, and `signOutAccount` must delete it for an account that is not in use.
  Reminders ring for every signed-in account: `lib/push.ts` saves the browser's one
  subscription for each of them, and the phone keeps alarms and a token per account. A
  notification carries its user's id, and opening it switches to that account.
- Server backups (ADR 0012, `apps/server/src/backups`, Settings > Admin > Backups) are
  admin-only server state, not a synced collection: `lib/serverBackups.ts` makes plain
  requests. Their routes sit in the admin routes behind `requireAdmin`, except the download
  link, which carries a ticket and is mounted ahead of that guard in `app.ts`. A restore truncates and
  reloads the live tables in one transaction and never drops them, because Electric follows
  tables by identity; while it runs, every `/api` route but the health check answers 503.
  The backup code names no tables beyond counting rows for display and leaving sessions out,
  so a new table needs no change there. A restore loads the dump as a throwaway role with no
  powers (ADR 0012), so a migration must not need a superuser. `POSTGRES_MAJOR` in the Dockerfile must follow the postgres image's version.
- `db/migrate` backs up the database before migrating when migrations are pending, so a
  dev stack collects `update` backups too; they live in the `backup_data` volume.
- A note's reminder is a row in the `reminders` collection keyed by the note's id (ADR 0018).
  Set and remove it with the actions in `lib/reminders.ts`. Its times are wall clock strings,
  not instants; turn one into an instant with the helpers in `packages/shared/src/reminders.ts`
  (`reminderZone`, `reminderFireTime`), never `new Date(string)`. The server's scheduler rings
  due reminders over Web Push (`apps/server/src/push`); `fire_at` is the server's and is not
  synced. The Android app has no Web Push and rings them itself: `lib/nativeReminders.ts`
  hands the phone each reminder's coming times and `ReminderAlarms.java` sets alarms for
  them, so `lib/push.ts` answers for both and callers need not know which they are on.
  `ReminderTimes.java` must read a wall clock time as the shared helpers do. Push needs a service worker, which the dev server lacks, and a subscription's
  endpoint must pass `isPushEndpoint` before the server posts to it.
- A note is shared by a link (ADR 0021, `lib/sharing.ts`). The owner's link is a row in the
  `note-shares` collection; a note someone else shared is a row in `shared-notes`, a copy the
  server rewrites with `refreshSharedNote` in the transaction of every change a reader would
  see, so a new write that changes what a note shows must call it. Pages show those copies as
  `Note`s whose `userId` is their owner's: `isSharedNote` tells them apart, and anything that
  edits a note must leave them alone (the note actions in `lib/notes.ts` already route a pin,
  archive or move to the copy). `/s/<token>` and `GET /api/shares/:token` are read with no
  account, so that page must not start a sync or assume a signed-in user. Android gives the app no
  `https` links (a server's host is not known at build time), so that page offers the app
  through the `catchnotes:` scheme in `lib/appLinks.ts`.
- Vault notes (ADR 0020, `lib/vault.ts`) are sealed on the device: the `vault-notes`
  collection, the device database, the outbox and the server hold only ciphertext, and the
  opened notes and the key live in memory. A vault note is a `Note` to the UI but is not in
  `notesCollection`: read and change notes through `lib/noteStore.ts` (`noteStore`,
  `noteTagStore`), which sends each call to the right place by the note's id, and list a
  page's notes with `useVaultView() ?? <the ordinary ones>`. The header's lock button
  (`VaultToggle`) switches the pages between the two; they are never shown together. A vault
  note's tags and its files' names are sealed inside it; its files are `attachments` rows
  named "Vault file" holding ciphertext, read with `useNoteAttachments` and opened through
  `lib/attachmentFiles.ts`. Never send a vault note's content, links, text or file names to
  the server, or write them to `notesCollection`.
- `reminders.note_id` and `attachments.note_id` have no foreign key, because the note may be
  in `notes` or `vault_notes`. A route that deletes a note deletes its reminders and
  attachment rows itself.
- Importers (Settings > Data Management) read exports on the device and add notes with
  `importNotes`, giving each a UUIDv7 derived from its source so importing again skips it
  (`importedNoteId`, ADR 0008). Read archives with `lib/zip.ts`, which never loads a whole file.
- The dev server has no service worker, so a page cannot load code offline in development.
  E2E tests for offline behavior block `/api` instead, or warm lazy chunks before going offline.
- Import `test`, `expect` and Playwright types from `./fixtures` in E2E specs. Its browser
  fixture restarts app loads that Chromium drops with `net::ERR_NETWORK_CHANGED` when
  another stack changes the host's networks. The app retries its own data requests.
- E2E setup goes through `e2e/helpers.ts`: `signUp` makes the account through the API, and
  `seedNotes` adds the notes a test is not about writing. An element is visible before its
  animation ends, so a raw pointer gesture (`page.mouse`, CDP touch) first waits for its target
  to arrive (`settledBox`, `openDeck`, `waitForPageTransition`). A CDP touch lifted while still
  moving is a fling to Chrome, which drops the click of the next tap; rest before `touchEnd`.
- An E2E test that only uses `request` is tagged `@api` and runs once in the `api` project
  instead of once per layout. A test of behavior no layout changes (sync, the outbox,
  importers) skips one layout with `test.skip(isMobile, reason)`, provided another test in the
  file still drives the same screens on both.
- The production server sends a content security policy (`lib/securityHeaders.ts`, ADR 0015)
  that Vite's dev server does not. A script, frame or request to another origin works in
  development and is blocked in a release until the policy allows it.
- Sign-up closes after the first account unless `REGISTRATION=open`, which dev stacks set;
  otherwise it takes an admin's invite link (`lib/invites.ts`, ADR 0015).
  Only the signed token from `set-auth-token` works as a bearer token.
- `pnpm check` on a machine without FFmpeg or the Postgres client tools skips the tests that
  need them. Keep those suites in `*.integration.test.ts`. Both `./scripts/dev.sh check`
  and `./scripts/dev.sh test --integration` run them in Docker. Server and full CI use
  the latter on one Android shard.
- Traces slow every E2E test, so only the rerun of a failed test records one
  (`playwright.config.ts`). A test that passes on its rerun is reported as flaky, which fails CI.
