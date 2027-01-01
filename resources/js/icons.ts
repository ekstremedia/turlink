// The icons TurLink draws, by name: the inner SVG of each (Lucide, ISC; resources/icons.LICENSE.txt).
// One file for both kinds of page: the plain views read it through `src/support/design.rs`, the Vue
// pages through `AppIcon`. It holds only the icons in use, because all of it ships to the browser;
// add one by copying its paths from lucide.dev under its kebab-case name.
//
// The icons that only the editing tools draw are not in that file: they are a module of their own
// (`edit-icons.ts`) that registers them when the trip view's code is loaded, so a visitor who has not
// opened a trip does not download them.
import paths from '../icons.json';
import type { AdminIconName } from './admin-icons';
import type { EditIconName } from './edit-icons';
import type { MapIconName } from './map-icons';
import type { PadIconName } from './map/pad-icons';
import type { FavouriteIconName } from './routes/favourites';
import type { PanelIconName } from './routes/panel-icons';

/**
 * The name of an icon in `resources/icons.json`, or in the editing tools', the map screen's, the panel's, the favourites' or the
 * trip panel's set. A misspelt name fails the type check.
 */
export type IconName =
    | keyof typeof paths
    | EditIconName
    | MapIconName
    | PadIconName
    | AdminIconName
    | FavouriteIconName
    | PanelIconName;

const registry: Record<string, string> = { ...paths };

/** What `AppIcon` draws from. The editing tools' icons are in it once `edit-icons.ts` has been imported. */
export const icons = registry as Readonly<Record<IconName, string>>;

/** Adds icons of a part of the page that is loaded on demand: it calls this when it is loaded, before anything draws them. */
export function registerIcons(more: Readonly<Record<string, string>>): void {
    Object.assign(registry, more);
}
