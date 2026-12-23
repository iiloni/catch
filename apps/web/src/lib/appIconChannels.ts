/**
 * The app icons and which build may wear which. Shared with `sw.ts`, so it imports nothing
 * the worker cannot load; `appIcon.ts` builds the page's preference on it.
 */

export const APP_ICONS = ['stable', 'preview', 'dev'] as const;
export type AppIcon = (typeof APP_ICONS)[number];

/** Where an icon's artwork lives: stable's at the root, the others in their folder. */
export function appIconBase(icon: AppIcon) {
  return icon === 'stable' ? '' : `/${icon}`;
}

/** The icon a build wears until its user picks another: only dev builds have their own. */
export function defaultAppIcon(devBuild: boolean): AppIcon {
  return devBuild ? 'dev' : 'stable';
}
