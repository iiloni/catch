---
paths:
  - "apps/web/src/**"
---

# The web app's interface

## Components and style

- Style with Tailwind utilities and the tokens in `apps/web/src/styles.css`. Tokens already
  handle dark mode via `light-dark()`, so avoid `dark:` variants. The look and motion rules are
  in `docs/decisions/0003-design-system-and-motion.md`. `apps/site/src/app/global.css` copies
  these tokens, so change both.
- Design for touch first: no hover-only controls on mobile widths.
- Add UI primitives with `pnpm dlx shadcn@latest add <component>` from `apps/web`; they land
  in `src/components/ui` and are ours to edit.
- Feature components go in `apps/web/src/components/<Name>/<Name>.tsx` with a
  `<Name>.test.tsx` next to them.
- Components call the note actions in `lib/notes.ts` rather than mutating a collection (`sync.md`
  here).
- Trigger haptics through the named events in `apps/web/src/lib/haptics.ts`.
- A new Settings page is an entry in `SETTINGS_TABS` (`apps/web/src/lib/settings.ts`) plus a
  route file in `apps/web/src/routes/_app/settings/`, built from `SettingsSection` and
  `SettingsRow`. The desktop list and the dock's picker both read `SETTINGS_TABS`.
- The production server's content security policy (`apps/server/src/lib/securityHeaders.ts`)
  blocks scripts, frames and requests to other origins that work on the dev server.

## Addresses

With several accounts signed in, addresses carry the account's number (`/u/2/archive`) and the
router's `basepath` hides it: read the path with `currentPath()`, not
`window.location.pathname`, and build a full-load address with `accountPath` or `pagePath`.

## Phones

- The on-screen keyboard overlays the page instead of resizing it (see ADR 0003). Keep fixed
  bottom UI above it with `var(--keyboard)`, and keep focus in editors by calling
  `preventDefault()` on `pointerdown` in buttons that act on them.
- The app draws edge to edge. Pad fixed UI with the `--safe-top` / `--safe-bottom` tokens and
  leave `--dock-space` at the bottom of pages. A transform or filter on an ancestor breaks the
  fixed page headers and dock.

## Wide screens

On wide screens an open note sits in a pane beside the page (`lib/splitView.ts`, ADR 0003).
Fixed UI over the page spans `left-0 right-[var(--note-pane)]`, not `inset-x-0` (except the
dock, which pads the pane away so its view-transition box keeps one size), and layout
inside a page should follow its own width (container queries, `ResizeObserver`), not the
viewport's breakpoints.

## Before handing over

- Also run the affected E2E cases in Firefox when changing navigation/transitions, scrolling or
  fixed/sticky layers, focus/keyboard handling, or browser APIs with different engine support,
  and whenever a bug is reported in Firefox or a Firefox-based browser such as Zen
  (`docs/ci.md`, "Targeted Firefox testing").
- For visual rendering bugs, verify painted frames rather than computed CSS alone.

Maps of the code: `docs/code/shell.md` and `notes.md`.
