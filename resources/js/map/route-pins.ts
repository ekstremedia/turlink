// The current public route's markers. Only a published place opens details, never a report or an unsent pin.
import { watch } from 'vue';
import { placeBadge, placeKind, type PlaceKind } from '../place-icons';
import type { PreviewAnswer, RouteReport } from '../routes/contract';
import { placeTooltip } from './place-tooltip';

type Place = NonNullable<PreviewAnswer['community']>['places'][number];
type Position = Pick<Place, 'lat' | 'lon'>;

interface PinMap {
    getContainer(): HTMLElement;
    getCanvasContainer(): HTMLElement;
    project(at: [number, number]): { x: number; y: number };
    on(event: 'move', draw: () => void): unknown;
    off(event: 'move', draw: () => void): unknown;
}

/** The preview owns the pins for exactly one version. Omit open while choosing a report's location. */
export function drawRoutePins(
    map: PinMap,
    places: readonly Place[],
    reports: readonly RouteReport[],
    draft: Position | null,
    open: ((index: number) => void) | undefined,
    fallback: (kind: PlaceKind) => string,
    highlight?: () => number | undefined,
) {
    const buttons: HTMLButtonElement[] = [];
    const pins: { at: Position; node: HTMLElement; radius: number }[] = [];
    const life = new AbortController();
    const { signal } = life;
    const host = map.getContainer();
    const tooltip = open && places.length ? placeTooltip(host, signal) : undefined;

    function add(at: Position, kind: PlaceKind, index?: number) {
        const badge = placeBadge(kind)?.canvas;
        if (!badge) return;
        badge.className = 'walker-pin';
        badge.setAttribute('aria-hidden', 'true');
        if (!open || index === undefined) {
            pins.push({ at, node: badge, radius: 15 });
            return;
        }
        // As with the footprints, leaving the press and drag to MapLibre lets a pan start on the badge.
        // Stop only the final activation before the tracks, route below it or map zoom can claim it.
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'route-place-pin';
        button.dataset.testid = 'route-place-pin';
        button.setAttribute('aria-haspopup', 'dialog');
        const place = places[index]!;
        const type = fallback(kind);
        button.setAttribute('aria-label', place.name?.trim() || type);
        tooltip?.bind(button, kind, type, place.note, () => map.project([at.lon, at.lat]));
        button.addEventListener(
            'click',
            (event) => {
                event.stopPropagation();
                tooltip?.hide();
                open(index);
            },
            { signal },
        );
        button.addEventListener('dblclick', (event) => event.stopPropagation(), { signal });
        button.addEventListener(
            'mousemove',
            (event) => {
                if (!event.buttons) event.stopPropagation();
            },
            { signal },
        );
        buttons[index] = button;
        button.append(badge);
        pins.push({ at, node: button, radius: 22 });
    }

    places.forEach((place, i) => add(place, placeKind(place.kind), i));
    for (const { lat, lon, category } of reports)
        if (lat !== null && lon !== null) add({ lat, lon }, category === 'danger' ? 'danger' : 'caution');
    if (draft) add(draft, 'other');
    if (!pins.length) return () => {};

    const stop =
        highlight &&
        watch(
            highlight,
            (next, prior) => {
                if (prior !== undefined) buttons[prior]?.classList.remove('highlighted');
                if (next !== undefined) buttons[next]?.classList.add('highlighted');
            },
            { immediate: true },
        );
    const canvas = map.getCanvasContainer();
    function draw() {
        tooltip?.hide();
        const { clientWidth: width, clientHeight: height } = host;
        for (const { at, node, radius } of pins) {
            const { x, y } = map.project([at.lon, at.lat]);
            // Offscreen controls must not pull the map's clipped container sideways on Tab.
            const outside = x < 0 || y < 0 || x > width || y > height;
            if (node.inert !== outside) node.inert = outside;
            node.style.transform = 'translate(' + Math.round(x - radius) + 'px,' + Math.round(y - radius) + 'px)';
        }
    }
    draw();
    canvas.append(...pins.map(({ node }) => node));
    map.on('move', draw);
    return () => {
        stop?.();
        life.abort();
        map.off('move', draw);
        for (const pin of pins) pin.node.remove();
    };
}
