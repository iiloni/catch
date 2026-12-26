# Brand assets

Stable Gentle Drop SVGs and tokens in `branding/` are the canonical geometry sources.
The approved icon-only overlay in `branding/preview/` changes the icon gradient and primary
icon shadow paint. Its corrected gradient runs left to right, `(0,512) → (1024,512)`, with
`#8C68FF`, `#6044CF` and `#3B2AA6` at 0%, 55% and 100%. The primary landing shadow uses
`#231457` at 32% opacity with the stable shape and blur. These values follow the approved
primary artwork's bright violet and deep indigo; the preview spec records the reference
samples and the superseded muted palette. Stable cream `#FFF9F0`, charcoal `#292B2D`,
geometry and all size rules remain authoritative. The overlay never supplies application
UI tokens or theme colors.

The additive development/testing extension in `branding/dev/` derives directly from stable.
Its diagonal `(0,0) → (1024,1024)` gradient uses `#9AD6FA`, `#69B3F4` and `#3C86EC` at
0%, 55% and 100%; the landing shadow uses `#225E92` at the unchanged 18% opacity.
It identifies development builds on Settings > Update and is not an official
release channel. Its spec, tokens and four supplied SVGs are authoritative; no blue
values enter application UI, splash images or theme colors.

## Regeneration

From the repository root, with Python 3.10+ and ImageMagick `magick` with SVG support installed:

```bash
python3 branding/preview/derive-preview-icons.py
python3 branding/preview/derive-preview-icons.py --check
python3 branding/dev/derive-dev-icons.py
python3 branding/dev/derive-dev-icons.py --check
./scripts/generate-brand-assets.sh dev
./scripts/generate-brand-assets.sh preview
./scripts/generate-brand-assets.sh stable
# Or regenerate all three treatments:
./scripts/generate-brand-assets.sh all
```

For a preview-only or dev-only change, run only that treatment's command so the other outputs
stay untouched. The generator defaults to stable for compatibility. Preview and dev generation
first derive their four SVGs and run `--check`; both derivation modes (write and check) enforce
the fingerprint guard. CI checks both overlays. Raster exports use the same ImageMagick sampling as stable: render
the 1024-unit SVG, resize with Lanczos, strip metadata and write RGBA PNGs.

| Final size | Stable source | Preview source | Dev source |
| --- | --- | --- | --- |
| 128 px and above | `catch-icon-master.svg` | `preview/catch-icon-preview.svg` | `dev/catch-icon-dev.svg` |
| 48–127 px | `catch-icon-small.svg` | `preview/catch-icon-preview-small.svg` | `dev/catch-icon-dev-small.svg` |
| 16–47 px | `catch-favicon-mark.svg` | `preview/catch-favicon-preview.svg` | `dev/catch-favicon-dev.svg` |

Browser assets live in `apps/web/public/` for stable and `apps/web/public/preview/` for
preview and `apps/web/public/dev/` for development, with the same filenames in separate paths:
three SVG copies, 16 and 32 px PNG favicons, ICO frames at 16/24/32/48 px,
180 px Apple touch icon, 192 and 512 px PWA icons,
and a 512 px maskable icon. The root `favicon.ico` remains stable.

Android uses its existing density sizes: legacy regular/round launcher icons at
48/72/96/144/192 px and adaptive layers at 108/162/216/324/432 px. Every flavor inherits
the stable resources in `apps/web/android/app/src/main/res/`; preview and dev have no
launcher resource overlays. Separately named `ic_launcher_preview` resources in main
provide an optional purple launcher icon for every flavor. Separately named
`ic_launcher_dev` resources supply the dev default; only dev builds offer the Dev choice.
StableIcon, PreviewIcon and DevIcon
aliases select the launcher artwork while MainActivity remains enabled for other intents.
The adaptive XML uses the selected background and shared foreground and monochrome resources. The foreground is the unchanged `catch-adaptive-foreground.svg`,
retaining transparency, scale 0.76,
position and safe area. Maskable PWA icons composite that same foreground with the
variant's full-bleed background; the chosen PWA manifest selects its maskable icon.
System tint removes colors from themed icons.
Settings > Update shows the installed app's channel icon on Android and the server's channel
icon on the web, falling back to development while channel metadata is unavailable.
Splash images and other application styling remain unchanged.

