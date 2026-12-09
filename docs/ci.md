# Pull requests and CI

Catch's [CI workflow](../.github/workflows/ci.yml) separates PR iteration from full
validation. Every PR update targeting `main` runs lint, type checks, unit tests and builds.
The `run e2e` label requests the full suite on a draft without merge approval. The
`merge on pass` label means functionality and design are approved and the agent may
merge once all required checks pass. Either label requests the Docker-backed test suite with
three desktop shards, three mobile shards, API tests and the unit tests that require FFmpeg
and Postgres tools. Mobile E2E emulates Android in Chromium; it does not test a native APK.

Each E2E job has a 45-minute budget for image preparation, stack startup and tests.
Preparation with a cold image cache can take more than seven minutes. Individual tests
retain their 60-second timeout. Playwright logs each test's result and duration so
interrupted runs still show their progress.

The required check is **`validation`**. For a PR, it fails until `merge on pass` is present
and checks and both E2E projects succeed in the same run. A PR with only `run e2e` still
has a failing `validation` check after successful E2E, with a message that approval is
required. A PR with neither label also has a failing `validation` check; its ordinary
`check` job still reports whether development checks passed. Skipped E2E jobs do not satisfy
the gate. Main pushes and manual CI requests request the full suite. Release CI
continues to reuse only a verified full pass for the exact main/tag commit.

A change confined to documentation or the allowlisted publication/review workflows and
their release test is the exception: it runs `check` and skips E2E, on its PR and on the
push to `main` that follows. See [E2E-exempt changes](#e2e-exempt-changes).

Optional [AI code review](ai-reviews.md) is requested separately with the `ai review`
label. It can run while a PR is a draft, is advisory, and does not authorize merging.
Agents recommend it for higher-risk changes and add the label only with the developer's
approval, which also covers follow-up incremental reviews (see `AGENTS.md`).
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

   `validation` covers `check`, `e2e (desktop)` and `e2e (android)`; requiring those three
   individually is optional. Requiring only the E2E jobs is insufficient because GitHub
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

These labels describe scope. `run e2e` requests tests; `merge on pass` records approval
and merge authorization and also requests tests.
Set descriptive labels before requesting full validation, since later label edits also
trigger CI. Ordinary PR work does not require inventing new labels or adding unrelated
labels such as `duplicate`, `invalid` or `wontfix`.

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
   finishes before removing it, since label changes cancel superseded CI runs. Removing
   it triggers ordinary checks and skips E2E when `merge on pass` is absent.
   Ordinary changes use targeted local tests
   and rely on the mandatory full suite before merge; do not run full local E2E as a
   routine finishing check. An explicit user request can also justify an early full run.
2. Once functionality and design are approved for merging after tests pass, mark the PR
   ready and add `merge on pass` (for an E2E-exempt change this runs no E2E):

   ```bash
   gh pr ready <number>
   gh pr edit <number> --add-label "merge on pass"
   gh pr checks <number> --watch
   ```

3. Keep the label while fixing test failures. Each subsequent commit reruns checks and
   E2E. New PR events cancel older runs, including older label state. Download screenshots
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

   A branch behind `main` still merges, and every update reruns the full suite, so leave
   the branch alone when the new commits touch neither the files nor the behavior the PR
   changes. When they do, or the branch conflicts, merge `main` into the branch, review
   how the two changes combine, fix what does not fit, run targeted checks and push, then
   wait for validation again. Auto-merge skips this look; enable it only when nothing
   else is close to merging. Use a Conventional Commit title for a squash merge.

To return to feature iteration, disable any pending auto-merge, make the PR a draft and
remove `merge on pass`. Removing the label withdraws merge authorization and triggers a
new run that fails the gate. E2E continues if `run e2e` remains; remove both labels to
stop requesting the full suite.
To rerun full E2E for the same commit, use **Re-run all jobs** on the latest CI run that
requested E2E, or remove and reapply `run e2e`. Full merge validation also requires
`merge on pass`. Rerunning an older unlabeled event uses
that event's original label state. Label changes trigger CI, so unrelated label edits can
also rerun E2E while either test-requesting label is present.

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
  is still required, because it records approval, so an unlabeled exempt PR fails
  `validation` like any other.
- `run e2e` still starts the full suite, and `validation` then waits for it.
- The push to `main` skips E2E as well. That run is green without being a full pass, so a
  release tagged on that commit requests the full suite on its tag and waits for it
  (see [releases](releases.md)). Manual CI requests and merge groups always run everything.

The change is read from GitHub's merge commit for a PR (against its base) and from the
pushed range for `main`, so a PR is judged on everything it changes, not its last commit.

## What gets merged

PR checkout uses GitHub's temporary merge commit, combining the PR branch with its base.
Conflicting PRs need their conflicts resolved and another push before PR CI can run.

A branch does not have to be up to date with `main` to merge. Requiring that made every
merge invalidate the passing result of every other approved PR, so several ready PRs
each waited for a rebase and another full suite per merge ahead of them. A PR's result
therefore covers `main` as it stood when its run started, and two PRs that each pass can
still break `main` together. The agent's look at what landed since (step 4 above) is
there for the changes that overlap; the full suite on every `main` push catches the rest
after the merge, and a release only reuses a verified full pass for its exact commit, so a broken
combination is not released.

A red `main` only blocks releasing that commit. Agents finish with their own PR merged
and do not watch `main` afterwards; when `main` needs to be green again, the maintainer
starts an agent for that. An agent whose PR fails on something that also fails on `main`
reports it rather than fixing it in that PR.

The workflow also handles `merge_group: checks_requested`: every merge group runs full
validation without needing a PR label. If the repository later adopts a merge queue,
enable it in GitHub's branch settings; queue availability depends on the repository and
GitHub plan. The queue tests the proposed combination with current `main` and preceding
queued PRs. See [merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).

Local work still must pass `./scripts/dev.sh check` before finishing. Local E2E should be
targeted; full E2E runs on GitHub through `run e2e` when early coverage is justified,
or through `merge on pass` before merging.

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
CI's `check` job builds the site for them. Release reports the dispatch request, not the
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
server. Pull requests still build without deploying.
