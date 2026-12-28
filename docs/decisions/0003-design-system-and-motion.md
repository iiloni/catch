# 0003: Design system and motion

Status: accepted (2026-09-27)

## Context

The first Android build was the desktop layout squeezed onto a phone: text ran under the
status bar, a header held three text tabs, and touch devices had no way to act on a note
without opening it. The redesign is phone-first, with desktop as the wide version of the same
layout.

## Decisions

**Look.** The approved Gentle Drop mark in `branding/` supplies a three-stop amber gradient
(`#FFE174`, `#FFC247`, `#FFA32B`), a cream card with two charcoal lines, and two motion marks.
The supplied small and favicon variants simplify it at their defined raster sizes, while
the supplied foreground and background SVGs form the Android adaptive icon. The approved
icon/wordmark lockups use complete primary artwork at every displayed size, preserving
both motion marks and the landing shadow; size-based simplification applies to icon-only
fallbacks. The 28 px header icon has a roughly 97 px tight horizontal lockup, above the
revised 96 px minimum recorded in the wordmark tokens. The approved
middle amber (`--brand`) colors controls and focus, and the gradient marks the icon and
compose button. Warm graphite neutrals give both light and dark
themes a quiet canvas. Titles use Bricolage Grotesque, everything else Figtree, both bundled so they work
offline. Note colors are generated in OKLCH with one lightness and chroma per theme, so text
contrast is the same on every color. Menus, sheets and the dock use frosted glass
(`glass`, `glass-thick` utilities in `styles.css`).

**Navigation.** A floating dock with three icon-only tabs (Deck, Gallery, Search) and a detached compose
button. Tapping Gallery while on a gallery page shows a separate segmented control
floating above the dock for Gallery, Reminders, Archive and Trash (`GallerySwitcher`); holding Gallery opens
it and lets the finger slide straight onto a segment. With the vault's toggle shown, Reminders and the toggle
sit centered on a row above the other three; without it, the four pages share one row.

The browsing dock slides down out of view after 48 px of document scrolling in one
direction and returns after 48 px upward; reversing direction starts that distance again.
The top 48 px always shows it. The bottom edge blur slides offscreen on the same spring,
so hidden controls leave no band of blur behind. Page padding stays constant to avoid
changing the scroll range. Navigation reveals the dock, as do keyboard focus and opening a
note, composer, picker, filter panel or preview overlay. Those interactions and horizontal
page transitions keep it visible; nested scrollers do not drive it. Reduced motion switches
immediately.

