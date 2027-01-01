// The icons of the map's buttons for moving and turning it (`components/map/MapPad.vue`), from Lucide (ISC;
// resources/icons.LICENSE.txt). A module of their own, because the map screen and the GPX tool each load the pad with their map.
import { registerIcons } from '../icons';

const padIcons = {
    'tilt-down': '<path d="m6 6 6 6 6-6M6 12l6 6 6-6"/>',
    'tilt-up': '<path d="m6 18 6-6 6 6M6 12l6-6 6 6"/>',
    move: '<path d="M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4"/>',
    'chevron-left': '<path d="m15 18-6-6 6-6"/>',
    'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    'rotate-cw': '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    'navigation-2': '<polygon points="12 2 19 21 12 17 5 21 12 2"/>',
};

/** An icon only the map's pad and compass draw. */
export type PadIconName = keyof typeof padIcons;

registerIcons(padIcons);
