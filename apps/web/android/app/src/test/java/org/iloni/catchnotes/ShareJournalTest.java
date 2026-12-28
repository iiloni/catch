package org.iloni.catchnotes;

import static org.junit.Assert.*;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Parcel;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class ShareJournalTest {
    @Rule public final TemporaryFolder folder = new TemporaryFolder();
    private File shares;
    private File record;
    private ShareJournal journal;

    @Before
    public void setUp() throws Exception {
        shares = new File(folder.getRoot(), "incoming-shares");
        record = new File(folder.getRoot(), "saved-shares");
        assertTrue(shares.mkdirs());
        journal = new ShareJournal(shares, record);
    }

    /** What is left when Android ends the app: the files, and nothing in memory. */
    private void endProcess() { journal = new ShareJournal(shares, record); }

    private static Intent text(String text) {
        return new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text);
    }

    private static Intent files(String... names) {
        ArrayList<Uri> uris = new ArrayList<>();
        for (String name : names) uris.add(Uri.parse("content://sender/" + name));
        return new Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/png").putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
    }

    /** Android's own copy, as it was before the app received the intent. */
    private static Intent copy(Intent intent) {
        Parcel parcel = Parcel.obtain();
        try {
            intent.writeToParcel(parcel, 0);
            parcel.setDataPosition(0);
            return Intent.CREATOR.createFromParcel(parcel);
        } finally {
            parcel.recycle();
        }
    }

    private String begin(Intent intent) { return journal.begin(ShareJournal.fingerprint(intent)); }

    private String resume(Intent intent) { return journal.resume(ShareJournal.fingerprint(intent)); }

    private void save(String id) throws Exception {
        journal.save(id, "{}");
        journal.end(id);
    }

    private void partOfAFile(String id) throws Exception {
        try (FileOutputStream output = new FileOutputStream(new File(journal.folder(id), "part"))) { output.write(1); }
    }

    @Test
    public void ignoresARepeatOfASavedShare() throws Exception {
        for (Intent share : new Intent[] {text("Words"), files("a", "b")}) {
            String id = begin(share);
            save(id);
            endProcess();
            assertNull("before the page took it", resume(copy(share)));
            journal.remove(id);
            endProcess();
            assertNull("after the page took it", resume(copy(share)));
            assertFalse(journal.folder(id).exists());
        }
    }

    @Test
    public void savesAShareThatWasCutOffUnderItsOwnId() throws Exception {
        Intent share = files("a", "b");
        String id = begin(share);
        partOfAFile(id);
        endProcess();
        assertEquals(id, resume(copy(share)));
        assertFalse(new File(journal.folder(id), "part").exists());
        // Cut off again.
        endProcess();
        assertEquals(id, resume(copy(share)));
        save(id);
        assertNull(resume(copy(share)));
        assertEquals(Collections.singletonList(id), journal.ids());
    }

    @Test
    public void savesARepeatThatNeverGotHere() {
        String id = resume(text("Words"));
        assertTrue(ShareJournal.isId(id));
        assertTrue(journal.folder(id).isDirectory());
    }

    @Test
    public void savesTheSameThingTwiceWhenItIsSharedTwice() throws Exception {
        String first = begin(text("Words"));
        save(first);
        journal.remove(first);
        String second = begin(text("Words"));
        assertNotEquals(first, second);
        // The first was saved, but the second was not.
        endProcess();
        assertEquals(second, resume(text("Words")));
        save(second);
        assertNull(resume(text("Words")));
    }

    @Test
    public void aRepeatDuringSavingWaitsForItsShare() throws Exception {
        // The queue saves first and looks at the repeat after that.
        Intent share = files("a");
        String id = begin(share);
        assertTrue(journal.cutOff().isEmpty());
        save(id);
        assertNull(resume(copy(share)));
    }

    @Test
    public void findsTheSharesThatWereCutOff() throws Exception {
        String saved = begin(text("Saved"));
        save(saved);
        String cut = begin(files("a"));
        partOfAFile(cut);
        // From before there was a journal: nothing says what it was, or how old it is.
        assertTrue(new File(shares, "01a2b130-50cb-7cc3-a2f8-721c4b5b44e9").mkdirs());
        endProcess();
        String saving = begin(text("Saving"));
        assertEquals(Collections.singletonList(cut), journal.cutOff());
        // Reported: Android may still deliver it once more.
        journal.clear(cut);
        save(cut);
        journal.remove(cut);
        assertTrue(journal.cutOff().isEmpty());
        assertNull(resume(files("a")));
        assertTrue(journal.folder(saving).exists());
    }

    @Test
    public void ignoresTheEmptyIntentLeftAfterARestart() {
        Intent empty = new Intent(Intent.ACTION_SEND).setType("text/plain");
        assertNull(resume(empty));
        // From another app, it is a share to report as empty.
        assertNotNull(begin(empty));
    }

    @Test
    public void tellsARepeatFromANewShare() {
        assertFalse(ShareJournal.isRepeat(text("Words")));
        assertTrue(ShareJournal.isRepeat(text("Words").addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)));
        Intent restored = text("Words");
        ShareJournal.mark(restored, true);
        assertTrue(ShareJournal.isRepeat(restored));
        ShareJournal.mark(null, true);
    }

    @Test
    public void anotherAppCannotMarkItsShareOrChooseItsId() throws Exception {
        String victim = "01a2b130-50cb-7cc3-a2f8-721c4b5b44e9";
        Intent forged = text("Words").putExtra(ShareJournal.RECEIPT, victim);
        Intent kept = copy(forged);
        ShareJournal.mark(forged, false);
        assertFalse(ShareJournal.isRepeat(forged));
        assertNotEquals(victim, begin(forged));
        // Android keeps the forged marker, and delivers it when it restores the app.
        endProcess();
        ShareJournal.mark(kept, true);
        assertNotEquals(victim, resume(kept));
    }

    @Test
    public void recognizesContentAndNothingElse() {
        String words = ShareJournal.fingerprint(text("Words"));
        Intent again = copy(text("Words")).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY).putExtra(ShareJournal.RECEIPT, true);
        assertEquals(words, ShareJournal.fingerprint(again));
        Intent clip = text("Words");
        clip.setClipData(ClipData.newRawUri("", Uri.parse("content://sender/a")));
        for (Intent other : Arrays.asList(text("Other"), text("Words").putExtra(Intent.EXTRA_SUBJECT, "Title"),
                new Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_SUBJECT, "Words"), clip, files("a"))) {
            assertNotEquals(words, ShareJournal.fingerprint(other));
        }
        assertNotEquals(ShareJournal.fingerprint(files("a", "b")), ShareJournal.fingerprint(files("a")));
    }

    @Test
    public void takesAnythingAnotherAppPutsInAShare() {
        // Android reads what is not a file as nothing, so this is an empty share: reported once.
        Intent wrong = new Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, "not a file");
        assertTrue(ShareJournal.files(wrong).isEmpty());
        assertNotNull(begin(wrong));
        assertNull(resume(wrong));
        // The words beside it still count.
        assertEquals(ShareJournal.fingerprint(text("Words")),
                ShareJournal.fingerprint(text("Words").putExtra(Intent.EXTRA_STREAM, 7)));
    }

    @Test
    public void remembersTheLastShares() throws Exception {
        for (int i = 0; i <= ShareJournal.REMEMBERED; i++) {
            String id = begin(text("Words " + i));
            save(id);
            journal.remove(id);
        }
        endProcess();
        assertNull(resume(text("Words " + ShareJournal.REMEMBERED)));
        assertNull(resume(text("Words 1")));
        // The oldest is forgotten, and saved again rather than lost.
        assertNotNull(resume(text("Words 0")));
    }
}