Settings is a page of its own (`/settings/<page>`) behind the gear in the Gallery's header,
split into User and admin-only Admin sections (ADR 0011), with pages listed in
`SETTINGS_TABS` (`src/lib/settings.ts`), each a route file under
`routes/_app/settings/`. On phones it shows one page at a time: the dock's tabs become a
selector naming the open page and the compose button becomes a back button. Tapping the
selector floats a card of the pages above the dock (`SettingsTabPicker`), and holding it (or
sliding off it) opens the card under the finger, so letting go on a page picks it. From 768 px
the pages are listed in a column beside the open one, the dock steps aside, and the header
holds the back button. Opening Settings pushes a history entry and switching pages replaces
it, so back leaves Settings in one step. On phones a capped vertical pull also leaves
Settings: down at the page's top or up at its bottom, using the note editor's release
threshold and haptic tick. Scrolling between the edges stays native, and short pulls spring
back. The title, content, fixed header, dock and bottom blur share one vertical offset, so
the entire page moves together. The fixed layers apply it themselves rather than inheriting
a transformed page ancestor, preserving their viewport positioning and glass.
Sheets float above the bottom safe area or keyboard with a small gap and rounded corners on
all sides, so they do not meet the keyboard's rounded top edge.
Tabs replace history entries, so the back gesture leaves the app instead of cycling tabs.
Horizontal touch swipes move the three main pages in dock order (Deck, Gallery, Search)
with the finger, without wrapping at either end (`MainPagePager`). The current page and
its incoming neighbour are live while dragging; distance and release velocity choose
whether a spring finishes the move or returns home. A swipe that will arrive replaces the
URL as the finger lifts, without a second View Transition, and its spring finishes on the
new route with the page it left mounted and inert. The next touch therefore lands on the
arriving page and can take over the spring, rather than on a page about to unmount, whose
touch events would stop reaching the pager. Each touch is judged by its own travel and
velocity, so one that catches a settling page moves one page on from where it was heading,
and one that barely moves lets it arrive. Short, vertical, held or cancelled gestures
stay on the current page. Reduced motion navigates on release without sliding.
Only page code is prefetched; the neighbour mounts on a horizontal drag and becomes the
active page without remounting after a completed swipe. At rest one page is mounted. Each
page retains its vertical scroll position for this browsing session. Headers portal into
an untransformed host beside the page content and share its horizontal motion value,
preserving fixed positioning and glass. The dock stays on the viewport; its tab indicator
and icon emphasis, Search field, text and compose/filter button follow the same live page
position through dragging, reversal and settling. Only visual motion is previewed: controls
remain owned by the active route until the swipe commits. Incoming pages are inert and do
not publish selection, search-filter or header state until activated.
The page views live in ignored `routes/_app/-pages` helpers; the three file routes select
their URLs while the pager owns the views. Any other route between these three pages, such as
a dock tab, slides them side by side on the same spring instead of a View Transition, so a
tap and a swipe move the same way. The spring starts the frame after the pages it passes have
mounted, so their first render does not eat its opening; a jump from Deck to Search passes the
Gallery. The dock keeps its own animation for a tap, whose indicator has already moved under
the finger. Other routes keep their View Transitions, as do these pages under reduced motion.
Cards and controls keep their gestures, except Search's tap-only tags, recent searches and
result rows, which also allow page swipes (and suppress their click after a horizontal drag).
Their taps, vertical scrolling and result long presses still work. Text inputs, menus and
other gesture owners remain excluded. Horizontal scrollers take priority while they have
room in the swipe direction, and reaching their edge requires a fresh swipe to navigate.
The screen's outer 24 px stay available to system back gestures. Swipes are disabled while
a note, composer or search filter panel is open. Swiping into Search leaves its field
unfocused, so browsing does not summon the keyboard.
With a query or filters active, a downward touch pull at the top of Search clears both
(`PagePull`). Where Settings > Vault turns it on, the same pull at the top of the Gallery or the
Deck enters or leaves the vault (ADR 0020). It starts anywhere a page swipe can, plus result rows and filter chips,
and leaves text fields, inner scrollers mid-scroll, held presses and selection mode alone.
Neither is cheap to undo (clearing has no undo, and leaving can lock the vault), so only
distance past the threshold commits, never a fling;
the page stays still while a glass pill is drawn down from above the screen, arriving as
letting go starts to act. Unlike the sync pill it may cross the status bar, because it only
comes when the finger draws it and it rests below the safe area. Its words then change as a header toolbar's controls do: they
crossfade while the measured width animates. A pull keeps the words it began with until the pill
is out of sight, so leaving the vault does not flash "open" on the way up. A pull that asks for
the vault's password hands its pill to the form instead of sending it back up: the pill fades
where it is as the dialog starts from its exact shape and place, then opens into the form while
moving into position using a clip and a translation, which keeps the text at its normal size.
If vault status loads mid-spring, the surface grows from its current outline to the new
form bounds. The contents fade in once there is room. With reduced motion the pill and
dialog fade in at rest.
While a note is open the dock stays put and becomes the note's toolbar (`NoteDock`: color,
attachments, move, pin); the color button grows the dock upward into a palette, and archive/unarchive and trash
live in the editor's top right. Tapping the move button grows the dock upward into a destination picker: Deck columns
stack in a wider left column, with one full-height Gallery target on the right. A brand
border and check mark show the current location. The move button also shows its location:
a dashboard for Gallery, or columns with the current column's accent line underneath. Holding the button (or sliding off it)
also opens the picker, and letting go on a destination moves the note there. Desktop
card toolbars open the same picker in a floating glass popover, like the color selector,
so choosing a destination does not resize the card. The editor therefore is a non-modal dialog, with the page
behind it made `inert`.

On phones the note scrolls behind its floating back and trash controls, with the Gallery's
masked edge blurs at the top and above the keyboard at the bottom. The centered glass sync
pill slides down from the top while writes are pending and stays for two seconds after they
finish before sliding away; save failures remain visible. Its measured width follows the
same spring as the header toolbars while its icon and text crossfade. It also says "Syncing…" while
changes from other devices may still arrive after the app opens or comes back. On a page without an
open note the same pill then floats centered above the dock, as a phone's header has no room for it:
under the dock's menus, over the page, and transparent to touch. The edited timestamp
follows the note content, centered in the scroll area.
The pill's slide is clipped at the header's safe top edge, so it never draws over Android's
status bar. The sides stay open and the clip extends below the header so the resting shadow
can fade out. Header toolbars clip their changing controls separately from the glass surface;
gallery cards clip only while swiping, and the quick-note popup uses a clip path only during
its flight into a card. Resting surfaces keep their outer shadows.
Motion uses pixel translations within the sync pill's clip instead of resolving a
percentage/calc transform against changing native insets.

