# Notes: where the code is

A map of cards, the editor and what an open note shows. [The index](README.md) says how paths are
shortened.

Decisions: ADR 0003 (the transition and the dock), 0004 (order), 0006 (link previews), 0016 (tags),
0022 (`0022-note-version-history.md`) and 0024 (preview cutoff).

## Reading and changing notes

Components call the actions in `lib/notes.ts`. Those change notes through `lib/noteStore.ts`, which
sends each call to `notesCollection` or to the vault by the note's id ([vault.md](vault.md)).

## Cards

`NoteCard/` draws a card and `NotePreview/` its text. `NoteGrid/` lays out the Gallery and renders
only cards near the viewport; `NoteBoard/` is the Deck. A card builds its actions and their
tooltips on hover or focus. What a card shows of a note comes from `cardBlocks`
(`packages/shared/src/content.ts`), which applies the preview cutoff; cards, their height estimate
and the Android widgets (`lib/widgetSnapshot.ts`) all use it. The editor's side of the cutoff is
`NoteEditor/previewCutoff.tsx`.

`packages/shared/src/position.ts` makes and compares positions, and `lib/sortNotes.ts` sorts a page.
`lib/noteSelection.ts` and `SelectionToolbar/` handle selected notes.

## The open note

`lib/openNote.ts` opens and closes a note as a navigation (the `note` search parameter).
`lib/noteTransition.ts` remembers the element it was opened from, and `NoteEditorOverlay/` grows
the surface out of it, as a full screen, a pane or a centered panel. The overlay shows a still
preview first and mounts BlockNote (`NoteEditor/`, through `LazyNoteEditor`) once it settles.

The editor publishes its note and controls through `editorNote` and `editorControls`
(`lib/dockState.ts`), so the dock never imports BlockNote. `NoteDock/` shows the note's actions,
panels and, while typing, `FormattingBar/`. `lib/useNoteAutosave.ts` saves.

`QuickNote/` is the composer above the dock.

## Links

Previews are found by the server (`linkPreviews/`, fetching through `safeFetch.ts`) and synced as
their own rows. `useNoteLinks` in `lib/linkPreviews.ts` gives a note's links with their previews,
to `LinkUnderlay/`, `NoteLinks/`, `NoteLinkTray/` and `LinkPreviewOverlay/`. `LinkCapture/` saves a
link as a new note.

## Version history

`NoteHistory/` reads versions; `lib/noteHistory.ts`, `lib/historyStorage.ts` and the workers
capture and keep them. The server's side is `history/store.ts` and `routes/history.ts`.
