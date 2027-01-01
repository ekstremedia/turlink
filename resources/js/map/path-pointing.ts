// The nearest trail at a press, including all walks and marked routes that share it. A pointer also brings up a label.
import { shownName } from '../routes/describe';
import { LEAVE_MS, pointLabel, SHARE_PX } from './pointing';
import type { Spot } from './route-layer';
import type { PathWords } from './route-paths';

type Map_ = Awaited<ReturnType<typeof import('./live').startLiveMap>>['map'];

/** How near the pointer a path must be, in px; a finger is less exact than a mouse. */
const REACH_PX = 9;
const TOUCH_REACH_PX = 18;
/** A dot is small, so a finger's reach for one is wider: a press 40 px across. */
const TOUCH_DOT_PX = 20;
/**
 * A path without a name or a number is ranked this much farther off than it is, so that a route on the same ground goes
 * first: in a tile their lines can differ by a fraction of a pixel.
 */
const YIELD_PX = 0.5;

/** A page at a press. A private walk stays local, with its UUID and the line that is already on the map. */
export interface TrailHit {
    id: string;
    walk?: true;
    shared?: boolean;
    name?: string;
    activity?: string;
    part?: number;
    position?: number;
    parts?: number;
    length_m?: number;
    grade?: string;
    place?: string;
    lines?: [number, number][][];
    startedAtMs?: number;
    community?: boolean;
    /** Keep a page only for the edition of the walker route or review that supplied its line. */
    community_revision?: string;
    waiting?: boolean;
}

/** The distance in pixels lets walks and paths share the same nearest-trail test. */
export interface Hit extends TrailHit {
    px: number;
}

/** The nearest and those that share its trail here. The ones in front stay until another is clearly nearer. */
export function pick(found: Hit[], current: string[]): string[] {
    const best = found[0];
    if (!best) return [];
    const still = found.filter(({ id }) => current.includes(id));
    if (current.length && still.length === current.length && still[0]!.px - best.px < SHARE_PX) return current;
    return found.filter(({ px }) => px <= best.px + SHARE_PX).map(({ id }) => id);
}

/** From a place to the line from one to another, on the screen. */
function off(px: number, py: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
    const [dx, dy] = [b.x - a.x, b.y - a.y];
    const length = dx * dx + dy * dy;
    const along = length ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / length)) : 0;
    return Math.hypot(a.x + along * dx - px, a.y + along * dy - py);
}

/** Distance in screen pixels to the nearest segment of a rendered route or section. */
export function lineDistance(map: Map_, geometry: GeoJSON.Geometry, x: number, y: number): number {
    const lines =
        geometry.type === 'MultiLineString'
            ? geometry.coordinates
            : geometry.type === 'LineString'
              ? [geometry.coordinates]
              : [];
    let best = Infinity;
    for (const line of lines) {
        let last: { x: number; y: number } | null = null;
        for (const place of line) {
            const next = map.project(place as [number, number]);
            if (last) best = Math.min(best, off(x, y, last, next));
            last = next;
        }
    }
    return best;
}

/** The map's combined selection, also when the routes switch is off and a walk is pressed. */
export interface TrailPicker {
    walksAt: (point: { x: number; y: number }, reach: number) => Hit[];
    pick: (hits: TrailHit[], at: [number, number]) => void;
    empty?: () => void;
}

interface Host {
    map: Map_;
    words: PathWords;
    /** The routes of the list by their ids. */
    spots: () => ReadonlyMap<string, Spot>;
    /** Each route's outings in the list. */
    outings: () => ReadonlyMap<string, string[]>;
    /** Whether there is anything of ours to point at. */
    marked: () => boolean;
    /** The layers that can be hit now: what is out of sight is not. */
    layers: () => string[];
    /** A press on the paths: every route within reach, the nearest first. */
    press: (ids: string[]) => void;
    picker?: TrailPicker;
    /** The routes under the pointer changed; none once it has left them. */
    near: (ids: string[]) => void;
    /** One of the person's own tracks is under the pointer: it has the pointer, as it has a press. */
    taken?: () => boolean;
}