**Header toolbars.** Page controls sit in toolbars in the header's top corners (the
Gallery's sort and settings, the Deck's column editor, Archive and Trash's back button and
Empty trash). A toolbar grows out of its corner when it gets controls, and when its controls
change it animates its width (never scale) to fit the new ones while the old ones fade out.
Every page shares `TabPageHeader`: a large centered
title that moves into the top left corner as a glass pill once the page has scrolled 20 px.
Archive, Trash and Reminders drop the back button's “Gallery” label when the title joins it
there, since a phone cannot fit the label, the title and Empty trash in one row.
Long titles reduce their expanded font size to fit the page's width, keeping the full name
on one line and measuring again when the page resizes or the font loads.
The title follows the page for those first 20 px, so the content below keeps its distance
from it and a small scroll (a nudge, or the start of Android's swipe home) changes nothing
else in the header. It then leaves for the corner while still below the header's row: on a
phone the centered title is wider than the gap between the corners, and on the narrowest
(360 px, five controls) it rests 25 px below them, so riding the page further ran it into
the controls on the right. The title always rides the page up to where it leaves, so there
is no in-between state to settle or snap: the scroll alone says which form it has, with no
separate thresholds for leaving and returning. A swipe from the bottom edge that the system
takes for itself reaches the page first and is then cancelled, so the page goes back to
where that touch found it (`lib/systemGestures.ts`). Until then
their top right controls are flat buttons on the page, and they gain the same glass as the
title does. Selecting notes always shows the glass. Settings uses the open page's title on
phones and “Settings” on wide screens, where its title pill sits beside the Back toolbar.
The masked top edge blur appears with the pill, and both follow Settings' swipe offset.
The stable horizontal Catch lockup sits fixed in the header's top left corner on these
pages without a Back toolbar, and fades out as the title becomes a pill in that corner. It
does not scroll with the page, which would carry it under the system status bar.
Anything flung into its top or bottom carries on past the edge and springs back
(`lib/scrollBounce.ts`), since the browser's own overscroll is off and a fling would
otherwise stop dead. One listener covers the page and every scroller inside it, so a new
scroller needs nothing. The bounce scales with the speed of arrival up to 36 px, or 12% of a
small scroller's height; a slow arrival, a jump, a scroll under a resting finger and one made
by the scroller changing height (the keyboard opening) stop at the edge, as does everything
with reduced motion. The page moves by `top` rather than a
transform, which would unpin the fixed header and dock; those stay put, and only the large
title rides the page off its top. A scroller's children in view take the bounce as an added
transform, so the scroller keeps its place and its clip.
It reserves room for the right toolbar (including sync status), using icon-only branding
when a narrow page pane cannot fit the minimum lockup width. The icon alone keeps the size
and place it has in the lockup, and the two crossfade; the lockup is never squeezed into a
smaller mark. The title pill gives way the same way: each page passes `TabPageHeader` an
icon, and where the pill's words do not fit between the corners (a page beside a note on a
small tablet) the pill is a circle holding that icon, still the heading and still the way
back to the top. Where not even that fits, the corner is left empty rather than running the
pill under the controls. Both are judged by measured fit, not breakpoints, since the room
depends on the page's controls, its back button and its title; a pill that gave up its words
waits for 8 px to spare before taking them back, so dragging the split across the exact
width does not flicker. Selection hides the branding
so the count and selection actions have the corners to themselves.

**Selection.** As in Keep, a long press on a card in the Gallery, Deck, Archive or Trash
selects it (in the Gallery and Deck, the same press picks it up to rearrange it), and while
any note is selected a tap selects or deselects one instead of opening it. Dragging in the
press that starts selecting deselects the card as soon as it moves beyond the hold
tolerance; dragging an existing selection keeps it. With a mouse, a
check at the card's corner appears on hover. A close button with the count takes the top
left, and the selection's actions (`SelectionToolbar`) take the top right toolbar: color,
tags, archive, move to trash and copy, with a Move picker in the Gallery and Deck, Unarchive
in the Archive, and Restore and Delete forever in the Trash. Move offers Deck columns and
Gallery, using the same full-width inset popover on phones as color and tags. Choosing a
destination ends selecting. Back and Escape end selecting after closing any open picker.

In the Deck, dragging a card while notes are selected gathers the whole selection: the other
cards fold out of their columns and fly into a stack under the finger, with the count on it.
Dropping the stack in a column places the notes there together, in board order, and keeps
the selection. Moving a single card ends selecting; a long press without moving it keeps
it selected. While any card is held, "Send to gallery" and "Cancel" targets float above the
dock, Cancel nearest it; dropping on Cancel changes nothing and keeps the selection.

