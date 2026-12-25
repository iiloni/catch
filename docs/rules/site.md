---
paths:
  - "apps/site/**"
  - "branding/catch-brand-tokens.json"
---

# The public site

- `apps/site` is a separate product from the app: do not import from `apps/web/src` or
  `@catch/shared`, and do not add it to the production image. It reads brand colors from
  `branding/catch-brand-tokens.json` and lockups from `apps/web/public/wordmark`; the other
  tokens in its `global.css` are a copy of `apps/web/src/styles.css`, so change both.
- Everything the marketing page says must be true of the released product. Check a claim
  against the code before adding it, and say plainly what Catch lacks.
- The site is deployed from the latest stable tag on each release, never from `main`
  (ADR 0020, `docs/decisions/0020-public-site.md`). Document a user-facing feature in the PR that
  adds it, so its docs ship in the same release; docs merged after a preview is cut miss that
  preview's promotion.
- The comparison is data in `apps/site/src/lib/comparison.ts`. Take each cell about another
  product from that product's own pages, list the page in `sources` and update `checkedOn`.
- Pictures of the app come from `./scripts/dev.sh screenshots` (`apps/site/scripts/screenshots.ts`),
  never from a mockup or an edited file. Add a screen there and to `src/lib/screenshots.ts`. It
  runs on the host and captures light and dark from this worktree's running stack. Commit the
  changed pictures.
- It is a static export: no server code, no request-time data, no image optimizer. A page
  with dynamic segments needs `generateStaticParams`.
- The changelog page renders the JSON of `scripts/changelog.ts` (ADR 0017), generated at
  build time when Git history with tags is available. In the dev container and CI's check
  job it is not, and the page shows a placeholder; run the site on the host
  (`pnpm --filter @catch/site dev`) to see real releases.
- `./scripts/dev.sh site` runs the site with hot reload and prints its URL. It is not
  part of the stack and does not need it running; `check` lints, typechecks and builds it.
- Cloudflare resources, DNS and the deploy workflow's secrets are the user's to create.
