package org.iloni.catchnotes;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.util.AtomicFile;
import androidx.core.content.IntentCompat;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Tells a share that Android delivers again from a new one, and one that was saved from one that
 * was cut off (ADR 0014).
 *
 * Android keeps the intent that started the app, and delivers it again when it restores the app
 * from Recents. That is its own copy, so nothing the app marks on an intent is on it. A share is
 * recognized by its content instead, and only when Android repeats one: sharing the same thing
 * twice makes two notes.
 *
 * Each share has a folder. It has a `source` from the start, which says what was shared, and a
 * share.json once all of it was saved.
 */
final class ShareJournal {
    /** Marks an intent that this app received before. Never trusted on one from another app. */
    static final String RECEIPT = "org.iloni.catchnotes.shareId";
    private static final String METADATA = "share.json";
    private static final String SOURCE = "source";
    static final String CUT_OFF = "Catch closed before your share was saved. Share it from the other app again.";
    /** Android repeats only the last few. Forgetting one costs a second note, never a share. */
    static final int REMEMBERED = 200;

    private final File shares;
    private final File record;
    /** What this process is still saving. Any other share without share.json was cut off. */
    private final Set<String> saving = new HashSet<>();
    /** Why shares could not be saved, until the page has said so. Without a reason, one was cut off. */
    private final Map<String, String> failures = new TreeMap<>();

    ShareJournal(File shares, File record) {
        this.shares = shares;
        this.record = record;
    }