**Wide screens.** On tablets and unfolded foldables (at least 672 × 480 px) an open note
opens in a pane beside the page instead of covering it, as in a list-detail layout. The page
stays usable: it keeps its own dock (tabs and compose), the note gets a second dock under its
pane, and the note itself is a large rounded card between its back and trash toolbars at the
top and that dock at the bottom, so it reads as the page's card opened up. Tapping another card swaps the pane's note in place (replacing the history entry, so
back still closes the note in one step). A grip in the gutter resizes the split; the page keeps
at least 280 px and a quarter of the screen, the note at least 340 px, and the page's share is
saved so it survives rotation and unfolding. Below 480 px of note width (520 px with the
Gallery's expand control), undo and redo float
above the note's dock as on phones, leaving the header's actions and compact sync pill room
to fit. Wider panes keep undo and redo beside Back. The pane does not use the container transform:
opening it narrows the page, which moves the card it would grow from, so a morph chases a moving
target and two morphs cross when switching notes. Instead the pane slides in from the screen's
edge and back out (`paneReveal`), and a note opened while another is showing fades in over it.
The page takes its new width at once, so its cards reshuffle once under the moving pane, while
fixed UI over the page follows the pane's edge through `--note-pane` (`src/lib/splitView.ts`).
A page wider than its content is centered between gutters, which a narrower page loses; its
content keeps its place on screen and crosses over the whole of the pane's slide
(`usePageGutterShift`), a transform that is gone once the pane rests. Centering it in the
space the pane leaves would use the gutter up while the pane is part of the way in, packing
the move into the fastest stretch of an opening slide and the slowest of a closing one. The
header's left corner (brand, title pill, back button) is offset to stay over the page's edge
(`useHeaderGutterShift`); its centered title and right toolbar keep following the pane. The page's wrapper spans the screen and clips
there, so cards still on their way to a narrower page reach under the pane, not past it.

**Gallery layout.** Masonry or a single column is a choice only on a narrow page, one whose
grid fits two columns and is under 592 px (`src/lib/galleryLayout.ts`). Narrower, masonry is one
column anyway; wider, the Gallery stays in masonry and the toggle is hidden, since one column
would only stretch its cards. The choice is kept per screen state, a matrix of folded by split,
because a foldable can want masonry on its outer display but one column beside a note. A page
cannot see a hinge, so "folded" means the screen is below the split limits (`isFolded`). Two
cells never apply: no such screen can split, and a whole page on a screen that can split is
always past the width limit.

**Grid resizes.** When a grid's columns change width (switching the Gallery between masonry
and a single column, or a note pane opening or closing), cards on screen spring to their new
width along with their new slots; the rest jump. The width itself is animated rather than
scaled, so text reflows and stays crisp. A card is measured once at its new width before it
starts, and not again until it arrives, so the layout is settled from the first frame and
nothing is laid out twice. A continuous resize (the window or the split handle being dragged)
is followed exactly instead of sprung behind.

A resize is a long frame: every card is measured again, and opening a pane mounts a note
beside the page. A spring keeps time, so one started in that frame lost its first moments to
it and appeared most of the way there. The cards' springs therefore start once the frame is
painted, and the pane slides in the same way, following the spring it leaves on but
advancing by frames (`animateSteadySpring`), as the container transform does. Closing the
pane is the same long frame, since the page takes its full width at once, and leaves the same
way; a pane closed while still sliding in turns back on its spring, keeping its speed.
The Deck does not split: its columns need the whole width, so a note opened there pops up
over the board as a centered panel, as on other wide screens (`canSplit` takes the page).
The Gallery pages and Search split. In Gallery, Reminders, Archive and Trash, an expand
button beside the note's Back button hides the page and gives its width to the same
note pane. Its rounded card, header, dock and editor stay mounted; Show gallery restores
the saved split width. The device remembers the choice independently of the split ratio.
The Gallery, its header and its dock keep their split widths and fade out together; they
fade back into the same positions when restored. The note's growing width is separate from
the space reserved for the page's fixed controls, so they never squeeze toward the edge.
One pane spring moves the note's left edge, its width, its dock and the Gallery fade together, advancing by
painted frames so busy rendering cannot skip its entrance. The preview layout is chosen from
both endpoint widths before expansion: the card reserves the sidebar's space on that same
spring while its inline links, media and tags fade and collapse. The fixed-width sidebar
fades into the opening space, so previews never stretch across the note and then snap to a
column at an intermediate breakpoint. A note's first tag, file or link opens the sidebar,
and removing its last one closes it, on the same pane spring: the card narrows or widens
rather than jumping, and a new tag goes straight to the sidebar instead of showing below the
note first. Only the destination link list reports visibility to
the dock while the two copies crossfade. A tap can reverse it from its
current width, with no text scaling, and reduced motion changes the layout immediately. Folding to phone
width temporarily uses the phone layout; unfolding restores the chosen pane layout.
Search keeps its ordinary split. Landscape phones are too short for two panes and keep
the centered panel.

