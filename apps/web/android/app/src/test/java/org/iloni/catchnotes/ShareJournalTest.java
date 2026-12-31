package org.iloni.catchnotes;

import static org.junit.Assert.*;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.BadParcelableException;
import android.os.Parcel;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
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
        journal.save(id, new JSONObject().put("id", id).toString());
    }

    private void partOfAFile(String id) throws Exception {
        try (FileOutputStream output = new FileOutputStream(new File(journal.folder(id), "part"))) { output.write(1); }
    }

    /** Each pending share as its id, with a "!" and the message in place of one that was not saved. */
    private List<String> pending() throws Exception {
        JSONArray pending = journal.pending();
        List<String> found = new ArrayList<>();
        for (int i = 0; i < pending.length(); i++) {
            JSONObject share = pending.getJSONObject(i);
            found.add(share.getString("id") + (share.has("error") ? "!" + share.getString("error") : ""));
        }
        return found;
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
        assertEquals(Collections.singletonList(id), pending());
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
    public void ignoresARepeatOfAShareThatIsBeingSaved() throws Exception {
        Intent share = files("a");
        String id = begin(share);
        assertNull(resume(copy(share)));
        assertTrue(pending().isEmpty());
        // Such as the page's answer to an error from before it was delivered again.
        journal.remove(id);
        save(id);
        assertEquals(Collections.singletonList(id), pending());
        assertNull(resume(copy(share)));
    }

    @Test
    public void reportsTheSharesThatWereCutOff() throws Exception {
        String saved = begin(text("Saved"));
        save(saved);
        String cut = begin(files("a"));
        partOfAFile(cut);
        // From before there was a journal: nothing says what it was, or how old it is.
        assertTrue(new File(shares, "01a2b130-50cb-7cc3-a2f8-721c4b5b44e9").mkdirs());
        endProcess();
        begin(text("Saving"));
        assertEquals(Arrays.asList(saved, cut + "!" + ShareJournal.CUT_OFF), pending());
        // Until the page has said so.
        endProcess();
        assertTrue(pending().contains(cut + "!" + ShareJournal.CUT_OFF));
        journal.remove(cut);
        assertFalse(journal.folder(cut).exists());
        assertNull(resume(files("a")));
    }

    @Test
    public void reportsAShareThatCouldNotBeSaved() throws Exception {
        String id = begin(files("a"));
        partOfAFile(id);
        journal.fail(id, "The phone is full.");
        assertFalse(new File(journal.folder(id), "part").exists());
        assertEquals(Collections.singletonList(id + "!The phone is full."), pending());
        // Android ends the app before a page could say so.
        endProcess();
        assertEquals(Collections.singletonList(id + "!" + ShareJournal.CUT_OFF), pending());
        assertEquals(id, resume(files("a")));
        journal.fail(id, "The phone is full.");
        journal.remove(id);
        assertTrue(pending().isEmpty());
    }

    @Test
    public void reportsAShareThatLeftNothingOnAFullPhone() throws Exception {
        assertTrue(shares.delete());
        assertTrue(shares.createNewFile());
        String id = begin(text("Words"));
        journal.fail(id, "The phone is full.");
        assertEquals(Collections.singletonList(id + "!The phone is full."), pending());
        journal.remove(id);
        assertTrue(pending().isEmpty());
    }

    @Test
    public void aSavedShareNeverLooksCutOffWhileItIsRemoved() throws Exception {
        String id = begin(files("a"));
        partOfAFile(id);
        save(id);
        // Android ends the app halfway: `source` goes first.
        assertTrue(new File(journal.folder(id), "source").delete());
        endProcess();
        assertEquals(Collections.singletonList(id), pending());
        assertTrue(new File(journal.folder(id), "share.json").delete());
        endProcess();
        assertTrue(pending().isEmpty());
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
        Intent foreign = new Intent(Intent.ACTION_SEND) {
            @Override
            public CharSequence getCharSequenceExtra(String name) {
                if (Intent.EXTRA_TEXT.equals(name)) throw new BadParcelableException("a class only the other app has");
                return super.getCharSequenceExtra(name);
            }
        };
        assertNotNull(ShareJournal.fingerprint(foreign));
        assertEquals(ShareJournal.fingerprint(foreign), ShareJournal.fingerprint(foreign));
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
