---
paths:
  - "apps/server/src/backups/**"
  - "apps/server/src/routes/backups.ts"
  - "apps/server/src/db/**"
  - "apps/server/drizzle/**"
  - "apps/web/src/lib/serverBackups.ts"
  - "apps/web/src/components/ServerBackups/**"
  - "scripts/backup.sh"
  - "scripts/update.sh"
  - "Dockerfile"
  - "docker-compose.yml"
---

# Server backups and restore

Read ADR 0012 first; `docs/backups.md` is the operator's guide.

- A restore truncates and reloads the live tables in one transaction and never drops them,
  because Electric follows tables by identity; while it runs, every `/api` route but the health
  check answers 503.
- A restore loads the dump as a throwaway role with no powers (ADR 0012), so a migration must
  not need a superuser.
- The backup code names no tables beyond counting rows for display and leaving out the ways into an
  account (`WITHOUT_WAYS_IN`), so a new table needs a change there only if it is one.
- Backups are admin-only server state, not a synced collection: `lib/serverBackups.ts` makes
  plain requests. Their routes sit in the admin routes behind `requireAdmin`, except the
  download link, which carries a ticket and is mounted ahead of that guard in `app.ts`.
- `POSTGRES_MAJOR` in the Dockerfile must follow the postgres image's version.
- `./scripts/dev.sh backup <create|list|inspect|restore|...>` runs the backup tool against this
  worktree's stack. `scripts/backup.sh` and `scripts/update.sh` are the production host wrappers;
  do not run them against a dev stack.
- `db/migrate` backs up the database before migrating when migrations are pending, so a
  dev stack collects `update` backups too; they live in the `backup_data` volume.
