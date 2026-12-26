package org.iloni.catchnotes;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/** What Android reads of an APK's signer differs by version, and Robolectric does not show it. */
@RunWith(AndroidJUnit4.class)
public class AppUpdatesInstrumentedTest {

    @Test
    public void readsTheSignerOfADownloadedApk() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PackageManager manager = context.getPackageManager();
        PackageInfo installed = manager.getPackageInfo(context.getPackageName(), AppUpdatesPlugin.FLAGS);
        // Its own APK stands in for a release, which has the same signer.
        PackageInfo downloaded = manager.getPackageArchiveInfo(context.getPackageCodePath(), AppUpdatesPlugin.ARCHIVE_FLAGS);
        assertNotNull(downloaded);
        assertTrue(AppUpdatesPlugin.sameSigner(AppUpdatesPlugin.signatures(installed), AppUpdatesPlugin.signatures(downloaded)));
    }
}
