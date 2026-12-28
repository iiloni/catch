package org.iloni.catchnotes;

import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "IncomingShares")
public class IncomingSharesPlugin extends Plugin {
    private static final long MAX_BYTES = 100L * 1024 * 1024;
    // All outlive the activity: one that Android recreates while a share is still being saved
    // gets that share again, and has to leave it alone rather than save it a second time.
    /** A thread for each share, as an app that never hands over its file must not hold up others. */
    private static final ExecutorService savers = Executors.newCachedThreadPool();
    /** For what is quick. In order, so a repeat is taken up before the page asks what was cut off. */
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();
    private static ShareJournal journal;
    /** The plugin whose page is open now. */
    private static volatile IncomingSharesPlugin current;
    private Intent received;

    @Override
    public void load() {
        if (journal == null) {
            journal = new ShareJournal(new File(getContext().getFilesDir(), "incoming-shares"),
                    new File(getContext().getNoBackupFilesDir(), "saved-shares"));
        }
        current = this;
        receive(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) { receive(intent); }

    @Override
    protected void handleOnDestroy() { if (current == this) current = null; }

    /** Has the page look at what is pending. One that opens later does that by itself. */
    private static void tell() {
        IncomingSharesPlugin plugin = current;
        if (plugin != null) plugin.notifyListeners("shareAvailable", new JSObject());
    }

    private void receive(Intent intent) {
        // BridgeActivity delivers the first intent twice.
        if (!ShareJournal.isShare(intent) || intent == received) return;
        received = intent;
        String fingerprint = ShareJournal.fingerprint(intent);
        if (ShareJournal.isRepeat(intent)) {
            worker.execute(() -> {
                String id = journal.resume(fingerprint);
                if (id != null) savers.execute(() -> save(id, intent, true));
            });
        } else {
            String id = journal.begin(fingerprint);
            savers.execute(() -> save(id, intent, false));
        }
        // For an activity that is recreated with this same intent.
        intent.putExtra(ShareJournal.RECEIPT, true);
    }

    private void save(String id, Intent intent, boolean repeated) {
        try {
            stage(id, intent, repeated);
        } catch (Exception error) {
            android.util.Log.e("CatchShares", "Could not stage incoming share", error);
            journal.fail(id, "Could not store the shared content on this device. Share it from the other app again.");
        }
        tell();
        // Normal launches must not look at the same payload again.
        getActivity().runOnUiThread(() -> {
            if (getActivity().getIntent() == intent) {
                getActivity().setIntent(new Intent(getActivity(), MainActivity.class).setAction(Intent.ACTION_MAIN));
            }
        });
    }

    private void stage(String id, Intent intent, boolean repeated) throws IOException {
        File folder = journal.folder(id);
        folder.mkdirs();
        JSObject share = new JSObject();
        share.put("id", id);
        String title = ShareJournal.text(intent, Intent.EXTRA_SUBJECT);
        share.put("title", title.isEmpty() ? ShareJournal.text(intent, Intent.EXTRA_TITLE) : title);
        String caption = ShareJournal.text(intent, Intent.EXTRA_TEXT);
        if (caption.isEmpty()) caption = ShareJournal.text(intent, Intent.EXTRA_HTML_TEXT);
        JSArray files = new JSArray();
        try {
            ClipData clip = intent.getClipData();
            for (int i = 0; clip != null && caption.isEmpty() && i < clip.getItemCount(); i++) {
                CharSequence text = clip.getItemAt(i).getText();
                if (text != null) caption = text.toString();
            }
            List<Uri> uris = ShareJournal.files(intent);
            if (uris.size() > 20) throw new Exception("Share up to 20 files at a time.");
            for (Uri uri : uris) files.put(copy(uri, folder, intent.getType()));
            if (caption.trim().isEmpty() && title.trim().isEmpty() && files.length() == 0)
                throw new Exception("The other app did not send any content.");
        } catch (Exception error) {
            journal.clear(id);
            files = new JSArray();
            // The other app's permission to read its files can be gone by the time of a repeat.
            boolean unreadable = error instanceof SecurityException || error instanceof UnreadableException;
            String message = repeated && unreadable ? ShareJournal.CUT_OFF : error.getMessage();
            share.put("error", message == null ? "Could not read the shared content." : message);
        }
        share.put("text", caption);
        share.put("files", files);
        journal.save(id, share.toString());
    }

    /** The other app did not hand over its file. Not that this device could not keep it. */
    private static final class UnreadableException extends Exception {
        UnreadableException(IOException cause) { super(cause.getMessage(), cause); }
    }

    private InputStream open(Uri uri) throws UnreadableException {
        try {
            return getContext().getContentResolver().openInputStream(uri);
        } catch (IOException error) {
            throw new UnreadableException(error);
        }
    }

    private static int read(InputStream input, byte[] buffer) throws UnreadableException {
        try {
            return input.read(buffer);
        } catch (IOException error) {
            throw new UnreadableException(error);
        }
    }

    private JSObject copy(Uri uri, File folder, String fallbackType) throws Exception {
        if (!"content".equals(uri.getScheme())) throw new Exception("The other app sent an unsupported file link.");
        String name = "Attachment";
        String type = getContext().getContentResolver().getType(uri);
        if (type == null && fallbackType != null && !fallbackType.contains("*")) type = fallbackType;
        try (Cursor cursor = getContext().getContentResolver().query(uri,
                new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameColumn >= 0 && !cursor.isNull(nameColumn)) name = cursor.getString(nameColumn);
                int sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeColumn >= 0 && !cursor.isNull(sizeColumn) && cursor.getLong(sizeColumn) > MAX_BYTES)
                    throw new Exception("Share files smaller than 100 MB.");
            }
        }
        File file = new File(folder, UUID.randomUUID().toString());
        long size = 0;
        try (InputStream input = open(uri);
                FileOutputStream output = new FileOutputStream(file)) {
            if (input == null) throw new Exception("Could not read the shared file.");
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = read(input, buffer)) != -1) {
                size += read;
                if (size > MAX_BYTES) throw new Exception("Share files smaller than 100 MB.");
                output.write(buffer, 0, read);
            }
            output.getFD().sync();
        }
        if (size == 0) throw new Exception("The shared file is empty.");
        JSObject description = new JSObject();
        description.put("path", file.getAbsolutePath());
        description.put("name", name);
        description.put("mimeType", type == null ? "application/octet-stream" : type);
        return description;
    }

    @PluginMethod
    public void getPending(PluginCall call) {
        worker.execute(() -> {
            try {
                JSObject result = new JSObject(); result.put("shares", journal.pending()); call.resolve(result);
            } catch (Exception error) { call.reject("Could not read pending shares.", error); }
        });
    }

    @PluginMethod
    public void acknowledge(PluginCall call) {
        String id = call.getString("id", "");
        if (!ShareJournal.isId(id)) {
            call.reject("Invalid share id."); return;
        }
        worker.execute(() -> {
            journal.remove(id);
            call.resolve();
        });
    }
}