**Motion.** [Motion](https://motion.dev) drives everything, with spring presets in
`src/lib/motion.ts`. Springs are interruptible, which is most of what makes the dock feel
native; CSS `linear()` springs can mimic the curve but not the interruption. A surface that
folds shut to nothing, like the Search filter panel, uses an eased curve (`curves.fold`)
instead: a bounce carries its height below zero, which the browser ignores, so a sliver stays
drawn until the spring settles, and a spring without one slows into a long tail that reads as
something left behind.

The card-to-editor transition is a hand-rolled container transform
(`NoteEditorOverlay`, `src/lib/noteTransition.ts`): the editor's surface is translated onto the
card and given its size, which can be taller than the viewport, then both animate to full
screen. The editor inside keeps its own size and viewport and is cut off at the surface's
edge, so content is never scaled and text stays crisp. The surface's box does the cutting,
not a `clip-path`: a changing clip path is drawn again with everything under it on every
frame, which a phone's GPU cannot keep up with, while a box that changes size only moves the
edge its layers are cut at. For the same reason the dimming backdrop, the card's face and the
editor's content are layers of their own while they fade (`will-change`), the dock's
controls are a layer of their own while a note is open or moving (by `will-change: transform`,
which does not make a backdrop root), and its note toolbar arrives without a blur: a phone
builds what draws each strength of blur the first time it is used, which was the first note
opened. That layer is the wrapper inside the dock and not the dock itself, which clips
sideways: as a layer it cut off what floats above it, so the Gallery switcher and a note's
undo and scroll buttons could not be tapped.

A phone's GPU also builds a pipeline the first time each kind of thing is drawn, and the first
note opened after a launch drew about twenty kinds for the first time (some 50 ms, half of it
during the transition). `GpuWarmup` therefore draws a sample of an open note and of its dock
at 1% opacity for a moment after the app starts, so they are built while nothing moves. It
costs one slower frame (25 to 40 ms on the phone it was measured on) about a second and a
half after launch. It is a workaround for how Android's WebView draws, not part of the
design: it can be removed without changing anything a person sees, and a note or dock that
gains a new kind of element should gain one in its samples.

The transition runs on the main
thread, where mounting the editor competes with it, so it waits for
the mounted surface to be painted (still looking like the card) and then advances by frames
rather than by the clock (`animateSteady`): a late frame delays it instead of skipping part of
it. Opening and closing a note are navigations that leave the page's scroll alone
(`lib/openNote.ts`); the router's default is to scroll to the top, away from the card.
A note whose card is off screen when it closes (editing re-sorted it, or the grid no
longer renders it) fades out in place, as after archiving, rather than jumping the page to
the card. A capped vertical drag dismisses the editor when the note is scrolled to the matching
edge, with a haptic tick at the release threshold. We chose this over the View
Transitions API, which cannot be interrupted or driven by a finger, and over Motion's
`layoutId`, whose scale-based projection distorts text between a card and a full screen.
The page header fades above the moving card over the card face's part of the morph, so a
returning card settles behind the title pill without changing their order in one frame.
It is hidden while the editor covers the page; beside a split pane it stays visible in its
usual layer. The container keeps opacity 1 throughout: `--header-opacity` fades the glass
layers and their foreground separately (`header-fade`). Fading a blur's ancestor makes a
backdrop root, cutting off the page until opacity reaches 1 and causing the blur to pop on.

The dock's Search tab opens into its field with the note transform's emphasized curve,
shortened to move alongside the keyboard. A rounded clip grows from the tab's bounds across the dock while one
search icon moves into the field's left edge; the tabs yield and the text and close button
fade in without scaling or blurring. Closing reverses the morph from its current progress.
The field stays mounted and the dock changes on the tap, before navigation mounts Search,
so focusing it raises the phone's keyboard alongside the morph. The side button keeps one
surface while its compose icon and gradient give way to filters. Reduced motion swaps the
controls immediately. The dock's glass stays in place.

**Haptics.** A small local Capacitor plugin (`HapticFeedbackPlugin.java`) calls
`View.performHapticFeedback`, which uses the device's tuned effects and respects the user's
touch-feedback setting. `@capacitor/haptics` plays raw vibration patterns instead (its
"selection" is a 100 ms buzz). Components call named events in `src/lib/haptics.ts`.

**Cold starts.** The document starts on the saved theme's canvas, without an additional
in-app splash or a wait for fonts or sync. On Android the system's launch screen, which is
on that canvas too, stays until the first page is drawn with the device's copy of its notes
(`lib/launchScreen.ts`, `MainActivity`). Android would otherwise
remove it at the window's first frame, an empty WebView, and the dock, the page and its
notes would arrive one after another. A route marked `holdsLaunchScreen` lets it go from its page
(`useFinishLaunch`) once the page stops waiting for its notes; any other page lets it go
once the router shows it. The app stops holding after three seconds
regardless. The launch screen stays as a view over the window, not through
`setKeepOnScreenCondition`: that stops the window drawing, and the WebView then ran the
page's startup at about half speed (2.3 s instead of 1 s to the first notes on a Galaxy Z
Fold7). Once Android hands the launch screen to the app, a soft glow in the icon's colour
breathes behind the icon while the page loads (`LaunchScreenAnimation`). When the page is
ready the icon swells slightly and collapses into itself while only the launch screen's
background fades, so the icon stays solid as it shrinks away over the page. With animations
off it simply fades. We tried growing the icon's colour to fill the screen first: a solid
screen of colour was jarring and glared in the dark, and a translucent one never filled the
screen. Opening the app while it is still in memory shows Android's snapshot of it and then
the page as it was left, with no launch screen. Android and installed PWAs remember the last
Deck or Gallery page in device-local storage and restore it before the router renders a
fresh launch at `/`. Other pages do not replace that preference, and URLs with a path
other than `/`, a query or a fragment keep their destination. Ordinary browser tabs keep opening
the requested URL. The brand, page title and header controls show immediately when the
page mounts, so a cold load does not leave the page's identity and navigation waiting for
an entry animation. Notes fade in with a 10 px
settle as they arrive; grid cards start after their existing measurement step. The dock
only translates, keeping opacity 1 so its glass continues to blur the page. These 420 ms
entries use a gentler ease than the page transitions, keeping more of the fade visible
instead of reaching near-full opacity early. They use `animateSteady`, so startup work
cannot skip ahead through the animation.
Content starts are staggered from top to bottom in 20 ms steps, capped at 120 ms, with
the dock last. Grid cards
use their existing layout positions, so the stagger adds no per-card DOM measurement.
The short delays advance in the same frame loop, preserving the stagger during busy frames.
Entries run once per element identity in a document, rather than replaying when virtualized
cards or routes remount. They never block input or wait for other content, and reduced motion
shows elements immediately. Fixed headers and the dock have no animated page ancestor.

