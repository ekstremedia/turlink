// The map and the publishing preview share these three controls (Lucide, ISC, resources/icons.LICENSE.txt).
import { registerIcons } from './icons';

const controls = {
    minus: '<path d="M5 12h14"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/>',
} as const;

/** The camera controls available without loading the full map screen. */
export type CameraIconName = keyof typeof controls;

registerIcons(controls);