export function pathPointing(host: Host) {
    const { map, words, marked, press, near, taken, picker } = host;

    let under: string[] = [];
    /** What the tiles call each route that was under the pointer, for one that is in no list. */
    const names = new Map<string, string>();
    let first: Hit | undefined;
    /** Those among them with neither a name nor a number: a press on several lists them after the routes. */
    const nameless = new Set<string>();
    let pointer: { x: number; y: number } | null = null;
    let asked = 0;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    let touched = 0;

    /** The name and facts of what is under the pointer. */
    const label = pointLabel(() => map.getContainer());

    function showLabel() {
        const id = under[0];
        const spot = id === undefined ? undefined : host.spots().get(id);
        const name = spot?.name ?? (id === undefined ? undefined : names.get(id));
        if (!pointer || !name) return label.hide();
        const length = first?.id === id ? first?.length_m : undefined;
        const facts = length && words.distance ? words.distance(length) : (spot?.facts ?? '');
        label.show(under.length > 1 ? `${name} +${under.length - 1}` : name, facts, pointer);
    }

    /** The routes of the paths and dots near a place on the screen, the nearest first. */
    function within({ x, y }: { x: number; y: number }, finger: boolean, trail = false): Hit[] {
        const layers = host.layers();
        if (!layers.length) return [];
        const [reach, dotReach] = finger ? [TOUCH_REACH_PX, TOUCH_DOT_PX] : [REACH_PX, REACH_PX];
        const found = new Map<string, Hit>();
        const most = Math.max(reach, dotReach);
        const box: [[number, number], [number, number]] = [
            [x - most, y - most],
            [x + most, y + most],
        ];
        const nearest = (id: string, px: number, properties?: Record<string, unknown>) => {
            // Several tile fragments, and sometimes two parts of the same route, can lie within reach.
            if (px >= (found.get(id)?.px ?? Infinity)) return;
            const spot = host.spots().get(id);
            // A removed review can still be in the previous frame of the map.
            if (properties?.waiting && !spot?.walker?.waiting) return;
            const hit: Hit = { id, px, name: spot?.name, length_m: spot?.length_m, grade: spot?.grade };
            if (spot?.walker) {
                hit.community = true;
                hit.community_revision = spot.walker.revision;
                hit.waiting = spot.walker.waiting;
                hit.lines = [spot.walker.line];
                hit.activity = spot.walker.activity;
            }
            if (properties && properties.route === id && !spot?.walker) {
                const title = called(properties);
                names.set(id, title);
                hit.name ??= title;
                for (const key of ['part', 'position', 'parts', 'length_m'] as const)
                    if (typeof properties[key] === 'number') hit[key] = properties[key];
                for (const key of ['activity', 'grade', 'place'] as const)
                    if (typeof properties[key] === 'string') hit[key] = properties[key];
            }
            found.set(id, hit);
        };
        /** A path is its route's and its outings', but its outing's alone where one that is all of it stands in its place. */
        const standsFor = (route: string) => {
            const its = host.outings().get(route) ?? [];
            return !host.spots().has(route) && its.some((id) => host.spots().get(id)?.covers) ? its : [route, ...its];
        };
        for (const { properties, geometry } of map.queryRenderedFeatures(box, { layers })) {
            if (geometry.type === 'Point') {
                const at = map.project(geometry.coordinates as [number, number]);
                const px = Math.hypot(at.x - x, at.y - y);
                if (px <= dotReach) for (const id of String(properties.ids).split(' ')) nearest(id, px);
                continue;
            }
            // MapLibre also indexes the features a zoom expression has drawn at zero opacity.
            if (map.getZoom() < 10 && !properties.name && !properties.number) continue;
            const best = lineDistance(map, geometry, x, y);
            if (best > reach) continue;
            const id = String(properties.route);
            // Hover follows the rows. A tap on a tile opens that exact route and section even when
            // an outing covering the same line happens to be in the current list.
            if (trail) nearest(id, best, properties);
            else for (const its of standsFor(id)) nearest(its, best, properties);
        }
        const rank = ({ id, px }: Hit) => px + (nameless.has(id) ? YIELD_PX : 0);
        return [...found.values()].sort((a, b) => rank(a) - rank(b));
    }

    /** What a path of a tile is called: its name, else its number, else what kind of path it is. */
    function called({ route, name, number, activity, boat, place }: Record<string, unknown>): string {
        const id = String(route);
        // A later publication may have named what was a path.
        nameless.delete(id);
        const written = typeof name === 'string' ? shownName(name) : '';
        if (written) return written;
        if (typeof number === 'string') return words.numbered(number);
        nameless.add(id);
        return words.path(boat ? 'boat' : String(activity), typeof place === 'string' ? place : undefined);
    }

    function cursor(on: boolean) {
        const canvas = map.getCanvas?.();
        if (canvas) canvas.style.cursor = on ? 'pointer' : '';
    }

    /** Nothing is under the pointer any more. */
    function release() {
        clearTimeout(leaving);
        leaving = undefined;
        label.hide();
        if (!under.length) return;
        under = [];
        cursor(false);
        near([]);
    }

    function look() {
        asked = 0;
        if (!pointer || !marked() || map.isMoving()) return;
        if (taken?.()) return release();
        const found = within(pointer, false);
        const next = pick(found, under);
        first = found.find(({ id }) => id === next[0]);
        if (!next.length) {
            if (under.length && leaving === undefined) leaving = setTimeout(release, LEAVE_MS);
            return;
        }
        clearTimeout(leaving);
        leaving = undefined;
        const other = next.join() !== under.join();
        under = next;
        cursor(true);
        showLabel();
        if (other) near(next);
    }

    type Pointed = {
        point: { x: number; y: number };
        lngLat?: { lng: number; lat: number };
        defaultPrevented?: boolean;
        preventDefault?: () => void;
    };
    function moved(event: Pointed) {
        pointer = { x: event.point.x, y: event.point.y };
        asked ||= requestAnimationFrame(look);
    }
    function left() {
        pointer = null;
        if (under.length && leaving === undefined) leaving = setTimeout(release, LEAVE_MS);
    }
    function touch() {
        touched = Date.now();
    }
    function clicked(event: Pointed) {
        if (event.defaultPrevented || map.isMoving()) return;
        const finger = Date.now() - touched < 1000;
        const found = marked() ? within(event.point, finger, !!picker) : [];
        if (picker) found.push(...picker.walksAt(event.point, finger ? TOUCH_REACH_PX : REACH_PX));
        if (!found.length) return picker?.empty?.();
        const closest = found.reduce((distance, hit) => Math.min(distance, hit.px), Infinity);
        const hits = found
            .filter(({ px }) => px <= closest + SHARE_PX)
            .sort((a, b) => Number(nameless.has(a.id)) - Number(nameless.has(b.id)));
        // All of those pressed come forward, so nothing is under the pointer until it moves again.
        cancelAnimationFrame(asked);
        asked = 0;
        pointer = null;
        release();
        // Nothing drawn under the paths answers the same press (a warned area, `warnings-layer.ts`).
        event.preventDefault?.();
        if (!picker) return press(hits.map(({ id }) => id));
        const { lng, lat } = event.lngLat ?? map.unproject([event.point.x, event.point.y]);
        picker.pick(hits, [lng, lat]);
    }

    map.on('mousemove', moved);
    map.on('mouseout', left);
    map.on('touchstart', touch);
    map.on('click', clicked);
    map.on('movestart', label.hide);
    map.on('moveend', look);

    return {
        release,
        /** What the tiles call a route that was under the pointer or pressed. */
        nameOf: (id: string) => names.get(id),
        dispose() {
            clearTimeout(leaving);
            if (asked) cancelAnimationFrame(asked);
            map.off('mousemove', moved);
            map.off('mouseout', left);
            map.off('touchstart', touch);
            map.off('click', clicked);
            map.off('movestart', label.hide);
            map.off('moveend', look);
            label.remove();
            cursor(false);
        },
    };
}
