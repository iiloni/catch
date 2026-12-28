---
paths:
  - "apps/web/android/**"
  - "apps/web/capacitor.config.ts"
  - "apps/web/src/lib/backButton.ts"
  - "apps/web/src/lib/keyboard.ts"
  - "apps/web/src/lib/launchScreen.ts"
  - "apps/web/src/lib/native*.ts"
  - "apps/web/src/lib/systemBars.ts"
  - "apps/web/src/lib/widget*.ts"
  - "scripts/build-channel.ts"
---

# The Android app

- `./scripts/dev.sh android [--static] [--usb] --target <device>` (host) installs Catch Dev on a
  connected phone. By default it loads Vite with live reload; `--static` bundles the frontend while
  using this worktree's HTTP API. Static installs need rerunning after web or native changes.
  `--usb` reaches the backend through adb instead of Tailscale in either mode.
- Agents name a device every time, with `--target` or `ANDROID_SERIAL`: the serial that
  `./scripts/android-device.sh start` prints. Never start an emulator in another way. Run `start`
  again for more time, and `./scripts/android-device.sh stop` when done. The owner's phone is often
  connected, so never install on it, or run `adb` against it, unless the owner asks.
- Live reload goes through `cap run`, which restarts the host's `adb` server when a query takes more
  than 5 seconds, and that disconnects wireless phones. Agents run it against an `adb` server of
  their own. A second server takes USB and paired wireless phones too, so export
  `ANDROID_ADB_SERVER_PORT=<port>`, `ADB_MDNS=0` and `ADB_MDNS_AUTO_CONNECT=0`, start it with
  `adb --one-device none start-server`, and check that `adb devices` lists only the emulator.
- `--static` doesn't use `cap run`, and doesn't wait for a device that is still starting. `start`
  returns once Android runs.
- `scripts/android-device.sh`, which picks the device and installs, is a shared file
  (`shared-files.md` here). It also starts and stops the checkout's emulator, with the rules in
  foundation's `docs/turn-queue.md`. `scripts/dev.sh` is this app's own and calls it.
- Live reload runs until Ctrl+C. On Linux, `down`, `destroy` and worktree removal use
  `/proc` to stop it. On other hosts, stop it with Ctrl+C before teardown.
- `pnpm --filter @catch/web android:sync` (host) builds the web app into the Android project. After
  a change to a Capacitor package, run it and commit the generated Gradle files that it changes.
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
- The on-screen keyboard overlays the page: see "Phones" in `web-ui.md` here.

Reminders are mapped in `docs/code/reminders.md`, with rules in `reminders.md` here. Widgets are in
`docs/android-widgets.md` and ADR 0022.
