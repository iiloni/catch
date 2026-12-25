# Attachments, importers and backups: where the code is

A map of how files and whole sets of notes come in and go out. [The index](README.md) says how paths
are shortened.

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
(`backups/beforeUpdate.ts`).
