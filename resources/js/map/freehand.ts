// Terra Draw owns the transient ink only. Never copy an imported track into its feature store.
import { TerraDraw, TerraDrawFreehandLineStringMode } from 'terra-draw';
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter';
import type { Editing, StrokeEnd } from '../gpx/editing';
import type { EditMap } from './edit-layer';

const SAMPLE_PX = 10;

/** One stroke becomes one queued change. Let the map resume normal input as soon as the tool closes. */
export function startInk(
    map: EditMap,
    editing: Editing,
    nextStroke: () => void,
    endpointAt: (event: PointerEvent, joining?: boolean) => StrokeEnd | undefined,
) {
    // A single overlay avoids sending the handles of a long route back through MapLibre on hover.
    const hint = document.createElement('span');
    hint.className = 'stroke-end comes from-button';
    hint.setAttribute('aria-hidden', 'true');
    hint.inert = true;
    const container = map.getCanvasContainer();
    container.append(hint);
    let shown: number | undefined;
    let anchor: StrokeEnd | undefined;
    let destination: StrokeEnd | undefined;
    let pointer: number;
    function hide() {
        if (shown === undefined) return;
        shown = undefined;
        hint.inert = true;
    }
    function show(end?: StrokeEnd) {
        if (!end || end.index === editing.joinFrom.value) hide();
        else if (shown !== end.index) {
            shown = end.index;
            const { x, y } = map.project([end.lon, end.lat]);
            hint.style.left = x + 'px';
            hint.style.top = y + 'px';
            hint.inert = false;
        }
    }

    function hover(event: PointerEvent, alt: boolean) {
        const end = alt ? undefined : endpointAt(event);
        show(end);
        return end;
    }

    function snap(event: PointerEvent, alt = event.altKey) {
        if (!anchor || alt || pointer !== event.pointerId) return;
        const end = endpointAt(event, true);
        if (end && editing.canJoin(end.index, anchor.index)) return end;
    }

    // Terra finishes on the canvas's pointerup. Read the actual release before its last sampled move is committed.
    function release(event: PointerEvent) {
        if (pointer === event.pointerId) destination = snap(event);
    }

    const mode = new TerraDrawFreehandLineStringMode({
        drawInteraction: 'click-drag',
        minDistance: SAMPLE_PX,
        showCoordinatePoints: false,
        styles: { lineStringColor: '#0f766e', lineStringWidth: 4 },
    });
    const ink = new TerraDraw({ adapter: new TerraDrawMapLibreGLAdapter({ map }), modes: [mode] });
    ink.on('finish', (id, context) => {
        if (context.action !== 'draw') return;
        const geometry = ink.getSnapshotFeature(id)?.geometry;
        if (geometry?.type === 'LineString' && geometry.coordinates.length > 1) {
            const coords = geometry.coordinates;
            // Each endpoint already exists. Trim only the adjacent samples inside one sampling interval.
            function pastEnd(end: StrokeEnd, i: number, step: 1 | -1) {
                const tip = map.project([end.lon, end.lat]);
                while (coords[i]) {
                    const c = coords[i]!;
                    const p = map.project([c[0]!, c[1]!]);
                    if (Math.hypot(p.x - tip.x, p.y - tip.y) >= SAMPLE_PX) break;
                    i += step;
                }
                return i;
            }
            // Terra starts at the first drag event, with two identical samples.
            const start = coords[0]![0] === coords[1]![0] && coords[0]![1] === coords[1]![1] ? 1 : 0;
            const first = anchor ? pastEnd(anchor, start, 1) : start;
            const last = destination ? pastEnd(destination, coords.length - 1, -1) + 1 : coords.length;
            const points = coords.slice(first, last).map((c) => ({ lon: c[0]!, lat: c[1]! }));
            if (anchor && destination) void editing.reshape(points, { ...anchor, to: destination });
            else if (points.length >= (anchor ? 1 : 2)) void editing.reshape(points, anchor);
        }
        // The freehand mode ignores input for 500 ms after a drag. Give the next stroke a fresh mode
        // once the previous pointer-up has finished, without leaving the old adapter attached.
        queueMicrotask(() => {
            if (active) nextStroke();
        });
    });
    let active = true;
    ink.start();
    ink.setMode(mode.mode);
    container.addEventListener('pointerup', release, true);
    return {
        hover,
        hide,
        drag(event: PointerEvent, alt: boolean) {
            show(snap(event, alt));
        },
        press(event: PointerEvent) {
            // Touch has no hover. Resolve the actual press and keep that end for the entire stroke.
            pointer = event.pointerId;
            destination = undefined;
            anchor = hover(event, event.altKey);
            return anchor?.index ?? null;
        },
        stop() {
            active = false;
            container.removeEventListener('pointerup', release, true);
            hint.remove();
            ink.stop();
        },
    };
}
