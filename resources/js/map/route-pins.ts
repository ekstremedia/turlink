// The current public route's markers. Published places and observations open their own details.
import { watch } from 'vue';
import { canMove, depart } from '../motion';
import { placeBadge, placeKind, type PlaceKind } from '../place-icons';
import type { PreviewAnswer, RouteReport } from '../routes/contract';
import type { Mark } from '../route-photos/marks';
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

/** What a reviewer has yet to decide about a place, or decided a moment ago. */
export type PinState = 'pending' | Mark;
const STATES = { pending: 'awaiting-review', approved: 'just-approved', fading: 'approval-fades' };

/** The pins that were taken away in this very turn, by map: drawn again at once, they were never away. */
const taken = new WeakMap<object, Map<string, HTMLElement>>();

/** The preview owns the pins for exactly one version. Omit open while choosing a report's location. */
export function drawRoutePins(
    map: PinMap,
    places: readonly Place[],
    reports: readonly RouteReport[],
    draft: Position | null,
    open: ((index: number) => void) | undefined,
    fallback: (kind: PlaceKind) => string,
    highlight?: () => number | undefined,
    stateOf?: (index: number) => PinState | undefined,
    feedback?: { label: (report: RouteReport) => string; open: (report: RouteReport) => void },
) {
    const buttons: HTMLButtonElement[] = [];
    const pins: { at: Position; node: HTMLElement; radius: number }[] = [];
    const before = taken.get(map);
    const life = new AbortController();
    const { signal } = life;
    const host = map.getContainer();
    const tooltip = open && places.length ? placeTooltip(host, signal) : undefined;

    function add(at: Position, kind: PlaceKind, index?: number, report?: RouteReport) {
        const badge = placeBadge(kind)?.canvas;
        if (!badge) return;
        const put = (node: HTMLElement, radius: number) => {
            const key = [kind, at.lat, at.lon, pins.length].join();
            node.dataset.pin = key;
            const old = before?.get(key);
            if (old) old.remove();
            else node.classList.add('arrives');
            before?.delete(key);
            pins.push({ at, node, radius });
        };
        badge.className = 'walker-pin';
        badge.setAttribute('aria-hidden', 'true');
        if (!open || index === undefined || (report && !feedback)) {
            put(badge, 15);
            return;
        }
        // As with the footprints, leaving the press and drag to MapLibre lets a pan start on the badge.
        // Stop only the final activation before the tracks, route below it or map zoom can claim it.
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'route-place-pin';
        button.dataset.testid = report ? 'route-report-marker' : 'route-place-pin';
        button.setAttribute('aria-haspopup', 'dialog');
        if (report) button.setAttribute('aria-label', feedback!.label(report));
        else {
            const place = places[index]!;
            const type = fallback(kind);
            button.setAttribute('aria-label', place.name?.trim() || type);
            tooltip?.bind(button, kind, type, place.note, () => map.project([at.lon, at.lat]));
        }
        button.addEventListener(
            'click',
            (event) => {
                event.stopPropagation();
                tooltip?.hide();
                if (report) feedback!.open(report);
                else open(index);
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
        if (!report) buttons[index] = button;
        button.append(badge);
        put(button, 22);
    }

    places.forEach((place, i) => add(place, placeKind(place.kind), i));
    reports.forEach((report, index) => {
        const { lat, lon, category } = report;
        if (lat !== null && lon !== null)
            add({ lat, lon }, category === 'danger' ? 'danger' : 'caution', index, report);
    });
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
    // The colour changes on the same pin, so that it eases into the next.
    const settle =
        stateOf &&
        watch(
            () => places.map((_, index) => stateOf(index)),
            (now) =>
                now.forEach((state, index) => {
                    for (const [name, style] of Object.entries(STATES))
                        buttons[index]?.classList.toggle(style, name === state);
                }),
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
            node.style.translate = Math.round(x - radius) + 'px ' + Math.round(y - radius) + 'px';
        }
    }
    draw();
    canvas.append(...pins.map(({ node }) => node));
    map.on('move', draw);
    return () => {
        stop?.();
        settle?.();
        life.abort();
        map.off('move', draw);
        if (!pins.some(({ node }) => canMove(node))) return pins.forEach(({ node }) => node.remove());
        const now = new Map(pins.map(({ node }) => [node.dataset.pin!, node]));
        taken.set(map, now);
        queueMicrotask(() => {
            if (taken.get(map) === now) taken.delete(map);
            for (const node of now.values()) depart(node);
        });
    };
}
