---
paths:
  - "apps/web/android/**"
  - "apps/web/capacitor.config.ts"
  - "apps/web/src/lib/backButton.ts"
  - "apps/web/src/lib/keyboard.ts"
  - "apps/web/src/lib/launchScreen.ts"
  - "apps/web/src/lib/storageCopy.ts"
  - "apps/web/src/lib/native*.ts"
  - "apps/web/src/lib/systemBars.ts"
  - "apps/web/src/lib/widget*.ts"
  - "scripts/build-channel.ts"
---

# The Android app

- `./scripts/dev.sh android [--static] [--usb]` (host) installs Catch Dev on a connected
  phone. By default it loads Vite with live reload; `--static` bundles the frontend while
  using this worktree's HTTP API. Static installs need rerunning after web or native changes.
  `--usb` reaches the backend through adb instead of Tailscale in either mode.
- Live reload runs until Ctrl+C. On Linux, `down`, `destroy` and worktree removal use
  `/proc` to stop it. On other hosts, stop it with Ctrl+C before teardown.
- `pnpm --filter @catch/web android:sync` (host) builds the web app into the Android project.
- `catch` is a Java keyword, so the Android application id is `org.iloni.catchnotes`.
- A build with no `CATCH_CHANNEL` is the `dev` channel (`scripts/build-channel.ts`, ADR 0009).
  On Android it is the Catch Dev app, `org.iloni.catchnotes.dev`, so development installs sit
  beside the released stable and preview apps instead of replacing them.
- The app runs on `https://localhost`, a different origin than the server, so it authenticates
  with bearer tokens (`api.md` here). Android blocks cleartext HTTP by default, so the Android app
  needs the server on HTTPS.
- Android WebView can drop the page's tiles while the app is in the background and then show
  only its background on return until the first touch. `MainActivity` asks for a fresh frame on
  every warm resume (`ResumeRepaint.java`); keep that in place when changing its lifecycle.
  A background memory trim handled once the window is shown again blanks it the same way, so
  `onTrimMemory` redraws the WebView then.
- Android gives the app no `https` links (a server's host is not known at build time), so the
  public share page offers the app through the `catchnotes:` scheme in `lib/appLinks.ts`.
- The WebView writes `localStorage` to the disk up to a minute late, so swiping the app away loses
  what was stored last. `lib/storageCopy.ts` keeps a copy with Android, by a list of names. Add a
  new account or device setting to `COVERED`, and nothing the user wrote. Code that changes who is
  signed in calls `copyStorage()`, or an old copy could bring an account back.
- The on-screen keyboard overlays the page: see "Phones" in `web-ui.md` here.

Reminders are mapped in `docs/code/reminders.md`, with rules in `reminders.md` here. Widgets are in
`docs/android-widgets.md` and ADR 0022.
