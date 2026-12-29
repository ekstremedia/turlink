// A manual 3D press swaps MapLibre's renderer in one frame. Keep the last picture over that swap,
// then let kart3d's own camera move show through. No other map, tile requests or retained WebGL buffer.
import type { ViewerState } from 'kart3d';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { canMove, EASE, PANE_MS, SCREEN_MS, SMALL_MS } from '../motion';

/** The old picture lives only until the new one has drawn and faded in, or the view is interrupted. */
export function terrainFade(map: MapLibreMap, host: HTMLElement) {
    let frame: HTMLCanvasElement | undefined;
    let fade: Animation | undefined;
    let loading: Animation | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function cut() {
        if (!frame) return;
        clearTimeout(timer);
        map.off('render', reveal);
        if (fade) {
            fade.onfinish = null;
            fade.cancel();
        }
        fade = undefined;
        frame.remove();
        frame.width = 0;
        frame = undefined;
    }

    function reveal() {
        map.off('render', reveal);
        if (!frame || !canMove(frame)) return cut();
        fade = frame.animate({ opacity: [1, 0] }, { duration: SMALL_MS, easing: EASE });
        fade.onfinish = cut;
    }

    function capture() {
        cut();
        const source = map.getCanvas();
        // The live trail can be withdrawn independently of the map's own cutFades. Never copy it.
        if (!canMove(source) || !source.width || !source.height || map.getSource('live-friend')) return;
        const picture = document.createElement('canvas');
        // A short dissolve needs no more than one desktop frame, even on a high-DPI screen.
        const scale = Math.min(1, 1920 / Math.max(source.width, source.height));
        picture.width = Math.round(source.width * scale);
        picture.height = Math.round(source.height * scale);
        try {
            const context = picture.getContext('2d');
            if (!context) return;
            // WebGL discards its buffer after compositing. Copy a fresh frame in the same task.
            map.redraw();
            context.drawImage(source, 0, 0, picture.width, picture.height);
        } catch {
            // A lost context or a refused copy must never block the mode switch.
            return;
        }
        picture.setAttribute('aria-hidden', 'true');
        picture.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
        source.after(picture);
        frame = picture;
        map.on('render', reveal);
        // Neither a stalled renderer nor a background tab should keep a frozen map.
        timer = setTimeout(cut, SCREEN_MS + SMALL_MS);
    }

    function status(state: ViewerState) {
        if (state.error || state.terrain === 'unavailable') cut();
        // The same pill reports loading and failure. Only a slow load needs a hint, errors are immediate.
        if (state.error || state.terrain !== 'loading') {
            loading?.cancel();
            loading = undefined;
        } else if (!loading) {
            const pill = host.querySelector<HTMLElement>('.kart3d-status');
            if (pill && canMove(pill))
                loading = pill.animate(
                    { opacity: [0, 1] },
                    { delay: PANE_MS, duration: SMALL_MS, easing: EASE, fill: 'backwards' },
                );
        }
    }

    return {
        capture,
        cut,
        status,
        dispose() {
            cut();
            loading?.cancel();
        },
    };
}
