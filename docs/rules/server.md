---
paths:
  - "apps/server/**"
---

# The server

- Every Postgres query that touches user data filters by `userId`.
- Open connections to Postgres with `connect` in `src/db/connect.ts`, never with `postgres()`: one that
  is cut off could otherwise stop the server, or answer a query with nothing. `sql.reserve()` never answers.
- A query cannot send or read a Postgres array: `connect` does not know their types.
  Pass a list as text, `${JSON.stringify(list)}::text::jsonb`, and open the client that a test hands to
  the server's code the same way.
- The server stops within 8 seconds, as Docker kills it after 10. Work that runs outside a request is
  started and stopped in `index.ts` (`stop`). It may be cut off at any moment all the same, so what is
  left of it has to be found at the next start.
- `./scripts/dev.sh generate` makes the migration for an edit to `src/db/schema.ts`. Commit the
  generated SQL and journal. Only one agent changes the schema at a time (Drizzle migrations are
  numbered; see `WORKTREES.md`). A migration must not need a superuser (`backups.md` here).
- A shared note's readers hold a copy in `shared_notes`, which the
  server rewrites with `refreshSharedNote` in the transaction of every change a reader would
  see, so a new write that changes what a note shows must call it (ADR 0021).
- `reminders.note_id` and `attachments.note_id` have no foreign key, because the note may be
  in `notes` or `vault_notes`. A route that deletes a note deletes its reminders and
  attachment rows itself.
- Give every 4xx to a client's write an `error` in its JSON body. Devices keep retrying a change that
  was refused without one, and it holds up the changes after it (ADR 0013). Add a new write route to
  `routes/writeRefusals.integration.test.ts`.
- A write that is sent again is answered with the `appliedTxid` that made the change, read from the row's
  `xmin` (`lib/lastWriter.ts`). So never write a synced row, or one of `history_origins`, inside a
  savepoint (a nested `tx.transaction`), and skip a write to one that changes none of its synced
  columns (`differs`): neither streams (ADR 0007). Add a new route that names one to `routes/replays.integration.test.ts`.
- Server-side fetches of an address that somebody else chose must go through `safeFetch`, which blocks
  private addresses. A push subscription's endpoint must pass `isPushEndpoint` before the server posts
  to it.
- The server stores only ciphertext of a vault note. Never add a route, log or column that takes
  its content, links, text or file names (`vault.md` here).
- The production server sends a content security policy (`lib/securityHeaders.ts`, ADR 0015)
  that Vite's dev server does not. A script, frame or request to another origin works in
  development and is blocked in a release until the policy allows it.
- Sign-up closes after the first account unless `REGISTRATION=open`, which dev stacks set;
  otherwise it takes an admin's invite link (`lib/invites.ts`, ADR 0015).
- `pnpm check` on a machine without FFmpeg or the Postgres client tools skips the tests that
  need them. Keep those suites in `*.integration.test.ts`. Both `./scripts/dev.sh check`
  and `./scripts/dev.sh test --integration` run them in Docker. Server and full CI use
  the latter on one Android shard.

Maps of the code: `docs/code/sharing.md`, `reminders.md`, `vault.md` and `data.md`.
