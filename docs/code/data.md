# Sync, attachments, importers and backups: where the code is

A map of how changes are kept and sent, and how files and whole sets of notes come in and go out.
[The index](README.md) says how paths are shortened.

## Sync and the outbox

Decision: ADR 0007; rules: [sync.md](../rules/sync.md). Start in `lib/collections.ts`, which defines
the collections and sends each queued write (`pushWrites`). Around it, `lib/shapeLog.ts` follows how
far each collection's stream has read, `lib/catchUp.ts` whether changes may still arrive
([the syncing pill](shell.md#the-syncing-pill)), `lib/shapeRetry.ts` says when one that failed tries again,
`lib/compatibility.ts` tells when the server is back, which has the outbox send what waits,
`lib/unanswered.ts` gives up a text edit that gets no answer, so that it is sent again,
`lib/localStore.ts` keeps the rows and the outbox on the device, `lib/outboxLeader.ts` picks the tab
that has the outbox and corrects its queued writes, `lib/finishedWrites.ts` takes what is done out of
it in order,
`lib/blockedWrites.ts` names what a proxy refuses and says what goes with it, `discardBlockedWrite` in
`lib/collections.ts` discards it, `lib/discardBlocked.ts` takes its files out of their notes, and
`lib/takenWrites.ts` shows what the server has until its rows are saved. The last relies on the
positions that `lib/shapeLog.ts` and `lib/localStore.ts` keep. On the server, `db/walNudge.ts` wakes
Postgres when it is late to tell Electric of a transaction, and `db/replicaIdentity.ts` sets up the
synced tables before the server starts.

## Attachments

Decision: ADR 0010. `lib/attachments.ts` adds, renames and removes a note's files, and
`lib/attachmentFiles.ts` keeps their bytes on the device until the outbox has sent them. The
server's side is `attachments/` and `routes/attachments.ts`. A vault note's files go through the same
code sealed ([vault.md](vault.md)).

## Importers

Decision: ADR 0008. Settings > Data Management (`routes/_app/settings/data.tsx`, `KeepImport/`) reads
an export on the device. `lib/keepImport.ts` turns Keep's files into notes, reading archives through
`lib/zip.ts`, and `lib/imports.ts` adds them with `importNotes` and follows the progress.

## Server backups

Decision: ADR 0012; for operators, [backups.md](../backups.md). Settings > Admin > Backups is
`ServerBackups/` over `lib/serverBackups.ts`, which makes plain requests. On the server,
`backups/operations.ts` does the work for the running server (`backups/service.ts`, with the
schedule) and for the command line (`backups/cli.ts`, which `scripts/backup.sh` and
`scripts/update.sh` wrap). `db/migrate.ts` makes the `update` backup before migrating
(`backups/beforeUpdate.ts`). `lib/slowRequests.ts` gives uploads an hour to arrive.