Notifications show the monochrome mark in Android's status bar, which draws it from alpha
alone. The app's reminders use `res/drawable/ic_stat_catch.xml`, a hand-kept vector of
`catch-mark-mono-light.svg` scaled to fill the 24 dp box; web push uses
`apps/web/public/notification-badge.png`, which the generator trims from the same SVG. Both
are shared by every channel.

## Wordmark lockups

`branding/wordmark/` adds the shared outlined Catch lettering, its layout tokens,
generator, resolved icon mapping, and original Manrope font/license/provenance. The font
is a design source only; application typography and runtime fonts are unchanged.
The wordmark tokens include the approved full-detail lockup policy and revised horizontal
minimum. Icon-only tokens remain unchanged. The lettering
SVGs and original font/license are retained byte for byte. Saved reference composites
are omitted: all 36 SVGs and their input-hash manifest in `apps/web/public/wordmark/`
are generated from the current stable, corrected preview, and dev icon masters.

Regenerate and verify from the repository root with Python 3 (no extra dependencies):

```bash
python3 branding/wordmark/compose-catch-lockups.py --icons-json branding/wordmark/wordmark-icon-inputs.json --output-dir apps/web/public/wordmark
python3 branding/wordmark/compose-catch-lockups.py --icons-json branding/wordmark/wordmark-icon-inputs.json --output-dir apps/web/public/wordmark --check
```

CI runs the verification command. Regenerate lockups after any approved icon source
change; the icon-only raster pipeline remains separate.

