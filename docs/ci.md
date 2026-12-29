# Pull requests and CI

Catch's [CI workflow](../.github/workflows/ci.yml) compares the entire PR merge tree
with its first parent. The required **`validation`** check enforces the selected jobs
and verifies that the PR is still open, targets the same branch and has `merge on pass`
on the tested head. Until a PR has that label, it reports
[`checks before approval`](#before-approval) instead. `run e2e` requests the full plan on
any PR without authorizing a merge.

Each fresh `check` runs workspace lint, type checking and script tests. The
[change classifier](../scripts/change-scope.ts) selects package tests and builds
and, once approved, Docker tests. Exempt paths can accompany a scoped change.

| PR changes | Package tests and builds | Docker tests on approval |
| --- | --- | --- |
| [Exempt paths](#e2e-exempt-changes) alone (`docs`) | All | None |
| Only added or modified `e2e/*.spec.ts` files | None | Changed files in all applicable projects on one runner |
| Web source under `apps/web/src/` | Web | Desktop and Android, plus API if specs changed |
| Server TypeScript under `apps/server/src/` | Server | Desktop, Android, API and server integrations |
| Site source, content or public assets | Site | Desktop, Android and API |
| Other changes or `run e2e` | All | Desktop, Android, API and server integrations |

Web or server source changes may include specs. Shared packages, dependencies,
migrations, Docker or CI inputs, E2E helpers, mixed app areas, code deletions,
renames and unknown or unreadable changes get the full plan. The spec filter accepts
only simple filenames and escapes them for Playwright. The web, site, exempt and
full plans also verify the preview and dev icons and wordmark lockups.
Site source remains outside the E2E exemption even though the site deploys separately.

The desktop and Android projects each use three shards, and each shard runs two tests at
once (`--workers=2`) against its own stack with [a production build](#the-production-build).
The API project, which the last Android shard runs too, and a run of only changed specs
use one worker. Android emulates a phone in Chromium. One more machine, `e2e on the development
server`, runs what a build can't: the tests tagged `@development` and, when required,
`./scripts/dev.sh test --integration`. This runs only the
server's `*.integration.test.ts` suites for backup and restore, shared-note
transactions and video posters. It checks for the database URL, Postgres client and
FFmpeg so a missing dependency fails the job. Ordinary unit tests run in `check`.
Both `e2e (desktop)` and `e2e (android)` need that machine to pass.

Each E2E job has a 45-minute budget for image preparation, stack startup and tests.
Preparation with a cold image cache can take more than seven minutes. Individual tests
retain their 60-second timeout. Playwright logs each test's result and duration so
interrupted runs still show their progress.

A failed download from Docker Hub is tried again up to three times, after 10, 20 and 40 seconds,
in both `ci.yml` and `e2e.yml`. [The script](../scripts/retry-docker-hub.sh) goes by the error the
command ended with, so a broken `Dockerfile`, a failed install or a server that doesn't start
still fails at once, and no test is ever repeated. Each repeat leaves a warning on the run.
`release.yml` does the same, but only for the steps that fetch images ahead of its builds.

### The production build

The job `build for browser tests` builds the production image once per run, and every machine that
runs browser tests starts it with `CATCH_STACK=production ./scripts/dev.sh up`. That stack
([`docker-compose.e2e.yml`](../docker-compose.e2e.yml)) differs from a real server in four ways:

- **The web app was built with `E2E_SOURCE=1`**, which adds files at the source paths that tests
  import ([`e2e-source.ts`](../scripts/e2e-source.ts)). The app's own files come from the same code
  and settings. No release sets it, and the image doesn't build if those files are in it without it.
- **Caddy serves it over HTTP/2**, as a real proxy does, with a certificate made for that stack.
- **Its channel is `dev`**, as on the development server, so the icons and the update page are those of
  Catch Dev.
- **It holds the sample data**, registration is open, and nothing limits sign-in attempts.

Tests tagged `@development` can't run there. In CI they report as the projects
`desktop-development` and `android-development`. A run of only changed specs starts the development
stack beside the build if one of them has such a test. The service worker's own test runs only
against the build.

`./scripts/dev.sh e2e-production <file>` does the same on your machine: it builds, starts a stack of
its own on a free port from 8080 to 11999, runs the file and removes what it made. It doesn't touch
the development stack, but run `./scripts/dev.sh down` first when memory is short. It leaves out the
`@development` tests, which `./scripts/dev.sh e2e` runs.

A reused result always comes from the same kind of build, because `ci.yml` is part of the commit
or tree that has to match.

See [What gets merged](#what-gets-merged) for reuse after approval and squash
merges. [Releases](releases.md) require full CI on the exact tagged commit, or a full PR run
of the same parent and tree.

### Before approval

A PR without `merge on pass` gets **`checks before approval`** in place of `validation`. It
passes when the jobs that ran passed and fails when one failed; E2E that nobody has requested
yet is not a failure. GitHub blocks the merge while the required `validation` has not reported
("Expected — Waiting for status to be reported"), so a green draft still cannot merge.

GitHub goes by the latest `validation` on a commit, whichever run or PR it came from. A pass
that is already there therefore has to be answered with a failing `validation`, not with
silence. The gate keeps the name `validation`, and fails, on a PR without approval when:

- `merge on pass` was just removed;
- the head commit has any `validation` that did not fail, from this PR before it was reopened
  or relabeled, from another PR or branch with the same commit, or from an earlier attempt;
- the `waiting for approval` job, which looks for those just before the gate runs, was
  cancelled or could not read them;
- only the gate was rerun, so nothing looked for them again. **Re-run all jobs** clears this,
  unless the PR has been approved and passed since; then rerun the approved run instead.

An approved run in which nothing failed also reports `checks before approval`, which clears a
red one that a draft run left on the same commit. A draft run that a newer one replaced
reports nothing.

After approval is withdrawn, `validation` stays red on that commit until the next push or a new
approval. Pushes to `main` and merge groups always report `validation`. The gate is never
skipped under that name, since GitHub counts a skipped check as a pass.

### Manual runs

CI started by hand (`gh workflow run ci.yml --ref <branch or tag>`) requires the full plan. It
reuses a full pass from an earlier manual or `main` run of the same commit, and after a failed
one it stops and asks for an explicit rerun of that run. It reports `validation` only when
`main` already contains the commit, as it does for a release tag. On any other commit it reports
**`manual checks`**, which passes or fails by what ran and never lets a PR merge. The commit
decides, not the name of the branch or tag. If GitHub can't say whether `main` contains it, the
run reports `manual checks` too, and a release that waits for that run is not affected.

A manual run uses the `ci.yml` of the branch or tag it runs on. A branch from before this rule
therefore keeps the old behavior, where a manual run can pass `validation` without approval,
until it takes in `main`.

### Chosen E2E tests

[`e2e.yml`](../.github/workflows/e2e.yml) runs the browser tests you name on GitHub, as often as
you ask. Use it for long runs, above all repeats of a flaky test, which otherwise take memory and
test slots on the development machine. It is never required, is not part of `validation` and says
nothing about whether a PR can merge. The branch has to be pushed and must contain `e2e.yml`.

```bash
node scripts/start-e2e.ts --ref <branch> -f specs='e2e/notes.spec.ts e2e/tags.spec.ts'
node scripts/start-e2e.ts --ref <branch> -f specs=e2e/auth.spec.ts -f repeat=20 -f machines=3
gh run download <run id>
```

It prints the link of the run. With a `repeat` above 1 it first waits until GitHub has room, for
an hour at most, so agents run it in the background. Without repeats it starts at once.

| Input | Meaning | Default |
| --- | --- | --- |
| `specs` | Spec files, separated by spaces. Empty means all, and then `name` is needed | none |
| `name` | Part of a test's name with its `describe` titles, as plain text. Capitals don't matter | none |
| `layout` | `desktop`, `android` or `both` | `desktop` |
| `repeat` | How often each test runs, over all machines together, up to 200 | 1 |
| `machines` | The most machines to use, 1 to 4 | 1 |
| `build` | `production`, as in CI, or `development` for the development server | `production` |
| `trace` | `on` records a trace of each test and keeps those of failures. `off` records none | `on` |

- **Tests run without retries**, so one failure fails the run. The other tests still finish, which
  shows how often it fails.
- Each machine runs two tests at once, as CI's desktop and Android shards do (`WORKERS` in
  `e2e.yml`). API tests do so too here, though CI runs them one at a time.
- Repeats of one test run beside each other on one stack. A test that uses something the whole
  server shares can then fail without being flaky: `backups.spec.ts` does, as the server makes one
  backup at a time. Repeat such a test with `./scripts/dev.sh e2e <file> --workers=1
  --repeat-each=<n> --retries=0`, or with no more repeats than `machines`.
- [The script](../scripts/chosen-e2e.ts) divides either the repeats or the files over the
  machines, whichever is done sooner. It never starts a machine without work.
- With the production build, tests tagged `@development` are left out, and the plan names the specs
  that have them. Run those with `-f build=development`.
- Tests tagged `@api` need no layout. They run once per repeat with any `layout`, also `both`.
- The run fails before any stack starts on a bad input, a spec that doesn't exist or has no test
  to run, or a name that matches nothing. It fails afterwards when the layout skipped all
  chosen tests, or all those in a spec you named.
- Each machine that fails uploads its Playwright report, screenshots and traces for 7 days. Every
  test records a trace here, unlike in CI, which makes tests about a fifth slower. That is enough
  to hide some races, so a test that fails only on a quick page can pass every time.
  `-f trace=off` turns it off.
- Several runs on one branch don't cancel each other, or CI. The owner's repositories share 40
  machines, so ask for more than one only when a run would take long. A machine stops after
  60 minutes.
- A run on the newest commit of a PR adds its jobs to that PR's checks. A failure there doesn't
  block the merge, but `gh pr checks --watch` reports it, so add `--required` or repeat a flaky test
  on a branch of its own.
- It reads CI's caches and writes none.

### AI review

Optional [AI code review](ai-reviews.md) is requested separately with the `ai review`
label. It can run while a PR is a draft, is advisory, and does not authorize merging.
Agents recommend a review for higher-risk changes and add the label only when the owner asks
(see [AI code review](ai-reviews.md#when-an-agent-recommends-one)).
Wait for requested feedback and address useful findings before merge approval.
The AI request job and cubic's review are not part of the required `validation` check.

## One-time GitHub setup

1. Land this workflow change in `main`. Run it on a PR with `merge on pass` first so GitHub has a
   recent successful `validation` check to offer in the settings picker. If the label does
   not exist, create it under **Issues → Labels → New label**, or run:

   ```bash
   gh label create "merge on pass" --color 1D76DB --description "Functionality and design approved; merge when required checks pass"
   gh label create "run e2e" --color FBCA04 --description "Run full E2E on GitHub; does not authorize merging"
   ```

2. Open **Settings → Branches → Add classic branch protection rule** for `main` (or edit
   the existing matching rule). Enable:
   - **Require a pull request before merging**.
   - **Require status checks to pass before merging**, with **`validation`** as a required
     check. Choose **GitHub Actions** as its expected source when offered.
   Leave **Require branches to be up to date before merging** off (see
   [What gets merged](#what-gets-merged)).
   - **Do not allow bypassing the above settings**, so the rule also applies to admins.
   Keep force pushes and branch deletion disabled. Save the rule.

   `validation` covers `check` and all jobs required by the selected plan.
   Requiring only the E2E jobs is insufficient because GitHub
   accepts conditionally skipped jobs as successful checks. See
   [required-check behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
   and [branch protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).

3. Optionally open **Settings → General → Pull Requests** and enable **Allow auto-merge**.
   This makes auto-merge available per PR; it does not automatically merge every passing
   PR. Applying `merge on pass` authorizes the agent to enable it for that PR. The CI
   workflow reports validation; the agent or maintainer merges or enables auto-merge.
   See [GitHub's auto-merge setup](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-auto-merge-for-pull-requests-in-your-repository).

For a solo maintainer, leave required approving reviews disabled unless someone else can
review: GitHub does not let a PR author approve their own PR. Draft status keeps a PR from
merging while its functionality is still being reviewed.

The workflow needs no new repository secrets or broad write permissions. An agent using
the CLI needs its own authenticated GitHub account/token with permission to push branches
and edit PRs. Actions' `GITHUB_TOKEN` does not trigger label workflows when it applies a
label; use the agent's normal GitHub login (or a separately configured GitHub App/PAT) for
that action. See [workflow token behavior](https://docs.github.com/en/actions/concepts/security/github_token).

## Everyday workflow

Agents follow this process by default for new features and code fixes, as specified in
[the agent guide](../AGENTS.md). Request the feature normally; the agent commits and pushes
reviewable changes and opens a draft PR assigned to its creator (`--assignee @me` when
using `gh pr create`). After reviewing functionality and design, apply
`merge on pass` yourself or tell the agent the feature is approved for merging after tests
pass. The agent then monitors checks for the latest commit, investigates and fixes
failures, pushes updates and continues until it verifies the authorized PR is merged.
Opening a PR or enabling auto-merge alone does not finish the task.

Agents add existing descriptive labels while opening a draft, using a small set that
matches the change:

| Label | Use for |
| --- | --- |
| `enhancement` | New features or improvements |
| `bug` | Fixing defects |
| `documentation` | Substantive documentation changes |
| `accessibility` | Accessibility improvements or fixes |
| `maintenance` | CI, build tooling, dependencies, refactoring or test infrastructure |

Only adding or removing `run e2e` or `merge on pass` changes the CI plan.
Other label events skip the jobs in a separate concurrency group, so they cannot
cancel tests or replace the required `validation` check. Do not create new labels or apply
unrelated issue-status labels during routine PR work.

Write the PR description for a reviewer who has not seen the conversation, in
[the template](../.github/pull_request_template.md)'s sections, also when creating the PR through
a CLI or API. Remove its instructional comments and empty optional notes.

- Lead with the feature, improvement or fix and what it enables or changes. Include motivation
  or a before/after example when useful; a linked issue is optional. Simple PRs need only a short
  paragraph plus validation.
- **Try it** has at most five things to check, where to find each, and what the owner has to
  decide. With nothing to see, it says "Nothing to see; approve on the checks."
- Report validation as passed, failed or still pending, with material limitations. Add
  screenshots or recordings of visual changes when available, and link relevant issues and docs.
- Leave out conversation history and abandoned approaches unless they explain a tradeoff the
  reviewer needs. Update the title and description when the scope changes.

Agents assign a reused PR to its author too. A branch still on a worktree placeholder name
(`t3/<id>`) is renamed first, to the Conventional Commit type and a short description
(`docs/squash-merge-policy`), so CI runs once against the final name.

1. Work on a branch and open a draft PR targeting `main`. Push iterations while reviewing
   functionality and design. Use targeted local E2E for affected specs or cases with the
   host-scaled worker count (four on hosts with at least 12 logical CPUs and 24 GiB of RAM,
   two otherwise; set `E2E_WORKERS` to change it, or pass `--workers=1` to isolate a flaky
   test or on a constrained host):

   ```bash
   ./scripts/dev.sh e2e e2e/notes.spec.ts --grep 'create'
   ```

   Leave `merge on pass` absent. For sweeping changes that benefit from broad regression
   coverage (shared navigation, sync or test infrastructure, for example), agents may
   request the full GitHub suite before approval:

   ```bash
   gh pr edit <number> --add-label 'run e2e'
   ```

   Keep the PR a draft. This label grants no permission to merge or enable auto-merge.
   Adding it starts full E2E; later pushes rerun the suite while it remains. After the
   requested E2E jobs finish, inspect their results and remove the label if upcoming
   commits do not need another full run:

   ```bash
   gh pr edit <number> --remove-label 'run e2e'
   ```

   Keep it while fixing E2E failures or iterating on sweeping changes that still warrant
   full coverage. Reapply it when another full run is justified. Wait until the run
   finishes before removing it, since CI label changes cancel superseded CI runs. Removing
   it triggers ordinary checks and skips E2E when `merge on pass` is absent.
   Ordinary changes use targeted local tests
   and rely on the selected tests before merge; do not run full local E2E as a
   routine finishing check. An explicit user request can also justify an early full run.
2. Once functionality and design are approved for merging after tests pass, mark the PR
   ready and add `merge on pass` (for an E2E-exempt change this runs no E2E):

   ```bash
   gh pr ready <number>
   gh pr edit <number> --add-label "merge on pass"
   gh pr checks <number> --watch
   ```

   The checks from before approval can already be green, so a watch that starts before the new
   run does ends at once. CI has passed only when `validation` has.

   After a push, wait until that push's CI run is listed before adding `merge on pass` or
   `run e2e`:

   ```bash
   gh run list --workflow ci.yml --commit "$(git rev-parse HEAD)"
   ```

   Runs started together cancel each other, and the one that survives may be the push's, which
   doesn't know about the label. If that happened, don't rerun the label's cancelled run: GitHub
   counts a required check only from the workflow's newest run on the commit, and a rerun keeps
   its old place. Remove the label, wait until the run that starts is listed, and add the label
   again.

   Approval means the owner is done testing by hand, so the agent also stops the worktree's
   stack with `./scripts/dev.sh down` while CI runs. If a failure needs local work, it runs `up`
   again and `down` once that is finished.

3. Keep the label while fixing test failures. Each subsequent commit reruns the selected
   checks. Pushes and CI label edits cancel older runs. Download screenshots
   and retry traces from the failed workflow's artifacts to investigate. A flaky Playwright
   retry still fails CI, matching the local configuration.
   If fixing a failure changes approved functionality or design, disable pending auto-merge,
   return the PR to draft, remove `merge on pass` and obtain renewed approval before
   reapplying it.
4. When `validation` passes, check what reached `main` since the branch last included
   it, then merge:

   ```bash
   git fetch origin main
   git diff --stat HEAD...origin/main
   gh pr merge <number> --squash
   ```

   A branch behind `main` still merges, and every update reruns the selected tests, so leave
   the branch alone when the new commits touch neither the files nor the behavior the PR
   changes. When they do, or the branch conflicts, merge `main` into the branch, review
   how the two changes combine, fix what does not fit, run targeted checks and push, then
   wait for validation again. Also update to pick up a fix for a failure that came from
   `main`. Auto-merge skips this look; enable it only when nothing
   else is close to merging. Use a Conventional Commit title for a squash merge.

To return to feature iteration, disable any pending auto-merge, make the PR a draft and
remove `merge on pass`. Removing the label withdraws merge authorization and triggers a
new run that fails `validation`. A pass from before stays until that run reports, so disable
auto-merge and make the PR a draft first. E2E continues if `run e2e` remains; remove both labels to
stop requesting the full suite.
Use **Re-run all jobs** to repeat the plan for the original event and labels without
PR reuse. If the commit has a newer CI run, that can't unblock the merge: remove and add the label
instead (step 2 above). To force the full plan, apply `run e2e`. Adding `merge on pass` can reuse a
completed full run for the same PR, head and exact merge commit. CI verifies that
`check` and both E2E projects passed, whatever the draft's gate reported. If the merge
commit changed or evidence is missing, CI runs fresh checks.

## Targeted Firefox testing

The default local and CI projects use Chromium for desktop and Android emulation, plus
the API project. Firefox is an opt-in desktop project: agents run the affected cases for
navigation/transitions, scrolling and fixed/sticky layers, focus/keyboard management,
browser API support, and bugs reported in Firefox or a Firefox-based browser such as Zen.
Other features do not need another browser run or a second full suite.

Install the Playwright browser once on the host, then use the same worktree stack and
test queue:

```bash
pnpm exec playwright install firefox
E2E_FIREFOX=1 ./scripts/dev.sh e2e e2e/searchDock.spec.ts --grep 'page slides' --project=firefox
```

The environment variable makes the project available; `--project=firefox` selects it
without rerunning the Chromium projects. Leaving the variable unset preserves the default
project list. This adds no Firefox jobs to CI. Record the actual browser version tested;
Playwright's Firefox build can differ from the reported Firefox/Zen version, and desktop
Firefox does not establish coverage for Android Firefox or a native APK.

For visual bugs, check painted frames before, during and after the interaction. Computed
styles or DOM visibility alone do not prove that a capture is painted. Firefox's screenshot
API can [omit active view transitions](https://bugzilla.mozilla.org/show_bug.cgi?id=2008417).
For those transitions, run headed Firefox on an isolated virtual display (for example,
Xvfb on Linux) and capture that display with FFmpeg's `x11grab`, keeping recordings outside
the checkout. Continue to run the test through `./scripts/dev.sh e2e`; capture only the
isolated test display. Ordinary screenshots remain useful outside a view transition.

### Firefox baseline

A failure listed here was there before your change. Anything else is new: confirm it alone
with `--workers=1 --retries=0` before deciding whose it is. Update the list in the change
that fixes or adds an entry.

- Tested 2026-10-10 on `main` at `e86405f` plus the test fixes that came with this baseline,
  with Playwright 1.63.0's Firefox 155.0 (build 1543), headless, on Linux.
- Whole suite, one worker, no retries: 217 tests, 174 passed, 3 failed, 40 skipped
  (22 minutes). One of the three was a real difference, UTC listed twice in the time zone
  picker, fixed since in #98 and confirmed passing. That leaves **175 passing and 2 failing**
  in that run. Every entry below is flaky, so a run shows from none to three failures. The skips are the 39 that the Chromium `desktop` project also skips, and the
  one below.
- It covers desktop Firefox in Playwright's build only. It says nothing for Firefox on
  Android or the native APK, and Zen or a released Firefox can differ from it.

Timing changes what fails. Firefox reports `page.goto` or `page.reload` as failed
(`NS_BINDING_ABORTED`, `NS_ERROR_FAILURE`) when it interrupts a page that is still loading
its modules, though the new page then loads as it should; Chromium does not. Such a test
fails on an idle machine and can pass on a busy one, so a broad run with many workers hides
some entries and adds timeouts of its own. Wait for something the first page shows before
navigating again.

| Spec | Category | What happens |
| --- | --- | --- |
| `accounts.spec.ts:184` | Flaky: page crash | Firefox's content process dies (signal 11) on a full page load begun while the app is still starting. About one run in three. Reloading repeatedly in Zen did not reproduce it, so it may belong to Playwright's build. |
| `linkCapturePlacement.spec.ts:149` | Flaky: page crash | The same crash on its `page.goto('/capture#…')`. About one run in three. |
| `homePage.spec.ts:4` | Flaky: test artifact | A `page.goto('/')` interrupts the Search page's loading, as described above. About one run in four. |

Skipped in the `firefox` project because it cannot run there:

- `attachments.spec.ts:375` (live capture): Playwright's Firefox has no camera or microphone
  permission, and the fake capture devices are Chromium launch flags.

With twelve workers these three also failed once and passed on their retry, and they pass
alone: `editorLayout.spec.ts:81`, `session.spec.ts:4` and `settings.spec.ts:134`.

Do not call `evaluateAll` on a role or label locator whose elements, or the region around them,
use `aria-labelledby`: select by attribute or CSS there. Firefox before 163 crashes (signal 11)
when two JavaScript worlds read `ariaLabelledByElements` on one element
([Mozilla bug 2090055](https://bugzilla.mozilla.org/show_bug.cgi?id=2090055)). Since 1.65,
Playwright reads it to find accessible names, in its own world for most calls and in the page's
for `evaluateAll`. Released Firefox 162.0.2 and Zen 1.21.15b crash the same way on a page with one
heading and one labelled section, but not when only the page's own scripts read it. The two
crashes in the table are older than Playwright 1.65, so this does not explain them.

The `pixel.png` fixture once had a wrong IDAT checksum, which Chromium draws anyway and
Firefox refuses; a picture a test attaches must be a valid file. A mouse gesture must end
inside the viewport, because Playwright's Firefox sends no `pointerup` for one lifted
outside it.

Tests report an on-screen keyboard by setting `keyboardHeight`. Firefox has no
VirtualKeyboard API, so the app measures the visual viewport and resets that height at the
next focus change; `signUp` in `e2e/helpers.ts` gives Firefox a keyboard that never moves so
the reported height stands. A Firefox test that reports a keyboard without `signUp` needs
the same.

## E2E-exempt changes

A change needs no E2E when every file it touches is outside the app build, production image
and Playwright inputs. [`scripts/change-scope.ts`](../scripts/change-scope.ts) holds the list:

- `docs/**`
- Markdown in the repository root (`README.md`, `AGENTS.md`, `DEPLOYMENT.md`, ...) and
  under `branding/`
- `.github/pull_request_template.md`, `LICENSE`, `.gitignore` and `cubic.yaml`
- `.github/workflows/release.yml`, `.github/workflows/site.yml`,
  `.github/workflows/tag-release.yml`, `.github/workflows/promote-release.yml` and
  `.github/workflows/ai-review.yml`
- `scripts/release-workflows.test.ts`

The allowlisted workflows orchestrate publication, deployment, tag creation or advisory
review; the app build, production image and Playwright tests do not load them. Their release
workflow unit test still runs in `check`. This is an explicit list, not a workflow or script
wildcard: `.github/workflows/ci.yml` defines the E2E jobs and must remain covered.

Everything else counts as code, including Markdown anywhere else (an importer fixture is
test input), other workflows and scripts. Release helpers remain outside this exemption:
`release.ts` and `changelog.ts` feed the site build and release tooling, while `release.sh`
and `tag-release.ts` create local tags. This change exempts workflow orchestration and its
release test, not release scripts or site source generally. `wait-for-ci.ts`,
`ci-validation.sh` and `change-scope.ts` control validation and still require E2E.

A change that mixes an exempt path with any other path is code. A renamed file counts
under both its old and its new path, and a change the workflow cannot read counts as code.
Add a path only after verifying that it is outside the app build, production image and
Playwright inputs.

For such a change:

- `check` still runs: lint, type checks, unit tests and builds.
- `merge on pass` does not start E2E, and `validation` passes on `check` alone. The label
  is still required, because it records approval, so an unlabeled exempt PR reports
  `checks before approval` and stays blocked like any other.
- `run e2e` still starts the full suite, and `validation` then waits for it.
- The push to `main` runs `check` alone as well. That run is green without being a full pass, so a
  release tagged on that commit requests the full suite on its tag and waits for it
  (see [releases](releases.md)). Manual CI requests and merge groups always run everything.

A batch push or missing parent on `main` counts as code.

## What gets merged

PR checkout uses GitHub's temporary merge commit, combining the PR branch with its base.
Conflicting PRs need their conflicts resolved and another push before PR CI can run.

A branch does not have to be up to date with `main` to merge. Requiring that made every
merge invalidate the passing result of every other approved PR, so several ready PRs
each waited for a rebase and another full suite per merge ahead of them. A PR's result
therefore covers `main` as it stood when its run started, and two PRs that each pass can
still break `main` together. The agent's look at what landed since (step 4 above) is
there for the changes that overlap, and the next [full run](#full-runs-on-main) for the rest.

A squash can preserve every file while assigning a new commit ID. After approval,
`validation` records the PR number, tested merge commit, its actual first parent,
Git tree and scope. On a single non-exempt squash, `main` recomputes the required PR
scope from the diff. The [reuse helper](../scripts/pr-ci-reuse.ts) verifies the merged
PR and checks that the latest PR run passed validation for that parent and tree.
It requires successful jobs for the same scope or for a full suite. If approval reused
a draft run, it verifies the recorded source run and its full results again.

With a different parent or tree, a failed latest run, incomplete evidence or an explicit
rerun, `main` runs `check` itself. A push that reused a PR tree has skipped jobs,
which prove nothing to the release gate by themselves: it repeats this verification for
the tagged commit and accepts the PR's run only if that was a full one. A scoped PR left
out the tests its diff could not affect, and nothing shows that they pass on its base, so
its release still runs full CI. Manual requests and merge groups never use PR tree
evidence.

Agents finish with their own PR merged and do not watch `main` afterwards. When a
[full run](#full-runs-on-main) fails, the maintainer starts an agent for that. An agent whose PR
fails on something that also fails on `main` reports it rather than fixing it in that PR.

### Full runs on `main`

After a merge, `main` runs `check` at most. It does not run the browser tests, the API project
or the server integrations. Its `validation` then says that it is not a full pass.

Every 4 hours, CI runs the full suite on the newest commit instead, unless that commit already
passed one. If that commit failed one, the run stops at once, stays red and names the earlier run.
GitHub can start a run late. The `schedule` in `ci.yml` is the only switch:
without it, every merge runs the full suite again and the rules below stop applying.

**When a full run fails**, whether the schedule, a tag or a person started it, the job
`repeat failures` [repeats each failed test](../scripts/repeat-failures.ts) 10 times by itself on
the same commit, and stops at the first failure. Its result says what to do. Nothing here watches
these runs or reruns them, so the maintainer looks at them, or has an agent do it:

- **It is red, and the summary says "Failed again":** treat it as a real fault. More than 10 failed
  tests count as one without being repeated.
- **It is red, and the summary says "Failed outside of any test":** that is a real fault too, such as
  a spec file that doesn't load, which it names. Nothing is repeated then. What else failed in that
  run is listed as "Not repeated" and may be a fault of its own, so check each by hand: repeat a
  test with [`e2e.yml`](#chosen-e2e-tests), and run a command as it is listed. More than 10 tests
  are only counted there, and the logs of the failed jobs name them.
- **It is red, and the summary says neither:** look at the job's log. Running into the 60-minute
  limit or a report that can't be read counts as failing again. If the job's own setup broke, rerun
  the failed jobs as below.
- **It is green, so no repeated test failed again:** first look at why each job failed. A job that
  failed before its tests ran leaves nothing to repeat, for example when its stack didn't start,
  and that can be a real fault. Otherwise rerun the failed jobs once they have all ended, with
  `gh run rerun <run id> --failed`. If they fail again, treat it as a real fault.
- **It was skipped because `reuse` failed:** the log of `reuse` names the earlier full run that failed
  on the same commit. Go by that run and leave this one alone.
- **It was skipped for another reason**, for example because a job was cancelled: rerun the failed
  jobs as well.
- **No full run started:** start one with `gh workflow run ci.yml --ref main`.

**No release of anything older while a full run on `main` is red.** That includes promoting an
older preview. It starts as soon as one of the run's jobs has failed or was cancelled, also while
other jobs or the repeats still run. It ends when that commit, or a later one, passes a full run. To
release the fix itself, tag it: Release starts the full run it needs. Rerunning a full run that had
already passed blocks older releases until the rerun ends. Tags on commits from before this rule
still release without it.

The workflow also handles `merge_group: checks_requested`: every merge group runs full
validation without needing a PR label. If the repository later adopts a merge queue,
enable it in GitHub's branch settings; queue availability depends on the repository and
GitHub plan. The queue tests the proposed combination with current `main` and preceding
queued PRs. See [merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).

Local work still must pass `./scripts/dev.sh check` before finishing. Local E2E should be
targeted. Use `run e2e` on GitHub when early full coverage is justified.

## Deploying the site

[`site.yml`](../.github/workflows/site.yml) builds `apps/site` and uploads it to Cloudflare
Workers with static assets when a release tag is pushed or published externally, and on
request. A push to `main` does not deploy it: the site describes the latest stable release
(ADR 0020), so a change to the site's pages or docs goes live with the first stable release
whose commit contains it. After a dispatched **Release** run
publishes its GitHub Release, its separate `refresh-site` job explicitly dispatches Site
on `main` when `CLOUDFLARE_SITE_ENABLED=true`. This covers automated tagging and preview
promotion. GitHub suppresses tag-push and release-published triggers generated with
`GITHUB_TOKEN`, and completion follow-ups for the token-dispatched Release do not start
Site either. Explicit `workflow_dispatch` works with that token and requires only
`actions: write` in the refresh job. Tag-push Release runs skip this dispatch because the
external push already deployed Site. Failed, cancelled, disabled or unpublished releases
cannot reach the refresh job, which depends on successful publication.

Site makes a full clone of `main`, because the changelog is derived from tags and history,
then checks out the highest stable tag (`vX.Y.Z`) and builds that. A preview release
therefore updates only the changelog, which lists previews too. The build fails if there is
no stable tag or the changelog cannot be generated. A tag pushed by hand runs the workflow
file at that tag's commit, so a tag on a commit from before this rule deploys the old way,
from `main`; dispatch Site afterwards to rebuild from the stable tag. Pull requests do not deploy;
CI's `check` job builds the site for site changes. Release reports the dispatch request, not the
Site deployment result: inspect the separate Site run for that result. If dispatch fails,
rerun only the failed `refresh-site` job; release artifacts are already published. If
Site fails, or a tag points to a commit from before the explicit dispatch was added
(including promotion of an older preview), run `gh workflow run site.yml --ref main` to
refresh the site without rebuilding release artifacts. Dispatching rebuilds the latest
stable release; it cannot publish a site change that is only on `main`.

The job is skipped until the repository is connected to Cloudflare, once:

1. In Cloudflare, create an API token with **Account → Workers Scripts → Edit** for the
   account that will host the site. The workflow uploads assets only; it does not manage DNS
   or custom domains. See [Cloudflare's CI authentication guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/).
2. In the repository's **Settings → Secrets and variables → Actions**, add the secrets
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and set the variable
   `CLOUDFLARE_SITE_ENABLED` to `true`. This replaces `CLOUDFLARE_PAGES_PROJECT`, which can
   be removed if it was already set.
3. Run the workflow from the Actions tab (`gh workflow run site.yml`). The first deploy
   creates the `catch-site` Worker named in [`wrangler.jsonc`](../apps/site/wrangler.jsonc);
   there is no Pages project to create and no Cloudflare Git integration to connect.
4. In Cloudflare's **Workers & Pages**, select `catch-site`, then **Settings → Domains &
   Routes → Add → Custom Domain**, and add `catchnotes.site`. Cloudflare creates the DNS
   record and certificate. If the domain already points to a Pages project, remove that
   project's custom domain and conflicting DNS record before attaching it to the Worker.
   Open `https://catchnotes.site` once the certificate is active. See
   [Cloudflare's custom domain guide](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

The Worker serves `apps/site/out` directly, with trailing-slash URLs matching Next.js's
export and the exported `404.html` for missing pages. It has no Worker script or Next.js
server. Site changes build on PRs without deploying.
