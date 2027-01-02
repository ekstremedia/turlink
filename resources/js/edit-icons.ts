// The icons only the editing tools draw (Lucide, ISC; resources/icons.LICENSE.txt): the tools of the map, undo and redo,
// the cut, the previous and next point. They are registered when this module is imported, which the editing tools
// (`EditToolbar.vue`) do, and so they travel with the trip view's code and not with the page a visitor opens first.
import { registerIcons } from './icons';

const editIcons = {
    eraser: '<path d="m3 13 10-10a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3L11 21H8l-5-5a2 2 0 0 1 0-3ZM7 9l8 8M11 21h10"/>',
    hand: '<path d="M7 12V5a1.6 1.6 0 0 1 3.2 0v5M10.2 5V3.6a1.6 1.6 0 1 1 3.2 0V10M13.4 5a1.6 1.6 0 0 1 3.2 0v6M16.6 7a1.6 1.6 0 0 1 3.2 0v8a7 7 0 0 1-7 7h-1.3a7 7 0 0 1-5.6-2.8L2.5 14a1.7 1.7 0 0 1 2.6-2.1L7 14v-2"/>',
    'panel-left': '<rect width="18" height="18" x="3" y="3" rx="3"/><path d="M9 3v18"/>',
    'tool-search': '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
    'trim-start': '<path d="M4 4v16M9 7v10M10 12h8"/><circle cx="20" cy="12" r="2"/>',
    'trim-end': '<path d="M20 4v16M15 7v10M14 12H6"/><circle cx="4" cy="12" r="2"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    'route-cog':
        '<circle cx="12" cy="12" r="3.2"/><path d="m10 2-.6 2.5-2 .95-2.4-1-2 3.4 2 1.75v4.8l-2 1.75 2 3.4 2.4-1 2 .95L10 22h4l.6-2.5 2-.95 2.4 1 2-3.4-2-1.75V9.6l2-1.75-2-3.4-2.4 1-2-.95L14 2Z"/>',
    copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1"/>',
    paste: '<rect x="8" y="2" width="8" height="4" rx="1.5"/><path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2M9 13h6m-3-3v6"/>',
    move: '<path d="M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4"/>',
    stroke: '<path d="M3 16c3-8 6-13 9-12 4 1-8 17-4 17 3 0 7-11 10-11 2 0-1 9 3 7"/>',
    magnet: '<path d="m5 4 4 4-4 4a5 5 0 0 0 7 7l4-4 4 4m-2-2 3-3-4-4-6 6a2 2 0 0 1-3-3l6-6-4-4-3 3"/>',
    curve: '<path d="M4 18Q4 5 20 5M4 18V5h16"/><circle cx="4" cy="18" r="2"/><circle cx="20" cy="5" r="2"/>',
    group: '<rect x="3" y="3" width="13" height="13" rx="2" stroke-dasharray="3 3"/><rect x="9" y="9" width="12" height="12" rx="2"/>',
    // The drawing of kart3d's own button for the same, which the editor hides.
    'whole-route':
        '<path d="M7 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"/><path d="M17 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"/><path d="M9.5 18H16a3 3 0 0 0 0-6H8a3 3 0 0 1 0-6h6.5"/>',
    'expand-map': '<path d="M3 9V4h5M16 4h5v5M3 15v5h5m8 0h5v-5"/>',
    'chevron-left': '<path d="m15 18-6-6 6-6"/>',
    'circle-plus': '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>',
    merge: '<path d="m8 6 4-4 4 4"/><path d="M12 2v10.3a4 4 0 0 1-1.172 2.872L4 22"/><path d="m20 22-5-5"/>',
    'mouse-pointer-2':
        '<path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/>',
    'redo-2': '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13"/>',
    'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    scissors:
        '<circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/>',
    split: '<path d="M16 3h5v5"/><path d="M8 3H3v5"/><path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"/><path d="m15 9 6-6"/>',
    'undo-2': '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/>',
} as const;

/** The name of an icon of the editing tools. */
export type EditIconName = keyof typeof editIcons;

registerIcons(editIcons);