    static boolean isShare(Intent intent) {
        return intent != null && (Intent.ACTION_SEND.equals(intent.getAction())
                || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
    }

    /** Whether Android may have delivered this share before. */
    static boolean isRepeat(Intent intent) {
        return intent.hasExtra(RECEIPT) || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
    }

    /**
     * Marks the intent an activity starts with. One that is restored gets the intent it had, which
     * may not have been received yet. On a new one, the marker could only be another app's.
     */
    static void mark(Intent intent, boolean restored) {
        if (!isShare(intent)) return;
        if (restored) intent.putExtra(RECEIPT, true);
        else intent.removeExtra(RECEIPT);
    }

    static String text(Intent intent, String key) {
        CharSequence value = intent.getCharSequenceExtra(key);
        return value == null ? "" : value.toString();
    }

    static List<Uri> files(Intent intent) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> streams = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (streams != null) uris.addAll(streams);
        } else {
            Uri stream = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (stream != null) uris.add(stream);
        }
        // Some senders provide only ClipData, or repeat EXTRA_STREAM in it.
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null && !uris.contains(uri)) uris.add(uri);
            }
        }
        return uris;
    }

    /** Stands for what was shared, or is null for a share with nothing in it. */
    static String fingerprint(Intent intent) {
        JSONArray content = new JSONArray();
        boolean empty = true;
        for (String key : new String[] {Intent.EXTRA_SUBJECT, Intent.EXTRA_TITLE, Intent.EXTRA_TEXT, Intent.EXTRA_HTML_TEXT}) {
            try {
                String value = text(intent, key);
                content.put(value);
                empty &= value.isEmpty();
            } catch (RuntimeException unreadable) {
                // Another app can put anything there, such as a class that only it has. This runs
                // on the main thread, so leave it to saving the share to report it.
                content.put(new JSONArray());
                empty = false;
            }
        }
        try {
            ClipData clip = intent.getClipData();
            for (int i = 0; clip != null && i < clip.getItemCount(); i++) {
                CharSequence value = clip.getItemAt(i).getText();
                if (value == null) continue;
                content.put(value.toString());
                empty = false;
            }
            for (Uri uri : files(intent)) {
                content.put(new JSONArray().put(uri.toString()));
                empty = false;
            }
        } catch (RuntimeException unreadable) {
            content.put(new JSONArray());
            empty = false;
        }
        if (empty) return null;
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(content.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte value : hash) hex.append(String.format("%02x", value));
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /**
     * Notes that a new share is being saved, and returns its id. Called before anything slow, so
     * that a share is known even if Android ends the app right after.
     */
    synchronized String begin(String fingerprint) {
        String id = uuidv7();
        saving.add(id);
        File folder = folder(id);
        folder.mkdirs();
        if (fingerprint != null) {
            // Not synced: what is written outlives the process, which is what Android ends.
            try (FileOutputStream output = new FileOutputStream(new File(folder, SOURCE))) {
                output.write(fingerprint.getBytes(StandardCharsets.UTF_8));
            } catch (IOException error) {
                android.util.Log.w("CatchShares", "Could not note an incoming share", error);
            }
        }
        return id;
    }

    /**
     * The id to save a repeated share under, or null if it needs no saving, as it was saved or is
     * being saved now. One that was cut off keeps its id, and one that never got here at all is a
     * new share.
     */
    synchronized String resume(String fingerprint) {
        // After a restart of the phone, Android has only the empty shell of an intent.
        if (fingerprint == null) return null;
        boolean known = false;
        for (String id : ids()) {
            if (!fingerprint.equals(source(id))) continue;
            if (isSaved(id) || saving.contains(id)) {
                known = true;
            } else {
                clear(id);
                failures.remove(id);
                saving.add(id);
                return id;
            }
        }
        return known || remembered().contains(fingerprint) ? null : begin(fingerprint);
    }

    /** The share can't be saved. The page gets the message, and until then this one is not saved. */
    synchronized void fail(String id, String message) {
        clear(id);
        failures.put(id, message);
        saving.remove(id);
    }

    /**
     * What the page has to take, the oldest first: the saved shares, and in place of each one that
     * is not saved and that nobody is saving, an error. Nothing is written for those, as a full
     * phone can be the reason.
     */
    synchronized JSONArray pending() throws IOException, JSONException {
        Set<String> all = new TreeSet<>(ids());
        all.addAll(failures.keySet());
        JSONArray pending = new JSONArray();
        for (String id : all) {
            if (isSaved(id)) {
                pending.put(new JSONObject(read(new File(folder(id), METADATA))));
            } else if (failures.containsKey(id) || (source(id) != null && !saving.contains(id))) {
                String reason = failures.get(id);
                pending.put(new JSONObject().put("id", id).put("title", "").put("text", "")
                        .put("files", new JSONArray()).put("error", reason == null ? CUT_OFF : reason));
            }
        }
        return pending;
    }

    /** The page has the share now, or has said that it failed, so only what tells a repeat stays. */
    synchronized void remove(String id) {
        // Android delivered it again since the page heard that it was cut off.
        if (saving.contains(id)) return;
        String fingerprint = source(id);
        if (fingerprint != null) {
            try {
                List<String> all = remembered();
                all.remove(fingerprint);
                all.add(fingerprint);
                remember(all.subList(Math.max(0, all.size() - REMEMBERED), all.size()));
            } catch (IOException error) {
                android.util.Log.w("CatchShares", "Could not remember a saved share", error);
            }
        }
        failures.remove(id);
        // First, or a share would look cut off if Android ended the app before the rest is gone.
        new File(folder(id), SOURCE).delete();
        clear(id);
        folder(id).delete();
    }

    /** Deletes what was saved of a share, but not that there was one. */
    void clear(String id) {
        File[] files = folder(id).listFiles();
        if (files != null) for (File file : files) if (!file.getName().equals(SOURCE)) file.delete();
    }

    File folder(String id) { return new File(shares, id); }

    /** Writes share.json, which makes the share a saved one. It is all there or not at all. */
    void save(String id, String metadata) throws IOException {
        File temporary = new File(folder(id), "share.tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(metadata.getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        }
        if (!temporary.renameTo(new File(folder(id), METADATA))) throw new IOException("Could not save the shared content.");
        synchronized (this) { saving.remove(id); }
    }

    /** The oldest first. */
    private List<String> ids() {
        List<String> ids = new ArrayList<>();
        String[] names = shares.list();
        if (names != null) for (String name : names) if (isId(name)) ids.add(name);
        Collections.sort(ids);
        return ids;
    }

    private boolean isSaved(String id) { return new File(folder(id), METADATA).isFile(); }

    static boolean isId(String id) {
        return id.matches("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    }

    private String source(String id) {
        try {
            return read(new File(folder(id), SOURCE));
        } catch (IOException none) {
            // A share from before there was a journal.
            return null;
        }
    }

    private List<String> remembered() {
        try {
            return new ArrayList<>(Arrays.asList(read(record).split("\n")));
        } catch (IOException none) {
            return new ArrayList<>();
        }
    }

    private void remember(List<String> fingerprints) throws IOException {
        AtomicFile file = new AtomicFile(record);
        FileOutputStream output = file.startWrite();
        try {
            output.write(String.join("\n", fingerprints).getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
        } catch (IOException error) {
            file.failWrite(output);
            throw error;
        }
    }

    private static String read(File file) throws IOException {
        return new String(new AtomicFile(file).readFully(), StandardCharsets.UTF_8);
    }

    private static String uuidv7() {
        SecureRandom random = new SecureRandom();
        long most = (System.currentTimeMillis() << 16) | 0x7000L | (random.nextInt(4096));
        long least = (random.nextLong() & 0x3fffffffffffffffL) | 0x8000000000000000L;
        return new UUID(most, least).toString();
    }
}
