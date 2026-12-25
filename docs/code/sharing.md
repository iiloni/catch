# Sharing a note: where the code is

A map of share links and readers' copies. [The index](README.md) says how paths are shortened.

Decision: ADR 0021.

A note is shared by a link (`lib/sharing.ts`, `SharePanel/`). The owner's link is a row in the
`note-shares` collection; a note someone else shared is a row in `shared-notes`, a copy the server
keeps current.

- **On the server**, `refreshSharedNote` (`lib/sharing.ts` there) rewrites the copies. The routes
  for notes, tags, attachments and history call it in their own transactions, after taking the
  note's lock. `routes/sharing.ts` has the owner's, the reader's and the public routes.
- **In the app**, pages show the copies as `Note`s whose `userId` is their owner's. `isSharedNote`
  tells them apart, `NoteShareBadge/` says whose a card is, and the note actions in `lib/notes.ts`
  route a pin, archive or move to the copy.
- **The public page** is `routes/s.$token.tsx` at `/s/<token>`, over `GET /api/shares/:token`. Both
  are read with no account. The page offers the Android app through the `catchnotes:` scheme in
  `lib/appLinks.ts`.
- **Out of Catch**, `lib/outgoingShares.ts` hands a link or a Markdown copy (`lib/noteMarkdown.ts`)
  to the system. What other apps share into Catch arrives through `routes/share.tsx` and
  `lib/receiveShare.ts` (ADR 0014).
