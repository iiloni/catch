package org.iloni.catchnotes;

import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    // Long enough for a cold WebView to open the device's notes, short enough that a page that
    // never reports (a script error, a widget reloading it for another account) is not stuck.
    private static final long LAUNCH_TIMEOUT_MS = 3000;

    private Intent initialIntent;
    // Both only change on the main thread.
    private boolean launching = true;
    private LaunchScreenAnimation launchScreen;
    private ResumeRepaint resumeRepaint;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // The system removes its launch screen at the window's first frame, which is an empty
        // WebView. Keeping it over the page until the page reports its first screen
        // (LaunchScreenPlugin) shows the notes instead of the shell, the page and its notes
        // arriving one after another. It stays as a view on top rather than through
        // setKeepOnScreenCondition, which stops the window drawing: the WebView then ran the
        // page's startup at about half speed.
        SplashScreen.installSplashScreen(this).setOnExitAnimationListener((provider) -> {
            launchScreen = new LaunchScreenAnimation(this, provider);
            if (launching) launchScreen.breathe();
            else launchScreen.finish();
        });
        new Handler(Looper.getMainLooper()).postDelayed(this::finishLaunch, LAUNCH_TIMEOUT_MS);
        initialIntent = getIntent();
        // Delivery ids are ours: another app must not choose the id of an existing note.
        // They are never read from an intent. Our marker on one says only that Android may be
        // delivering it again, so another app's is taken off a fresh launch.
        ShareJournal.mark(initialIntent, savedInstanceState != null);
        registerPlugin(HapticFeedbackPlugin.class);
        registerPlugin(AttachmentsPlugin.class);
        registerPlugin(AppUpdatesPlugin.class);
        registerPlugin(AppIconsPlugin.class);
        registerPlugin(KeyboardInsetsPlugin.class);
        registerPlugin(IncomingSharesPlugin.class);
        registerPlugin(OutgoingSharesPlugin.class);
        registerPlugin(RemindersPlugin.class);
        registerPlugin(WidgetsPlugin.class);
        registerPlugin(VaultKeyPlugin.class);
        registerPlugin(LaunchScreenPlugin.class);
        registerPlugin(AppSwitcherPlugin.class);
        super.onCreate(savedInstanceState);
        // The page scrollbar is drawn by the WebView separately from nested CSS scrollers.
        WebView webView = getBridge().getWebView();
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        resumeRepaint = new ResumeRepaint(webView);
    }

    @Override
    public void onResume() {
        super.onResume();
        if (resumeRepaint != null) resumeRepaint.resumed();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && resumeRepaint != null) resumeRepaint.focused();
    }

    @Override
    public void onStop() {
        super.onStop();
        if (resumeRepaint != null) resumeRepaint.stopped();
    }

    @Override
    public void onConfigurationChanged(@NonNull Configuration config) {
        SystemTheme.changed(this, config);
        super.onConfigurationChanged(config);
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (resumeRepaint != null) resumeRepaint.trimmed(level);
    }

    @Override
    public void onDestroy() {
        if (resumeRepaint != null) resumeRepaint.destroyed();
        super.onDestroy();
    }

    /** Lets the launch screen leave. Later calls, such as from a reloaded page, do nothing. */
    void finishLaunch() {
        runOnUiThread(() -> {
            if (!launching) return;
            launching = false;
            if (launchScreen != null) launchScreen.finish();
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        // BridgeActivity also calls this with the initial intent during onCreate.
        if (intent != null && intent != initialIntent) intent.removeExtra(ShareJournal.RECEIPT);
        super.onNewIntent(intent);
    }
}