`BrandLockup` reads the wordmark tokens for proportions, clear space, minimum widths,
and detail thresholds. Its icon size is in CSS pixels (density-independent pixels in
Android's WebView), measured again when the available width changes. Every lockup uses
primary artwork with both motion marks and the landing shadow. Below the 96 px tight
width minimum in either orientation, it shows the current channel's icon-only asset,
selecting primary at 128 px, small at 48–127 px, and micro below 48 px by displayed icon
size, irrespective of device pixel ratio. Each image has one accessible “Catch” label;
lettering is never live text.

Sign-in uses a horizontal lockup with a 48 px icon. Gallery, Deck and Search use a 28 px
horizontal lockup fixed at the top left; it fades out as the title pill takes its place
once the page scrolls. Toolbar space is reserved, and selection hides this branding.
Android's existing first-run server setup uses a stacked lockup with a 96 px icon;
Settings > Update's existing product area uses a stacked lockup with an 80 px icon.
Inside the app, branding always uses stable
artwork, except Update, which keeps its existing installed-app/server channel selection.
Released builds default app icons and favicons to stable artwork; dev builds keep blue
dev artwork by default and offer all three icon treatments. General settings on a
preview server can select preview icons for this device; the choice does not change
other in-app branding or Update’s channel identity. Reminder notifications follow the choice:
on the web they show the chosen icon, and on Android they tint Catch's mark with its colour.
An Android shade that draws app icons shows the application icon instead, which is stable's
on stable and preview builds and dev's on dev builds. The picker shows one selected icon
preview above its text-only segmented control. Web previews use the manifest’s 512 px
PWA PNG; Android previews render the chosen alias’s packaged launcher drawable at 256 px,
including its adaptive foreground scale and the platform mask. Displaying a preview at
80 CSS px does not select simplified small/favicons; install artwork stays authoritative. `BrandLockup`
defaults to stable; Update passes its channel explicitly. Ink follows the resolved app theme (including stored preferences),
with a surface override for a differently themed surrounding surface.

All these surfaces use SVG directly on web and Android, preserving gradients and filters
without density-specific bitmap exports or VectorDrawable conversion. Launcher/adaptive,
PWA and favicon resources remain icon-only, defaulting to stable in released builds and
dev in development builds. Preview is available by choice on preview servers; dev builds
can choose any of the three treatments. Android system splash resources stay stable. Dev
remains a development build, with release builds still forbidden. No API, synced shape,
queued write, protocol version, route, application palette, or typography changes.

## Channel selection

The release workflow's existing tag parser selects stable from `vMAJOR.MINOR.PATCH` and
preview from `vMAJOR.MINOR.PATCH-preview`. Its `channel` output becomes the build-only
`CATCH_CHANNEL` for Android web sync and the Docker build argument. It defaults to dev
and rejects unsupported values. Browser favicon links, Apple touch icons and PWA manifest
icons default to stable root paths for released builds and `/dev/` paths for dev builds.
A device preference on a preview server
selects `/preview/` icon paths and `/manifest-preview.webmanifest`. All manifests have
the same app id, start URL, scope and share target, and are cached for offline use.
Dev builds can select `/manifest-dev.webmanifest`, `/manifest-preview.webmanifest` or
`/manifest-stable.webmanifest`; the stable variant uses root icon paths.
Installed web apps may ask users to approve an icon change; browser support varies.
The `/preview/` and `/dev/` artwork
remains available for Settings > Update, including its icon-only fallback. PWA names,
URLs, theme/background colors and release behavior are unchanged.

Android launcher resources come from `src/main/res` for every flavor and build type.
The asset generator writes stable Android resources and separately named preview
and dev resources into main. Regeneration never
restores channel launcher overlays. Capacitor uses `CATCH_CHANNEL` for
its default flavor too. Sync the matching web channel before building an APK:

```bash
./scripts/dev.sh build stable
./scripts/dev.sh build preview
./scripts/dev.sh build dev

# Host commands for Capacitor and Android (JDK 21 and SDK 36):
CATCH_CHANNEL=stable pnpm --filter @catch/web android:sync
(cd apps/web/android && ./gradlew assembleStableDebug)
CATCH_CHANNEL=preview pnpm --filter @catch/web android:sync
(cd apps/web/android && ./gradlew assemblePreviewDebug)
CATCH_CHANNEL=dev pnpm --filter @catch/web android:sync
(cd apps/web/android && ./gradlew assembleDevDebug)
# Install the dev flavor with live reload on a connected phone:
./scripts/dev.sh android [--static] [--usb] [--target <device>]
```

Release signing still requires the values in [Releasing and deployment](releases.md).
An unset `CATCH_CHANNEL` selects dev for web builds and Capacitor's default flavor.
`./scripts/dev.sh android` explicitly installs dev. Debugging never reclassifies stable or
preview: released flavors default to amber launcher icons and can choose purple on a
preview server; dev defaults to blue and can choose all three. Their names and Update
artwork identify the actual build.
Application IDs remain `org.iloni.catchnotes`, `org.iloni.catchnotes.preview` and
`org.iloni.catchnotes.dev`; dev release APKs remain forbidden. A local production image can
select preview with `docker build --build-arg CATCH_CHANNEL=preview --target production .`;
the build argument defaults to dev.

## Stable fingerprint review

All seven SVG fingerprints from the supplied extension matched the repository byte for
byte. The stable token JSON was already formatted with inline arrays by Biome. Serializing
the repository's parsed JSON with Python `json.dumps(..., indent=2)` and a trailing newline
reproduced the supplied fingerprint
`25b1578f46c88a700700ab39e35268f72e2d0185aa6b17fcf92a4069057d4fb5` exactly.
This establishes a whitespace-only difference, with identical geometry, paint and tokens.
Only the preview overlay's expected token fingerprint was updated to the repository's
`7ec6bb657154edc350ecb21a3936be7443fe215667b2edc5333cf4ed99e85a04`.
No stable source was changed. Future mismatches require the same deliberate review before
updating fingerprints; never bypass the guard or maintain separate preview geometry.

The dev extension supplied the same older JSON fingerprint. The same reserialization check
again reproduced it exactly, and all seven supplied stable SVG fingerprints matched.
Only the dev overlay's expected token fingerprint was updated to the current repository
hash above. Its four supplied SVG derivatives then passed `--check` unchanged.
Stable and corrected preview sources and generated assets were preserved byte for byte.
