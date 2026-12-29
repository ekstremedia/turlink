// Fullscreen makes controls outside the map inert, even if the top layer paints them over it.
import { watch } from 'vue';

/** Return the popover to Vue's original slot before it removes the control or its parent. */
export function useMapPopover(visible: () => boolean) {
    let restore: (() => void) | undefined;
    watch(visible, (show, _, cleanup) => {
        if (show)
            cleanup(() => {
                restore?.();
                restore = undefined;
            });
    });
    return (panel: HTMLElement) => {
        if (panel.matches(':popover-open')) return;
        const map = document.fullscreenElement;
        if (map && !map.contains(panel)) {
            const home = document.createComment('map tools');
            panel.before(home);
            map.append(panel);
            restore = () => home.replaceWith(panel);
        }
        panel.popover = 'manual';
        panel.showPopover();
    };
}