**Page transitions.** Moving between pages slides them a short way in the direction of
travel (Deck, Gallery, Archive, Trash, Search, left to right) using the View Transitions API,
except between the three main pages, which the pager slides (see Navigation),
with transition types, set up once in the router (`pageTransition` in `lib/dockState.ts`).
It animates snapshots, so no transform lands on the page and fixed UI keeps working. The dock
gets a `view-transition-name` only while a transition runs and shows live, so its own
animations play on top. A named element is a backdrop root, so a permanent name would stop
the dock's glass from blurring the page behind it. Opening a
note changes only the search params and gets no page transition.
The outgoing dock snapshot stays visible while the router prepares the new page; it is
hidden only once the incoming live dock is available.
The dock's transition group is anchored to `--dock-bottom` instead of its captured position,
so it follows the keyboard while the page's snapshots slide into or out of Search.
An identity transform on that pseudo-element keeps a rendering reference frame for Firefox's
live capture; `transform: none` makes the dock disappear during the page animation there.

**Keyboard.** Resizing the page for the on-screen keyboard happens in one jump once the
keyboard has finished moving. Instead, `KeyboardInsetsPlugin.java` owns the window insets:
the WebView never sees the keyboard inset (so it keeps its size), each keyboard animation is
reported once with its duration and sampled easing curve, and `src/lib/keyboard.ts` replays
it on the `--keyboard` variable. Chromium browsers get the same with the VirtualKeyboard API.
Safari, including an iOS PWA, has no VirtualKeyboard API and can shrink only the visual
viewport, leaving fixed UI behind the keyboard. While a field is focused, the fallback
tracks the visual viewport's bottom edge (height plus top offset) against the layout
viewport and updates `--keyboard` directly on resize and scroll. It ignores pinch zoom
and adds no inset when the browser already resizes the layout viewport. Viewport changes
do not release focus, since panning or rotation can also remove the inset.
A dismissed keyboard also releases focus: Chrome raises the keyboard again after any tap
while a field is focused, so a dock button would bring it back.
The plugin also injects the `--safe-area-inset-*` variables, so Capacitor's SystemBars inset
handling is disabled.

**Attachments.** The paperclip grows a 2×2 picker upward from the dock, including from the
formatting row while the keyboard is up (ADR 0010).

**Formatting on touch.** BlockNote's selection toolbar is turned off on coarse pointers (on
Android it slides in from the top of the screen). `FormattingBar` takes its place: in the
quick note's footer, and in the dock (in place of the note's actions) while the keyboard is
up in the editor. It formats through
a small `EditorControls` handle, so it does not import BlockNote, and its buttons never take
focus, so the keyboard stays up. The row scrolls when it does not fit. Each end fades only
while it has more tools, by no more than the distance left, so the last tool is reached fully
visible. A mouse wheel scrolls it sideways with no Shift key, and where there is a fine
pointer, arrows appear at the ends with more tools. A finger drags the row and Tab scrolls to
the tool it lands on, so the arrows stay out of the tab order and the accessibility tree.

