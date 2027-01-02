---
paths:
  - "apps/web/src/lib/**"
  - "apps/web/src/routes/**"
  - "apps/server/src/db/**"
  - "apps/server/src/lib/**"
  - "apps/server/src/routes/**"
  - "apps/server/drizzle/**"
  - "packages/shared/src/**"
---

# Sync, the outbox and the device's database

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
   already applied, with an `appliedTxid` that names the transaction which made the change. A write
   the server has leaves the outbox at once, and is kept beside it and shown, but never sent again,
   until its rows are saved on the device (`lib/takenWrites.ts`).
   Every transaction on the outbox's IndexedDB, a read too, is committed as it is made (`commitNow` in
   `lib/localStore.ts`), or a reload just after a change could lose it (ADR 0007), in another tab too.
   So none may write what depends on its own read. Tabs share the record of a taken write: once it is
   stored, change it only through `revise`, which reads and writes apart, under a Web Lock.
   Take a change that is done out of the outbox only through `finished` (`lib/finishedWrites.ts`), and ask
   its `clear()` before changing a stored one. On a device whose storage fails, an older one could
   otherwise stay behind alone, and the next page would send it over the newer one.
4. IDs are UUIDv7 and are generated **on the client** so notes can be created offline.
5. Note content is BlockNote JSON (`blocks`). The server derives `searchText` from it on
   write; Markdown only appears at import and export boundaries.
6. Components call the note actions in `apps/web/src/lib/notes.ts` (pin, archive, trash, ...)
   rather than mutating the collection directly. Those actions wrap their changes in `write()`;
   collections have no mutation handlers, so a change outside `write()` throws.

Vault notes sync as ciphertext and are not in `notesCollection`: see `vault.md` here.

## Adding a synced table

Add it to the Drizzle schema, generate a migration, add a Zod
schema to `packages/shared`, add a shape route with a user filter and a column allowlist, add
write routes that return `{ txid }` (and are safe to replay), then add a persisted collection.
If clients write to it, add it to `writableCollections` and `send()` in `collections.ts`.

**Write to a synced table only inside `db.transaction`**, a single statement and a background job too.
Postgres 16 and later can send a commit to Electric up to about 20 seconds late on a quiet server, until
the release after 17.12 and 18.7. `db/walNudge.ts` checks 250 ms after each transaction, and wakes
Postgres if it is behind. No other write is covered, such as a
restore's, which `psql` makes. Make no outside request while a transaction is open.

Electric deadlocks with a write if it has to set `REPLICA IDENTITY FULL` when a table's first shape
opens, so `db/replicaIdentity.ts` sets it after the migrations, before every server start. It reads the
tables from `SHAPES` and `SHAPE_FILTER` (`routes/shapes.ts`), so a new shape needs no entry elsewhere. A
dev server that only reloaded has not run it: use `./scripts/dev.sh migrate`.

## Collections

- Electric rows skip the collection's Zod schema, so column types that need parsing (such as
  `timestamptz` into `Date`) go in the `parser` option in `collections.ts`.
- Bump a collection's `schemaVersion` in `collections.ts` whenever the columns its shape syncs
  change, or devices keep reading rows of the old shape from their local database.
- TanStack DB is pre-1.0. Keep its usage inside `src/lib/collections.ts`, `src/lib/localStore.ts`,
  `src/lib/outboxLeader.ts` (which wraps private methods of the outbox library),
  `src/lib/takenWrites.ts` and `src/lib/shapeLog.ts` (which draw over its synced rows and wrap its
  sync) and route files so upgrades stay contained.
- A write that the user discarded says so in its `metadata.discarded`, and is never sent again. Whatever
  reads, merges or replaces queued writes must keep that (`discardOf` in `lib/blockedWrites.ts`), and must
  not let a discarded one stand in for another.
- Tabs take turns with the database's files, a burst of statements at a time (ADR 0007). An upgrade of
  `@tanstack/browser-db-sqlite-persistence` must keep what `patches/` changes in its worker:
  `e2e/shared-database.spec.ts` checks it. Run that in Firefox too.
- A page waits for the device's database for as long as that answers anything (`onSilence` in
  `localStore.ts`). Never limit the time of one read: on a slow device it is mostly spent in line, and a
  page that opens early shows text from before a change the server has. `slowDevice.test.ts` checks it.
