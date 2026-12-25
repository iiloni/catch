package org.iloni.catchnotes;

import android.content.Context;
import android.content.SharedPreferences;
import android.webkit.JavascriptInterface;
import androidx.annotation.Nullable;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Keeps a copy of the accounts and settings in the page's `localStorage`. The WebView writes that to
 * the disk up to a minute late and has no way to ask for it, so swiping the app away lost what was
 * stored last. `lib/storageCopy.ts` gives the copy, and `index.html` puts it back. Both need an
 * answer at once, which a plugin's own calls don't give.
 */
@CapacitorPlugin(name = "StorageCopy")
public class StorageCopyPlugin extends Plugin {

    /** Capacitor calls this before it loads the page, which is when a WebView takes an interface. */
    @Override
    public void load() {
        getBridge().getWebView().addJavascriptInterface(new Copy(getContext()), "CatchStorageCopy");
    }

    /** One per origin: a live-reload build shares its data with a bundled one. */
    static final class Copy {
        private final SharedPreferences copies;

        Copy(Context context) {
            copies = context.getSharedPreferences("storage-copy", Context.MODE_PRIVATE);
        }

        @Nullable
        @JavascriptInterface
        public String read(String origin) {
            return copies.getString(origin, null);
        }

        /** Returns once it is on the disk: the process can be gone right after. */
        @JavascriptInterface
        public boolean write(String origin, String copy) {
            return copies.edit().putString(origin, copy).commit();
        }
    }
}