**Quick-note gestures.** A vertical touch swipe can start anywhere on the quick-note window:
down saves, up expands. Its editor scrolls first when there is content left in that direction;
reaching an edge during that scroll does not turn the same gesture into a swipe. Horizontal
gestures, native form fields, selected text and long presses stay with editing and tools.
Short pulls retain focus, and a recognized swipe suppresses the tool click beneath it.
Mouse dragging remains on the top handle.
Eligible touch pulls are claimed on the first small vertical movement, before Android takes
over native scrolling and makes later moves non-cancelable. The longer release distance still
decides whether a pull saves or expands.
Touch listeners follow the original touched element for the whole gesture: Android caret
changes can replace an editor node, and subsequent events no longer bubble through the window.

**Quick-note color.** The palette grows the same color and tag chooser as every other note
inside the window, as the paperclip grows the attachment picker, so a new note can take a
child tag and the formatting row stays in place. Focus stays in the editor; Escape or back
closes the panel before the window. The chosen tag shows as a badge above the toolbar while
the panel is closed, since a child tag's color does not tell it from its parent. A panel takes
space from the window: the editor starts from the height it had, so the window grows from where
it is, and gives that height up first when the window runs out of room, with the keyboard up.
A panel scrolls only when even the whole window is shorter than it.

The quick-note toolbar puts an icon-only link action immediately after attachments. Choosing
it replaces the popup's content with the capture form: the same width and bottom edge stay
above the dock while its height follows the surface-sizing spring. The form starts with
only the URL and fetch control, then grows upward to reveal the other fields when fetching
finishes. Any note draft is saved during this handoff without the usual flight into its card.
Once the handoff finishes, the form returns to responsive CSS sizing so keyboard and viewport
changes keep working, with custom scrollbars on overflowing fields. The quick-note editor
stays mounted, hidden and inert while capturing; the close icon, back or Escape shrinks the
retained popup from the form's rectangle and restores focus, content, tools and history.
The editor is re-enabled and focused before the focused link field is removed, so the keyboard
does not hide and reopen during the return. Its content and toolbar fade in during the morph
and are visible before the surface settles; closing keeps the dock icon without a loader. Saving the
link or opening an existing note closes both surfaces. Reduced-motion users switch directly.

The dock's compose control stays accessible above the scrim in both modes. Empty quick notes
show X; content or attachments morph it into a square-pen with the compose button's brand
gradient, indicating that dismissal saves the note. Link capture uses the same control: X
returns to the quick note when the URL is empty or invalid, and a gradient square-pen saves
when it is valid. Link capture never saves on outside dismissal or back. Bookmarklet and
standalone share windows have the same icon-only close/save control in their form footer.

