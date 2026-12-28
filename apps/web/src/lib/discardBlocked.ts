import { removeAttachment } from './attachments';
import {
  attachmentsCollection,
  discardBlockedWrite,
  type FileOfDiscarded,
  write,
} from './collections';
import { noteStore } from './noteStore';

/** Discards the change that something in front of the server keeps refusing, with what was built on it. */
export const discardBlocked = discardBlockedWrite;

/**
 * Takes the blocks of files that go with a discarded change out of notes that stay: they would open
 * nothing. The server may have the row of a file whose bytes were refused, so it is told as well.
 */
export function removeFiles(files: readonly FileOfDiscarded[]) {
  for (const { file, keepsNote } of files) {
    // A vault file's thumbnail is removed with it.
    if (!keepsNote || attachmentsCollection.get(file.id)?.deletedAt !== null) continue;
    if (noteStore.has(file.noteId)) removeAttachment(file);
    // In the locked vault: its note cannot be opened to take the file out.
    else
      write(() =>
        attachmentsCollection.update(file.id, (draft) => {
          draft.deletedAt = new Date();
        }),
      );
  }
}
