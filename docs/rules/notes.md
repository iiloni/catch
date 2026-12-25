---
paths:
  - "apps/web/src/components/Note*/**"
  - "apps/web/src/components/Dock/**"
  - "apps/web/src/components/FormattingBar/**"
  - "apps/web/src/components/GpuWarmup/**"
  - "apps/web/src/components/Link*/**"
  - "apps/web/src/components/QuickNote/**"
  - "apps/web/src/components/SelectionToolbar/**"
  - "apps/web/src/components/SharePanel/**"
  - "apps/web/src/components/SwipeArchiveCard/**"
  - "apps/web/src/lib/dockState.ts"
  - "apps/web/src/lib/linkPreviews.ts"
  - "apps/web/src/lib/note*.ts"
  - "apps/web/src/lib/openNote.ts"
  - "apps/web/src/lib/sharing.ts"
  - "apps/web/src/lib/sortNotes.ts"
  - "apps/web/src/routes/**"
  - "packages/shared/src/content.ts"
  - "packages/shared/src/position.ts"
---

# Notes: cards, the editor and its dock

Vault notes look like any other note to these components. Read `vault.md` here too.

## Cards and lists

- The note editor grows out of the element passed to `open(id, element)` (see `lib/openNote.ts`);
  anything that shows a note as a card should pass itself and set `data-note-card={note.id}`.
- Notes are ordered by `position`, a fractional index (ADR 0004). Compare positions with
  `comparePositions` (code units); `localeCompare` and Postgres collations order them wrongly.
- A note's preview cutoff (ADR 0024) is a `divider` with `previewEnd: true`, not a block of its
  own: a new block type would stop older clients opening the note. Anything that shows a note
  as a card reads it through `cardBlocks`. The editor and version history show the marker;
  only the public share page and text copies drop it, with `withoutPreviewCutoff`.
- `NotePreview` must not import `previewCutoff.tsx`, which would pull BlockNote into the
  gallery's bundle. BlockNote is lazy-loaded (`LazyNoteEditor`).
- Link previews are derived from a note's links, not stored in it (ADR 0006). Read a note's
  previews with `useNoteLinks` (`lib/linkPreviews.ts`), which shares one subscription across
  every card.

## Notes someone else shared

- Pages show the copies in `shared-notes` as `Note`s whose `userId` is their owner's:
  `isSharedNote` tells them apart, and anything that edits a note must leave them alone (the note
  actions in `lib/notes.ts` already route a pin, archive or move to the copy).
- `/s/<token>` and `GET /api/shares/:token` are read with no account, so that page must not start
  a sync or assume a signed-in user.

## The open note and its dock

- While a note is open, its actions live in the dock (`NoteDock`), outside the editor dialog.
  The dialog is non-modal and ignores interactions inside `[data-dock]`; the page behind is
  `inert`. The editor publishes its note and controls through `editorNote`/`editorControls`
  in `lib/dockState.ts`.
- A `view-transition-name`, `filter` or `opacity` below 1 on the dock or its ancestors makes a
  backdrop root, and the dock's glass stops blurring the page behind it. The dock is named
  only during a transition (`html:active-view-transition [data-dock]` in `styles.css`).
- `GpuWarmup` (ADR 0003) draws a nearly invisible sample of an open note and its dock just
  after launch, so a phone builds its GPU pipelines before the first note opens instead of
  during it. When a note or its dock gains a new kind of element, add one to its samples.
  Keep roles, labels and `data-` hooks out of it: tests and screen readers must not find it.

Maps of the code: `docs/code/notes.md` and `sharing.md`.