**Code blocks.** A code block's surface is a tint of the note's text color rather than a
fill, so it sits on every note color in both themes. Each block has a glass pill in its top right corner. At rest it shows only the
language's icon; hover or keyboard focus expands it leftward to reveal the language name,
Copy and Download, keeping the icon under the pointer. On touch the first tap expands it
and a second tap on the language opens the searchable picker; tapping outside or Escape
collapses it. The pill is compact: 28 px buttons inset in a thin glass rim, a rounded
rectangle like the dock with its radius scaled to the smaller height and the buttons concentric. It moves like that toolbar too, the glass springing
to its new width while the controls arrive from a slight blur and scale, and it changes at once
with reduced motion.
The source starts at the top of the block with space on the right for the resting pill,
rather than reserving a header row. Icons are bundled Devicon SVGs in their brand colors;
logos with no color of their own (black or white ones such as Rust or Markdown) and the generic
code/text fallbacks are monochrome masks in the text color so they show in both themes. A fence with a language or alias
(` ```py `) sets it. Shiki highlights the code with a theme
of CSS variables (`--code-token-*` in `styles.css`) instead of a fixed palette: like the
note colors, the syntax colors share one lightness and chroma per theme and differ in hue.
The highlighter and each grammar load on first use, and the languages offered are the short
list in `lib/codeLanguages.ts`, because the service worker precaches every grammar so code
is highlighted offline. A language outside the list (pasted or imported) keeps its name and
shows as plain text. Cards and the opening preview show code in one color. Long lines wrap.

Pasting into a code block removes the common indentation margin (tabs are measured at
two-column stops and remaining tabs are retained), aligning continuation lines with the
cursor’s indentation and preserving relative nesting, blank lines and trailing newlines;
CRLF becomes LF. New code blocks pasted from external sources
get the same normalization. Pasting ordinary note text keeps BlockNote's normal behavior.
When an empty unlabelled code block receives a paste, or an unlabelled fenced block is
pasted, a lazy Highlight.js detector guesses its language on the device. An empty language
is unlabelled; `text` is an explicit Plain text choice, including after a reload. Existing
plain-text blocks, explicit fence languages and picker choices are kept, weak guesses stay
plain, and Detect language in the picker retries a guess. Async guesses are discarded if the block, its source or its
language has changed, or the editor has closed. Detection grammars and icons are precached
with the app; no note content leaves the device. Copy uses the current source without
markup; Download saves it as a UTF-8 file with the selected language's filename/extension
(`snippet.py`, `snippet.ts`, `Dockerfile`, `Makefile`), or `snippet.txt` for unknown languages.
Android uses the existing native Save dialog. These are existing language/source values and
need no protocol or collection schema change: older clients show an unlabelled block as
plain text, and newer clients keep the languages on existing blocks.

**Choosing from a list.** The app draws its own lists instead of native `<select>` menus
and time inputs, which look different on every platform and, on Android, open a system
dialog over the page. A list long enough to need searching (a code block's language, a
tag's parent) opens in `SearchSelect`: a dialog with a search field over the options,
centered with a mouse and floating above the keyboard on touch, where the field waits for
a tap so the keyboard does not cover half the list. The search matches names and aliases,
the closest first, and Enter takes the first. A handful of options (a user's role) is a
dropdown menu, and a time of day is the reminder panel's clock face in a popover.

**Undo and redo.** The note editor uses BlockNote's history through `EditorControls`.
Its toolbar appears once an edit can be undone, and stays available while there is undo or
redo history. From 640 px it sits beside the back button, including in narrow split panes.
It is positioned outside the header's flow so it never moves the centered sync pill.
Split panes narrower than 480 px (520 px with the Gallery's expand control) show the sync pill's icon with an accessible status label
and a tooltip, leaving room for every header control. On phones the history toolbar floats
at the dock's left edge above either the note actions or formatting bar, and the jump to
the note's end at its right. Both slide out to their sides while the list of the note's
links is open over them, and back in when it closes.
Keyboard scrolling keeps the caret's line above this toolbar too,
with enough bottom padding to reach the note's last line.
The toolbar slides in from the top in the header or the left above the dock with `springs.smooth`,
matching the sync pill, and skips animation when reduced motion is requested. Its final
footprint is reserved for caret scrolling during the slide.

**Lists on touch.** Editor checkboxes have a 24 px box inside a 44 px touch target. Cards use
the same checkbox styling at 16 px; the opening preview matches the editor's row sizes,
text spacing and indentation so mounting the editor does not move the content. Native
inputs retain checkbox semantics and keyboard support, with their appearance styled locally.
Holding a checklist, bullet or numbered item for 350 ms picks it up for reordering, with its nested children. Dragging right by 32 px nests it
under the preceding list item at the drop position; dragging left brings it out of its parent.
The mouse drag handle uses the same drop projection. Checkbox items have a trailing X in a
44 px target that removes the item and its children, with undo available. Moving before the hold expires scrolls as
usual; checkbox taps keep toggling, and links keep opening. A drop marker and edge scrolling
guide the move, which is committed as one undo step on release. The mouse drag handle
remains available.

The checklist block menu offers Delete all checked items in note when any are checked.
It removes checked items across every list, including nested lists, in one undo
step. As with the per-item delete control, deleting a checked parent also removes its children.

Block menu handles sit in a compact 40 px gutter on touch screens, with a 32 px button and
a 4 px gap before the block. Their
vertical position follows the rendered first line, including larger headings and touch-sized
lists. The editor's opening preview and link insets share that gutter so mounting it does not
shift the content.

## Consequences

- Pages must not put a transform or filter on an ancestor of their fixed header or the dock.
- The editor shows a static preview while it animates and mounts BlockNote once it settles,
  so e2e tests wait for `[contenteditable]` before typing.
- Safe-area insets come from `--safe-*` tokens, which read the variables injected by
  `KeyboardInsetsPlugin` and fall back to `env()`.
- The page is not resized for the keyboard. UI pinned to the bottom, including sheets,
  clears it with `var(--keyboard)` (`--dock-bottom` and `--dock-space` already do). Sheets
  also limit their height to the space above the keyboard and scroll focused fields into view.
  The browser no longer
  scrolls focused fields above it on its own.

**Android widgets.** The launcher has Quick capture, One note and Note list widgets
(ADR 0022). They use Catch amber for capture, solid cream/warm graphite surfaces,
and native system text. A selected note keeps its effective card color. Native
palette resources mirror the note surface tokens above; change them together.
Launcher-owned resizing reveals more content rather than scaling text. Widget taps
open Catch; checklist marks are previews. Each widget has its own account and
appearance, and its configuration explains when cached content refreshes.
