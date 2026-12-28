# The vault: where the code is

A map of vault notes. [The index](README.md) says how paths are shortened. The rules, which keep
plaintext off the server and the disk, are in [rules/vault.md](../rules/vault.md).

Decision: [ADR 0020, the vault](../decisions/0020-vault.md).

- `lib/vault.ts` follows the `vaults` and `vault-notes` collections, holds the key and the opened
  notes in memory, and turns them into ordinary `Note`s. `lib/vaultCrypto.ts` does the sealing.
- `lib/noteStore.ts` (`noteStore`, `noteTagStore`) sends each change to `notesCollection` or to the
  vault by the note's id.
- The header's lock button (`VaultToggle/`) switches the pages between the two kinds of notes.
  Pages list `useVaultView()` when it has something and their ordinary notes otherwise.
  `VaultGate/`, `VaultEntry/` and `VaultPull/` are the ways in, and `VaultSettings/` its settings.
- `lib/vaultKeyStore.ts` is what a device keeps between visits: a remembered key or a PIN's copy, and
  the mark that a lock leaves until the remembered key is deleted. `vaultKeyLeft` (`lib/vault.ts`) says
  that it could not be.
  `lib/vaultBiometrics.ts` and `VaultKeyPlugin.java` do the fingerprint. `lib/appSwitcher.ts` keeps
  the vault out of Android's recent apps.
- Files are `attachments` rows named "Vault file" holding ciphertext. `useNoteAttachments`
  (`lib/attachments.ts`) reads their real names from the note, `lib/attachmentFiles.ts` opens them
  in memory, and `lib/thumbnails.ts` makes the previews the server cannot.
- The server stores and returns ciphertext (`routes/vault.ts`).
