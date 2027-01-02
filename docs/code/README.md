# Code maps

Where each feature's code is and how its parts fit together, for whoever changes it next. The
reasons are in [the decisions](../decisions), which also describe most behavior in detail.

| Map | Covers |
| --- | --- |
| [shell.md](shell.md) | The dock, page header, page motion, split view, launch, settings, several accounts and updates |
| [notes.md](notes.md) | Note cards and grids, the editor, the open note's dock, previews, links and version history |
| [sharing.md](sharing.md) | Sharing a note with a link, the readers' copies and the public page |
| [vault.md](vault.md) | Vault notes, their keys and files, and the ways in |
| [reminders.md](reminders.md) | Reminders on the server, in browsers and on Android |
| [mcp.md](mcp.md) | AI apps that connect through MCP: their sign-in and the tools they get |
| [data.md](data.md) | Sync and the outbox, attachments, importers and server backups |
| [../android-widgets.md](../android-widgets.md) | The Android launcher widgets and how to test them |

Paths are shortened. Capitalized folders such as `NoteDock/` are in `apps/web/src/components`;
`lib/…`, `routes/_app/…` and `sw.ts` are in `apps/web/src`, unless the text says the server's.
`backups/…`, `push/…`, `reminders/…`, `linkPreviews/…` and the other `routes/…` are in
`apps/server/src`. Java files are in the Android project's `org/iloni/catchnotes` folder.

A change to a feature updates its map in the same pull request. Say what the code cannot: which
file to start in, and what depends on what. Leave out what a decision already says, and put a rule
for whoever edits the code in the matching [rules file](../rules).
