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
import org.json.JSONObject;

@CapacitorPlugin(name = "IncomingShares")
public class IncomingSharesPlugin extends Plugin {
    private static final long MAX_BYTES = 100L * 1024 * 1024;
    private static final String CUT_OFF = "Catch closed before your share was saved. Share it from the other app again.";
    // Both outlive the activity: one that Android recreates while a share is still being saved
    // gets that share again, and has to wait for it rather than save it a second time.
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
        // After the share above, which may be one of these.
        worker.execute(IncomingSharesPlugin::reportCutOff);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) { receive(intent); }

    @Override
    protected void handleOnDestroy() { if (current == this) current = null; }

    /** A share that Android ended the app over, and did not deliver again, is not lost silently. */
    private static void reportCutOff() {
        for (String id : journal.cutOff()) {
            journal.clear(id);
            try {
                JSObject share = new JSObject();
                share.put("id", id);
                share.put("title", "");
                share.put("text", "");
                share.put("files", new JSArray());
                share.put("error", CUT_OFF);
                journal.save(id, share.toString());
                tell(new JSObject());
            } catch (IOException error) {
                android.util.Log.e("CatchShares", "Could not report a share that was cut off", error);
            }
        }
    }

    private static void tell(JSObject event) {
        IncomingSharesPlugin plugin = current;
        // An error waits for the page. A share does so in its folder.
        if (plugin != null) plugin.notifyListeners("shareAvailable", event, event.has("error"));
    }

    private void receive(Intent intent) {
        // BridgeActivity delivers the first intent twice.
        if (!ShareJournal.isShare(intent) || intent == received) return;
        received = intent;
        String fingerprint = ShareJournal.fingerprint(intent);
        String begun = ShareJournal.isRepeat(intent) ? null : journal.begin(fingerprint);
        // For an activity that is recreated with this same intent.
        intent.putExtra(ShareJournal.RECEIPT, true);
        worker.execute(() -> {
            String id = begun == null ? journal.resume(fingerprint) : begun;
            if (id == null) return;
            try {
                stage(id, intent, begun == null);
                // Normal launches must not look at the same payload again.
                getActivity().runOnUiThread(() -> {
                    if (getActivity().getIntent() == intent) {
                        getActivity().setIntent(new Intent(getActivity(), MainActivity.class).setAction(Intent.ACTION_MAIN));
                    }
                });
                tell(new JSObject());
            } catch (Exception error) {
                android.util.Log.e("CatchShares", "Could not stage incoming share", error);
                journal.clear(id);
                // With no page to tell, it stays a share that was cut off, which the next one reports.
                if (current != null) {
                    journal.remove(id);
                    JSObject failure = new JSObject();
                    failure.put("error", "Could not store the shared content on this device. Share it from the other app again.");
                    tell(failure);
                }
            } finally {
                journal.end(id);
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
            boolean unreadable = error instanceof SecurityException || error instanceof IOException;
            String message = repeated && unreadable ? CUT_OFF : error.getMessage();
            share.put("error", message == null ? "Could not read the shared content." : message);
        }
        share.put("text", caption);
        share.put("files", files);
        journal.save(id, share.toString());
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
        try (InputStream input = getContext().getContentResolver().openInputStream(uri);
                FileOutputStream output = new FileOutputStream(file)) {
            if (input == null) throw new Exception("Could not read the shared file.");
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = input.read(buffer)) != -1) {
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
                JSArray shares = new JSArray();
                for (String id : journal.ids()) {
                    if (journal.isSaved(id)) shares.put(new JSONObject(journal.metadata(id)));
                }
                JSObject result = new JSObject(); result.put("shares", shares); call.resolve(result);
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
