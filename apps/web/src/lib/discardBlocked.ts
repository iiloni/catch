import { forgetAttachmentBlob } from './attachmentFiles';
import { removeAttachment } from './attachments';
import {
  attachmentsCollection,
  discardBlockedWrite,
  filesOfBlockedWrite,
  write,
} from './collections';
import { noteStore } from './noteStore';

/**
 * Discards the change that something in front of the server keeps refusing, with what was built on
 * it. A note that stays loses the blocks of files that go, which would open nothing. The server may
 * have the row of a file whose bytes were refused, so it is told as well.
 */
export async function discardBlocked(id: string) {
  const files = filesOfBlockedWrite(id);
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
  const discarding = discardBlockedWrite(id);
  // Not after it, which waits for the changes behind this one as well.
  await Promise.allSettled(files.map(({ file }) => forgetAttachmentBlob(file.id)));
  await discarding;
}
