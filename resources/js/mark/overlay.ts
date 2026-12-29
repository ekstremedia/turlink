// The simulated friend has his own pick and strokes. Nothing goes through the viewer's recorder or position dot.
import { Marker, type GeoJSONSource, type Map } from 'maplibre-gl';
import type { Lines } from '../trips/api';
import type { Frame } from './replay';

const frozen = 'mark-replay';
const motion = 'mark-motion';
const layers = ['mark-outline', 'mark-path', 'mark-head-outline', 'mark-head', 'mark-recent'];

// Only Find moves the camera. Choose the nearest free point to the centre, accounting for the
// bottom anchor of the pick and the actual translated controls on a short or narrow screen.
function offset(host: HTMLElement): [number, number] {
    const canvas = host.getBoundingClientRect();
    const middle = { x: canvas.left + canvas.width / 2, y: canvas.top + canvas.height / 2 };
    const panes = Array.from(host.parentElement!.querySelectorAll('.map-review, .map-tools-wrap > *, .map-foot > *'))
        // The tools keep their place while they step aside for a sheet on a low screen.
        .filter((pane) => getComputedStyle(pane).visibility !== 'hidden')
        .map((pane) => pane.getBoundingClientRect())
        .filter((box) => box.height && box.width);
    const xs = [middle.x, ...panes.flatMap((p) => [p.left - 30, p.right + 30])];
    const ys = [middle.y, ...panes.flatMap((p) => [p.top - 10, p.bottom + 52])];
    let distance = Infinity;
    let result: [number, number] = [0, 0];
    for (const x of xs)
        for (const y of ys) {
            if (x < canvas.left + 24 || x > canvas.right - 24 || y < canvas.top + 45 || y > canvas.bottom - 34)
                continue;
            if (panes.some((p) => x > p.left - 26 && x < p.right + 26 && y > p.top - 6 && y < p.bottom + 48)) continue;
            const dx = x - middle.x,
                dy = y - middle.y;
            if (dx * dx + dy * dy < distance) {
                distance = dx * dx + dy * dy;
                result = [dx, dy];
            }
        }
    return result;
}

const data = (...lines: Lines[]) => ({
    type: 'FeatureCollection' as const,
    features: lines.map((coordinates, index) => ({
        type: 'Feature' as const,
        properties: { recent: index === 1 },
        geometry: { type: 'MultiLineString' as const, coordinates },
    })),
});

/** Own a removable overlay across base-style replacements. Only Find changes the camera. */
export function overlay(
    map: Map,
    label: string,
    initials: string,
    fail: () => void,
    authorized: () => boolean = () => true,
) {
    let deadline: number | undefined;
    let framingUntil = 0;
    let frame: Frame | undefined;
    let firstPaint: (() => void) | undefined;
    const element = document.createElement('div');
    element.className = 'mark-pick';
    element.dataset.testid = 'mark-pick';
    element.textContent = initials;
    element.setAttribute('role', 'img');
    element.setAttribute('aria-label', label);
    const marker = new Marker({ element, anchor: 'bottom' });
    const style = getComputedStyle(map.getContainer());
    const colour = (name: string) => style.getPropertyValue('--mark-' + name).trim();

    // addSource queues worker jobs. Wait for a render with both results, including on a new style,
    // before attaching the pick and starting the clock. Continuous GPS updates can keep
    // the camera moving indefinitely, even when both strokes have rendered.
    function painted() {
        if (frame && !authorized()) return fail();
        if (!frame || !map.getLayer('mark-recent') || !map.isSourceLoaded(frozen) || !map.isSourceLoaded(motion))
            return;
        clearTimeout(deadline);
        // During the review's initial 600 ms fit the loaded sources may still be off screen.
        // Once both strokes are on screen the pick can start, even in mid-animation.
        if (map.isMoving() && performance.now() < framingUntil) {
            const seen = map.queryRenderedFeatures({ layers: ['mark-path', 'mark-recent'] });
            if (
                !seen.some((feature) => feature.layer.id === 'mark-path') ||
                !seen.some((feature) => feature.layer.id === 'mark-recent')
            )
                return;
        }
        map.off('render', painted);
        marker.setLngLat(frame.pick).addTo(map);
        firstPaint?.();
        firstPaint = undefined;
    }
    function hide() {
        map.off('render', painted);
        marker.remove();
    }
    function loading() {
        hide();
        if (frame) {
            clearTimeout(deadline);
            framingUntil = performance.now() + 600;
            deadline = window.setTimeout(fail, 5000);
        }
    }
    function error(event: unknown) {
        const { sourceId } = event as { sourceId?: string };
        if (frame && (sourceId === motion || sourceId === frozen)) fail();
    }
    function install() {
        try {
            installLayers();
        } catch {
            fail();
        }
    }
    function installLayers() {
        if (frame && !authorized()) return fail();
        if (!frame || map.getSource(frozen) || !map.getLayer('record-line-casing')) return;
        map.addSource(frozen, { type: 'geojson', data: data(frame.trail) });
        map.addSource(motion, { type: 'geojson', data: data(frame.head, frame.tail) });
        for (const [index, id] of layers.entries()) {
            const stroke = index === 4 ? 'tail' : index % 2 === 0 ? 'paper' : 'path';
            map.addLayer(
                {
                    id,
                    source: index < 2 ? frozen : motion,
                    type: 'line',
                    layout: { 'line-join': 'round', 'line-cap': 'round' },
                    filter: ['==', ['get', 'recent'], index === 4],
                    paint: { 'line-color': colour(stroke), 'line-width': [9, 6, 9, 6, 4][index] },
                },
                'record-line-casing',
            );
        }
        map.on('render', painted);
    }
    // Worker errors can arrive as map events even when setData resolves.
    map.on('error', error);
    map.on('styledataloading', loading);
    map.on('style.load', install);
    function clear() {
        if (!frame) return;
        frame = undefined;
        firstPaint = undefined;
        clearTimeout(deadline);
        hide();
        for (const id of layers.toReversed()) if (map.getLayer(id)) map.removeLayer(id);
        for (const source of [motion, frozen]) if (map.getSource(source)) map.removeSource(source);
    }
    function update(id: string, ...lines: Lines[]) {
        const source = map.getSource(id) as GeoJSONSource;
        void source.setData(data(...lines)).catch(() => {
            // A rejected update from a discarded style cannot invalidate its successor.
            if (frame && map.getSource(id) === source) fail();
        });
    }
    return {
        draw(next: Frame, ready?: () => void) {
            const previous = frame;
            frame = next;
            if (ready) firstPaint = ready;
            if (!previous) loading();
            if (!map.getSource(frozen)) return install();
            try {
                if (previous?.trail !== next.trail) update(frozen, next.trail);
                update(motion, next.head, next.tail);
                if (element.isConnected) marker.setLngLat(next.pick);
            } catch {
                fail();
            }
        },
        find() {
            if (frame && !authorized()) return fail();
            // A press that looks somewhere new (`looks`, `live-map.ts`).
            if (frame)
                map.easeTo(
                    {
                        center: frame.pick,
                        zoom: Math.max(15, map.getZoom()),
                        duration: 0,
                        offset: offset(map.getContainer()),
                    },
                    { looks: true },
                );
        },
        clear,
        dispose() {
            map.off('error', error);
            map.off('styledataloading', loading);
            map.off('style.load', install);
            clear();
        },
    };
}
