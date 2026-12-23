# 0025: Shared files come from foundation

Status: accepted (2026-12-23, owner decision)

## Context

Throw and Bounce started as copies of Catch's infrastructure, and Catch takes fixes back from them.
Porting by hand was meant to keep copied code in step. A comparison of the three on 2026-12-23 found
16 fixes that had reached some of the apps that need them but not all. Dial is about to become the
fourth copy.

## Decision

Files that should be the same in every app live in
[`iiloni/foundation`](https://github.com/iiloni/foundation). Catch commits its own copies at their
usual paths. `foundation.json` records the commit they came from and a hash of each, and
`scripts/foundation.ts` syncs them, fails `check` when one was edited only here, and carries such
edits back.

- **Copies, not a package.** A build, a release or an old checkout needs nothing from foundation, and
  a shared change reaches Catch only through a PR that passes Catch's own CI.
- **Sync PRs have a standing approval.** They merge when CI passes. The change itself was approved in
  foundation, with every affected app named.
- **What is shared stays narrow**: for now the test queue, worktree process handling, the changelog
  and the E2E page fixtures. Throw and Bounce also share their CI scripts. Catch keeps its own, which
  have a scope for the public site and no Android build job. Product code, schemas, authentication,
  signing and workflow files stay in Catch.
- A file can leave at any time, for good or for one urgent fix, by listing it under `forks` with a
  reason.

## Consequences

- One fix to a shared file is one approval, then one automatic PR per app.
- A mistake in a shared file reaches every app that takes it. Each app's CI is the guard, so a shared
  file needs tests that run in the apps.
- Code that is not shared is still ported by hand. Foundation's `tools/port-check.ts` lists fixes whose
  file also exists in a sibling.
- CI needs to reach GitHub to compare `foundation.json` with foundation. A local `check` does not.
