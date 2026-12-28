---
paths:
  - "apps/web/src/lib/**"
  - "apps/web/src/routes/**"
  - "apps/web/src/components/Note*/**"
  - "apps/web/src/components/Vault*/**"
  - "apps/server/src/routes/**"
  - "packages/shared/src/vault.ts"
---

# Vault notes

Vault notes (ADR 0020, `docs/decisions/0020-vault.md`) are sealed on the device: the
`vault-notes` collection, the device database, the outbox and the server hold only ciphertext,
and the opened notes and the key live in memory.

- **Never send a vault note's content, links, text or file names to the server, or write them to
  `notesCollection`.** The same goes for anything else that outlives the page: storage, logs,
  widgets and link previews.
- A vault note is a `Note` to the UI but is not in `notesCollection`: read and change notes
  through `lib/noteStore.ts` (`noteStore`, `noteTagStore`), which sends each call to the right
  place by the note's id.
- List a page's notes with `useVaultView() ?? <the ordinary ones>`. The header's lock button
  (`VaultToggle`) switches the pages between the two; they are never shown together.
- A vault note's tags and its files' names are sealed inside it; its files are `attachments` rows
  named "Vault file" holding ciphertext, read with `useNoteAttachments` and opened through
  `lib/attachmentFiles.ts`.
- Forget a remembered key only with `forgetVaultKey` (`lib/vaultKeyStore.ts`), which marks the vault as
  locked before it deletes anything, and act on what it returns: a key that is left must be reported.

Map of the code: `docs/code/vault.md`.
