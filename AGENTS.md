# Catch — agent guide

Catch is a self-hosted, offline-first alternative to Google Keep. It ships as a
web app (installable PWA) and a native Android app built from the same code.

Read `docs/decisions/` before changing architecture. If a decision there no
longer holds, update it in the same change rather than working around it.

**If you orchestrate this project** instead of working on one task: at the
start and after every compaction, when the conversation begins with a summary,
read `PLAYBOOK.md`, `throw-mcp.md` and your project's file in the
`orchestrator` repository beside this checkout before you do anything else.

## Layout

| Path | What lives there |
| --- | --- |
| `apps/web` | Vite + React SPA, TanStack Router (file routes in `src/routes`), TanStack DB, Tailwind v4 + shadcn/ui. Also the Capacitor Android project (`android/`). |
| `apps/server` | Hono API on Node. Better Auth, Drizzle (Postgres), Electric shape proxy. Serves the built web app in production. |
| `apps/site` | The public site at `catchnotes.site`: Next.js and Fumadocs, built as static files. Marketing page, `/docs` (MDX in `content/docs`) and `/changelog`. Shares nothing with the app at runtime. |
| `packages/shared` | Zod schemas, types and pure helpers used by both apps. Exported as TypeScript source (no build step). |
| `e2e` | Playwright tests that drive the real app against the dev database. |
| `docs` | `decisions/` (short architecture decision records), `rules/` (rules for one area) and `code/` (where each feature's code is). |

## Rules for one area

**Before you change anything under a path below, read its rules file in `docs/rules/`**, whichever
agent you are. Go through every row and match on the paths, not the area: most files match several
rows, and all of them apply. The maps in `docs/code/` say where a feature's code is.

| Area | Paths | Rules in `docs/rules/` | Maps in `docs/code/` |
| --- | --- | --- | --- |
| Requests, responses, protocol, sign-in tokens | `packages/shared/src`, `apps/server/src`, `apps/web/src/lib` | `api.md` | |
| Collections, shapes, the outbox, a synced table, accounts on a device, importers | `apps/web/src/lib` and `routes`; `apps/server/src/db`, `lib` and `routes`; `apps/server/drizzle`; `packages/shared/src` | `sync.md` | `data.md` |
| Vault notes: anything that reads, stores or sends a note | `apps/web/src/lib` and `routes`; `Note*` and `Vault*` in `apps/web/src/components`; `apps/server/src/routes`; `packages/shared/src/vault.ts` | `vault.md` | `vault.md` |
| Server queries, migrations, sharing, outside requests | `apps/server` | `server.md` | `sharing.md` |
| Backups, restore, migrations | `apps/server/src/backups`, `db` and `routes/backups.ts`; `apps/server/drizzle`; `ServerBackups`; `serverBackups.ts`; `scripts/backup.sh`, `scripts/update.sh`, `Dockerfile`, `docker-compose.yml` | `backups.md` | `data.md` |
| Components, style, touch, addresses, split view | `apps/web/src` | `web-ui.md` | `shell.md` |
| Note cards, the editor, its dock, shared notes, link previews | `Note*`, `Dock`, `FormattingBar`, `GpuWarmup`, `Link*`, `QuickNote`, `SelectionToolbar`, `SharePanel` and `SwipeArchiveCard` in `apps/web/src/components`; `dockState.ts`, `linkPreviews.ts`, `note*.ts`, `openNote.ts`, `sharing.ts` and `sortNotes.ts` in `apps/web/src/lib`; `apps/web/src/routes`; `content.ts` and `position.ts` in `packages/shared/src` | `notes.md` | `notes.md`, `sharing.md` |
| Reminders and notifications | `Reminder*` and `NotificationSettings`; `reminders.ts`, `nativeReminders.ts`, `push.ts` and `snooze.ts` in `apps/web/src/lib`; `sw.ts`; `Reminder*.java`; `reminders`, `push` and their routes in `apps/server/src`; `packages/shared/src/reminders.ts` | `reminders.md` | `reminders.md` |
| AI apps that connect (MCP), their sign-in | `mcp`, `oauth` and `routes/connectedApps.ts` in `apps/server/src`; `packages/shared/src/connectedApps.ts` | `mcp.md` | `mcp.md` |
| Android project, native plugins, widgets | `apps/web/android`, `apps/web/capacitor.config.ts`, `scripts/build-channel.ts`; `backButton.ts`, `keyboard.ts`, `launchScreen.ts`, `native*.ts`, `systemBars.ts` and `widget*.ts` in `apps/web/src/lib` | `android.md` | |
| The public site | `apps/site`, `branding/catch-brand-tokens.json` | `site.md` | |
| Playwright tests | `e2e`, `playwright.config.ts` | `e2e.md` | |
| Dependencies, workspace packages, Compose files | any `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `docker-compose*.yml` | `packages.md` | |
| Files shared with the other apps | `foundation.json` and the files it lists | `shared-files.md` | |

Claude Code also loads these files by itself when it reads a matching file, through the
`.claude/rules` symlink and each file's `paths:`, but not when a shell command does.

## Commands

Development runs in Docker, one isolated stack per Git worktree (see `WORKTREES.md`).
Always go through `./scripts/dev.sh` from the checkout you are working in; it targets that
checkout's stack. Never hard-code container or project names.

- `./scripts/dev.sh up`: start this worktree's stack and print its URL. Hot reload is on.
- `./scripts/dev.sh check`: lint, typecheck, unit tests, build. **Must pass before you finish.**
- `./scripts/dev.sh e2e <file> [--grep <pattern>]`: targeted Playwright tests.
- `node scripts/start-e2e.ts --ref <pushed branch> -f specs=<file> [-f repeat=20]`: long or repeated
  Playwright runs, on GitHub instead of this machine (`docs/ci.md`, "Chosen E2E tests"). Repeats
  can wait an hour for room: run them in the background.
- `./scripts/dev.sh generate`: create a migration after editing `apps/server/src/db/schema.ts`.
- `./scripts/dev.sh android`: install Catch Dev on a connected phone (`DEVELOPMENT.md`).
  Agents always pass `--target` with the serial of an emulator they started themselves.
- `./scripts/dev.sh site`, `screenshots`: run the public site; recapture its pictures of the app.
- `./scripts/dev.sh logs app`, `psql`, `shell`, `seed`, `reset -y`, `backup`, `down`: see
  `./scripts/dev.sh help`.
- `./scripts/release.sh`: tag HEAD locally, promote a preview or print release notes. Read
  `docs/releases.md` first; pushing a tag explicitly can trigger release builds.
- `pnpm format` (host): apply Biome formatting and import sorting.

`check`, `test`, `build` and `e2e` take turns across every worktree on the machine, in a queue
shared with the companion repos (`WORKTREES.md`). Give them a long timeout or run them in the
background, and let a waiting one wait. Do not go around the queue by calling `playwright test`
or the container's `pnpm check` directly.

Seeded logins: `admin@example.com` / `adminadmin` and `user@example.com` / `userpassword`.

## Conventions

- Use Conventional Commits: `<type>(<optional scope>): <description>`, for example
  `feat(android): add preview releases` or `fix(sync): retry interrupted writes`.
  Use `!` or a `BREAKING CHANGE:` footer for breaking changes. Release notes publish both.
- End every commit message with a `Co-Authored-By:` line naming the agent that made it, whichever
  one you are.
- TypeScript strict everywhere. No `any`; validate unknown data with Zod.
- Request and response shapes come from `packages/shared`. Do not redeclare them in an app.
- Keep comments for the *why*; do not narrate the code.
- Document a user-facing feature in `apps/site/content/docs` in the PR that adds it.

These protect people's notes, whatever you are changing:

- Clients read synced collections and change notes only through the actions in `apps/web/src/lib`,
  which wrap their changes in `write()` and queue them in an outbox. Every write is safe to replay.
- **Never clear local data or the outbox to get past a problem.** Bump a collection's
  `schemaVersion` when its shape's columns change; that does not migrate queued writes.
- Every Postgres query that touches user data filters by `userId`.
- Vault notes are sealed on the device. Never send a vault note's content, links, text or file
  names to the server, or write them to `notesCollection`.
- Old clients meet new servers and the other way round. Read ADR 0013 before changing a request,
  a response, a synced shape, note encoding or a queued write.

## What the owner's words mean

| The owner says | You do |
| --- | --- |
| "approved" or "merge" | Mark the PR ready, add `merge on pass` and merge once CI passes. No review first. |
| "review" | Request one repo-level AI review (the `ai review` label, cubic), deal with its findings and report back. Do not merge. |
| "review and merge" | The same review, then merge without asking again, unless a fix changes the look or behavior the owner approved. |
| "/code-review" | Run Claude's `/code-review`, never the repo-level review in its place, or the other way round. In Codex, this is its own `codex review --base origin/main --effort high`. Antigravity has no built-in review, so there a Claude reviewer runs it, through T3's `delegate_task`. With "and merge", as above. |

- Changes the owner names in the same message come first. If it isn't clear whether "approved"
  means the PR or only one detail of it, ask.
- "Let me review it" is about the owner's own review, not a request for an AI review. If they name
  another reviewer, use that one.

## Pull requests and CI

`docs/ci.md` has the whole process, the labels and the merge commands.

- New features and fixes go through a draft PR targeting `main` unless the user explicitly asks
  for something else. Questions need no PR. Reuse the branch's PR if it has one, and link it in
  progress updates.
- Work in the assigned checkout. If it is on `main`, create a feature branch there. Rename a
  placeholder branch (`t3/<id>`) to `<type>/<short-description>` before opening the PR.
- Assign the PR to its author (`--assignee @me`) and add the few existing labels that fit:
  `enhancement`, `bug`, `documentation`, `accessibility`, `maintenance`. Do not create labels.
- Give it a Conventional Commit title and fill `.github/pull_request_template.md` for a reviewer
  who has not seen the conversation. Update both when the scope changes.
- Run targeted E2E for what you changed, not the full suite. For a sweeping change (shared
  navigation, sync, test infrastructure), or when the user asks, add `run e2e` to run it on
  GitHub, and remove it once finished if later commits don't need it. It never permits merging.
- Without `merge on pass`, a PR reports `checks before approval`, which is red only when something
  failed, and GitHub blocks the merge because the required `validation` check never reported.
  Once the label is removed, `validation` fails on purpose ("Before approval" in `docs/ci.md`).
  `merge on pass` means functionality and design are approved and authorizes merging
  once required checks pass. Never add it without that approval.
- After a push, wait until its CI run is listed before adding `merge on pass` or `run e2e`, or one
  run can cancel the other (`docs/ci.md`, step 2).
- A change confined to documentation skips E2E but still needs `merge on pass`.
- Once approved: run `./scripts/dev.sh down`, mark the PR ready, add the label, and watch the
  latest commit's checks. Fix failures with the label left on. If a fix changes the approved
  functionality or design, disable auto-merge, return the PR to draft, remove the label and ask
  again.
- When `validation` passes, look at what reached `main` since you last took it in. If none of it
  touches your files or behavior, squash-merge as it is; otherwise merge `main` in, check how
  the two combine and push. Do not update a branch only because `main` moved.
- The task ends when the PR is merged, local `main` is updated and the worktree is cleaned up.
  Do not watch `main` afterwards. Report a failure that comes from `main`; do not fix it in an
  unrelated PR.

## Reviews

- **`/code-review high`, or your agent's form of it above, has a standing approval.** Run it once,
  without asking, before handing over a draft that changes sign-in, sessions, permissions or
  secrets; the database schema or migrations; sync, offline storage or the outbox; or CI and
  release workflows or the scripts they run. Documentation and test-only changes don't count. It
  never approves the merge, and a second pass needs the owner to ask.
- **The repo-level AI review (cubic) runs only when the owner asks**, every pass of it, an
  incremental one included. Its quota is very small: never apply `ai review` or post a
  `@cubic-dev-ai` request otherwise. `docs/ai-reviews.md` says when to recommend one and how to
  handle its findings. A review the owner asked for must finish before the merge.

## Working in parallel

- Work in the checkout or worktree you are started in. Do not create or switch to another
  worktree unless the user explicitly asks.
- Only one agent should change the database schema at a time (Drizzle migrations are
  numbered; see `WORKTREES.md`).
- To merge a worktree into `main`, squash-merge its GitHub PR after the required checks pass (the
  repo ruleset only allows squash merges), then fast-forward the primary checkout's `main` from its
  configured upstream, after checking its working tree. Never force-push `main` or bypass its required PR/check rules.
- When your work is committed and merged, finish with `./scripts/worktree.sh self-remove -y`
  from inside the worktree. It refuses to delete uncommitted work.

## Shared files

`foundation.json` lists the files kept the same in Catch, Throw, Bounce and Dial. `check` and CI
fail when one was edited only here. `docs/rules/shared-files.md` says how to change one.

## Keeping this file small

Every session loads this file, so it changes only when a rule for every task does. `check` fails
above 200 lines or 16 KB. A rule for one area goes in `docs/rules/`, a feature's description
in `docs/code/` with the change that needs it, and a procedure in its page in `docs/`. Nothing an
agent needs may live only in one agent's folder, and `AGENTS.md` files are not nested: Codex and
Antigravity don't load one below the folder they start in.
