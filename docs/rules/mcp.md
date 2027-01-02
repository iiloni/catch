---
paths:
  - "apps/server/src/mcp/**"
  - "apps/server/src/oauth/**"
  - "apps/server/src/routes/connectedApps.ts"
  - "packages/shared/src/connectedApps.ts"
---

# Connected apps (MCP)

Read ADR 0026 first.

- An app must never learn anything of a vault note, not even that it exists. `reminders` and
  `attachments` have rows of vault notes too: start from `notes` and use an inner join.
- Every query of a tool filters by `grant.userId`. Another account's id gets the same answer as one
  that does not exist.
- Only `catchMcpServer` decides what a grant may do. A tool that changes anything has
  `access: 'write'`. Do not check `grant.access` anywhere else.
- A tool never replaces a note with Markdown: that deletes what Markdown cannot say. It changes the
  blocks it names in the version it names.
- An MCP token opens `/api/mcp` alone, and no session opens that. Never accept one where the other goes.
- Never log a token, a code, a tool's input or an error's message, which can hold any of them.
- A new public route needs a limit on rate and size, and on rows if it stores any.
- Whatever ends all of an account's other sessions calls `endGrantsOf` in the same transaction, which
  locks the account's `user` row first.
- A new table with a secret or a way in goes in `WITHOUT_WAYS_IN` (`backups/postgres.ts`).
- Write a tool's description for the AI that picks it: when to use it, then what it gets.
- After an upgrade of `@modelcontextprotocol/server`, connect a real app once.

Map of the code: `docs/code/mcp.md`.