- A new collection takes its shape's options from `streamOf`, which has a stream that failed try again
  (`shapeRetry.ts`, ADR 0007). Only a connection, the compatibility check or a stream that was away
  itself may call `tryAgainSoon`: a table that syncs must not hurry one that keeps failing.
- After a failure a stream asks without `live` until it gets through (`canTellOfReturn`), or the server
  would hold the request that tells of its return. It does so once in 30 seconds, or a table whose live
  requests alone fail would be asked without end; what it said while a change was blocked does not count
  once none is. Never take a request that is held for a return, nor for
  a failure: after a second outage the server can hold the table that told of the first return.
- `onServerBack` (`lib/compatibility.ts`) ends the outbox's wait. Call it only for a return: the check
  works after it had not, or a table that had itself failed gets through, and for each of the two every
  30 seconds at most while nothing gets through. Anything more would have a change that cannot get
  through sent in a loop. `noteWriteDone` ends the 30 seconds: call it only as the outbox goes on to its
  next change, which it also does when the device cannot store how a try went (`keepTrying`). A return
  must not lead to `tryAgainSoon` or to `offline: false`: listen with `onConnection`
  (`lib/localStore.ts`) for those. `e2e/serverReturn.spec.ts` checks it.
- The outbox's library hears of a return only between tries. `tryOnceMore` (`lib/collections.ts`) covers one
  during a try. It has to listen before the library does, or it would repeat the try that a return starts.
- Only a request that the server recognises by its operation id may be given up while it waits for an
  answer (`lib/unanswered.ts`, ADR 0007): the late copy of any other undoes a newer change. Before you
  pass `signalFor` to one more, show in `replays.integration.test.ts` that its late copy changes nothing.
- Every tab streams and saves rows by itself. `saveInOrder` (`localStore.ts`) keeps the saved rows
  those of the offset saved with them, which the taken writes rely on (ADR 0007). It marks that offset
  (`gapless`); one without a valid mark is not resumed from but downloaded anew. It needs every
  collection to sync eagerly and to fetch through `shapeLogs.fetchFor`, which also sees when Electric's
  client reads a log from its start again by itself, without a 409 that its collection is told of. It
  knows that by the `cache-buster` that `@electric-sql/client` adds to a request from the start
  (`offset=-1`) only once it has told the collection. The one that `lib/shapeFetch.ts` adds in development
  must stay further in, where `fetchFor` cannot see it. An upgrade of `@electric-sql/client` or
  `@tanstack/electric-db-collection` must pass the tests for all this in `lib/shapeLog.test.ts`.
- "Syncing…" goes by what each stream asks (`lib/catchUp.ts`, `docs/code/shell.md`), so a shape's
  requests must go through `shapeFetch`. A change to how a stream comes back after a pause or a lost
  connection changes what it shows.
- A request that sets other fields than the mutation's `changes` needs a case in `sentFields`
  (`collections.ts`).
- Collections open the signed-in user's local database when the module loads (top-level
  await), so signing in does a full page load. Offline, collections never become ready (that
  needs the server); pages wait with `useAwaitingSync`, not `isLoading`.

## Several accounts on one device

A device can hold several signed-in accounts (ADR 0019, `lib/auth.ts`, `lib/accounts.ts`).

- `getAuthToken` and `getSignedInUser` answer for the account the page loaded for; changing
  it is a full page load (`switchAccount`). Each tab keeps its own account, so two tabs can
  show different ones: never read the device's active session to decide whose data this is.
- Anything kept on the device for a user is named after the user id, and `signOutAccount` must
  delete it for an account that is not in use.
- While an account signs out, `sendUnlessHeld` (`collections.ts`) holds its changes and `compatibleFetch`
  refuses anything but GET and HEAD (ADR 0019). Send a new request of the sign-out itself with
  `unheldFetch`, and wake the outbox freely: no other place needs to look for the mark.
- A sign-out counts what waits once more, and expects each tab to have stored what it was saving
  (`unstored` in `collections.ts`). A change kept anywhere but in the outbox has to be counted in
  `unsyncedChanges` too. Mark an account only through `lib/signOutMark.ts`: other tabs, and this one,
  are told by it.
- Addresses can carry the account's number: see "Addresses" in `web-ui.md` here.

## Importers

- Importers (Settings > Data Management) read exports on the device and add notes with
  `importNotes`, giving each a UUIDv7 derived from its source so importing again skips it
  (`importedNoteId`, ADR 0008).
- Read archives with `lib/zip.ts`, which never loads a whole file.
