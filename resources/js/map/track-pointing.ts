// Pointing at one of the person's own trips (My tracks, R41 of `docs/map-screen.md`), as the route finder does at a
// marked route: the trip's line comes to full strength and wider, and the other lines and their footprints step back. A
// row of the finder says which (`row`), or the pointer on the map does: over a line or its footprints, or the focus on
// those. The map also gets a hand, the label by the pointer, and tells the page which trip it is, so that its row is
// lifted.
//
//   * My tracks stay one feature of one source, and a hover gives it no new data: it steps back by one paint property. The trip
//     in front is drawn once more from two small sources that take turns, so that one fades out while the next fades in, and each
//     is emptied when it has gone. At rest they hold nothing, and the map draws what it drew before there was any pointing.
//   * A trip that is not on the map (the switch off, not among the newest) is drawn from the line its row has.
//   * The pointer is looked up once a frame at most, never while the map moves, and never for a finger.
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import type { HeatTrails } from '../trips/heat-trails';
import { fadeMs, fadeTo, layerFade } from './layer-fade';
import { AERIAL_DIM, DIM, LEAVE_MS, pointLabel, WIDE } from './pointing';
import type { Hit } from './path-pointing';
import { boxAhead, TRACK_HIT_PX, trackAt, type Near } from './track-hit';

type Line = Array<[number, number]>;

/** A trip whose row is pointed at, with the line the row has, if it has one. */
export interface PointedTrack {
    uuid: string;
    lines: Line[] | null;
}

/** What the label says of a trip: its name, and its date and length. */
export interface TrackWords {
    name: string;
    detail: string;
    startedAtMs?: number;
    length_m?: number;
}

/** The layers of My tracks, casing first (`live-map.ts`). */
const TRACKS = ['my-tracks-casing', 'my-tracks'];
const FRONTS = ['my-tracks-front-0', 'my-tracks-front-1'];
const layersOf = (front: string) => [`${front}-casing`, front, `${front}-visit`];
export function trackPointing(
    map: MapLibreMap,
    {
        tracks,
        heat,
        marker,
        words,
        told,
        aerial,
        colours,
        before,
    }: {
        /** The lines My tracks draws now, and the trip of each. */
        tracks: () => { lines: Line[]; owners: ReadonlyArray<string> };
        /** The heatmap has first choice of overlapping lines. */
        heat?: () => HeatTrails | null;
        /** The footprints button of a trip, if one is on the map. */
        marker: (uuid: string) => HTMLElement | undefined;
        words: (uuid: string) => TrackWords | null;
        /** The trip under the pointer changed; `null` once it has left. */
        told: (uuid: string | null) => void;
        /** The photograph is under the lines. */
        aerial: () => boolean;
        colours: { track: string; casing: string };
        /** The layer the trip in front goes under. */
        before: string;
    },
) {
    let row: PointedTrack | null = null;
    let selected: string | undefined;
    let quiet = false;
    /** The trip the pointer or the focus on the map is on, and whether it is on it this very moment. */
    let under: string | null = null;
    let over = false;
    let allowed = true;
    /** What is drawn in front, the set that draws it, and whether that set has been given it. */
    let shown: Line[] = [];
    let turn = 0;
    /** How strong My tracks stand: 1 while nothing is in front. */
    let level = 1;
    /** Whether My tracks are on the map at all, and what empties their source once they have faded out. */
    // Heat already shows these same walks. Only the one in front keeps its dashes.
    const own = layerFade(map, TRACKS, { there: true, full: () => (heat?.()?.lines.length ? 0 : level) });
    let marked: HTMLElement | undefined;
    const emptying: Array<ReturnType<typeof setTimeout> | undefined> = [];
    /** Where the pointer is, in the window, and the footprints it is on. */
    let pointer: { x: number; y: number; on: string | undefined } | null = null;
    let asked = 0;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    const label = pointLabel(() => map.getContainer());
    let boxing: ReturnType<typeof setTimeout> | undefined;

    /** The hit test's boxes of what was drawn, a slice at a time between the browser's own turns. */
    function box(from: number, heating = false) {
        const lines = heating ? (heat?.()?.lines ?? []) : tracks().lines;
        const next = boxAhead(lines, from);
        if (next < lines.length) boxing = setTimeout(box, 0, next, heating);
        else if (!heating && heat?.()) boxing = setTimeout(box, 0, 0, true);
        else boxing = undefined;
    }

    const data = (lines: Line[]) => ({
        type: 'Feature' as const,
        properties: {},
        geometry:
            lines.length === 1 && lines[0]!.length === 1
                ? { type: 'Point' as const, coordinates: lines[0]![0]! }
                : { type: 'MultiLineString' as const, coordinates: lines },
    });

    function give(set: number, lines: Line[]) {
        void map.getSource<GeoJSONSource>(FRONTS[set]!)?.setData(data(lines));
    }

    /** The set in front fades out, and is emptied when it has. */
    function withdraw() {
        const set = turn;
        fadeTo(map, layersOf(FRONTS[set]!), 0);
        clearTimeout(emptying[set]);
        emptying[set] = setTimeout(() => give(set, []), fadeMs());
    }

    function comeForward(lines: Line[]) {
        if (shown.length) withdraw();
        shown = lines;
        if (!lines.length) return;
        turn = 1 - turn;
        clearTimeout(emptying[turn]);
        give(turn, lines);
        fadeTo(map, layersOf(FRONTS[turn]!), 1);
    }

    function stepBack(next: number) {
        const container = map.getContainer();
        container.classList.toggle('tracks-back', next < 1);
        if (next < 1) container.style.setProperty('--tracks-back', String(next));
        if (next === level) return;
        level = next;
        own.dress();
    }

    /** The lines of a trip: those on the map, else those of its row. */
    function linesOf(uuid: string): Line[] {
        const { lines, owners } = tracks();
        const groups = heat?.()?.groups;
        const trail = groups?.get(uuid)?.[0] ?? (groups && selected === uuid ? findWalk(uuid) : undefined);
        if (trail) return trail.lines;
        const own = lines.filter((_, i) => owners[i] === uuid);
        return own.length || row?.uuid !== uuid ? own : (row.lines ?? []);
    }

    /** Puts on the map what is pointed at. A trip with no line changes nothing, and the others do not step back for it. */
    function show() {
        const uuid = selected ?? row?.uuid ?? under;
        const lines = uuid ? linesOf(uuid) : [];
        const footprints = lines.length ? marker(uuid!) : undefined;
        if (footprints !== marked) {
            marked?.classList.remove('front');
            marked = footprints;
        }
        marked?.classList.add('front');
        stepBack(quiet || selected ? 0.32 : lines.length ? (aerial() ? AERIAL_DIM : DIM) : 1);
        if (lines.length !== shown.length || lines.some((line, i) => line !== shown[i])) comeForward(lines);
    }

    function hand(on: boolean) {
        map.getContainer().classList.toggle('over-track', on);
    }

    function release() {
        clearTimeout(leaving);
        leaving = undefined;
        over = false;
        label.hide();
        if (under === null) return;
        under = null;
        hand(false);
        told(null);
        show();
    }

    function leave() {
        over = false;
        if (under !== null && leaving === undefined) leaving = setTimeout(release, LEAVE_MS);
    }

    /** `uuid` is under the pointer or has the focus, with its label `at` this place of the map. */
    function take(uuid: string, at: { x: number; y: number }) {
        clearTimeout(leaving);
        leaving = undefined;
        over = true;
        const said = words(uuid);
        if (said) label.show(said.name, said.detail, at);
        else label.hide();
        hand(true);
        if (uuid === under) return;
        under = uuid;
        told(uuid);
        show();
    }

    /** The two sources of the trip in front, and their layers, holding nothing. */
    function addFronts() {
        for (const front of FRONTS) {
            map.addSource(front, { type: 'geojson', data: data([]) });
            map.addLayer(
                {
                    id: `${front}-visit`,
                    type: 'circle',
                    source: front,
                    paint: { 'circle-color': colours.track, 'circle-radius': 6, 'circle-opacity': 0 },
                },
                map.getLayer(before) ? before : undefined,
            );
            for (const [layer, colour, width] of [
                [`${front}-casing`, colours.casing, WIDE[0]],
                [front, colours.track, WIDE[1]],
            ] as const) {
                map.addLayer(
                    {
                        id: layer,
                        type: 'line',
                        source: front,
                        layout: { 'line-join': 'round', 'line-cap': 'round' },
                        paint: {
                            'line-color': colour,
                            'line-width': width,
                            'line-layer-opacity': 0,
                            ...(layer === front ? { 'line-dasharray': [1.8, 1.5] } : {}),
                        },
                    },
                    map.getLayer(before) ? before : undefined,
                );
            }
        }
    }

    /**
     * The ground within a press's reach of a place on the screen, and the two pixels within which one place of a line stands
     * for the next. The reach is put on the ground from its corners on the screen: a tilted map shows much more of it in a
     * pixel far up than near the person, and more up and down than across.
     */
    function near({ x, y }: { x: number; y: number }, radius = TRACK_HIT_PX): Near {
        // A little more than the reach, for the ground between the corners.
        const reach = radius * 1.5;
        const corner = (dx: number, dy: number) => map.unproject([x + dx * reach, y + dy * reach]);
        const corners = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)] as const;
        const lons = corners.map(({ lng }) => lng);
        const lats = corners.map(({ lat }) => lat);
        // Two pixels of ground, from the near edge, where a pixel holds the least of it, and never more than two at the map's
        // own scale: in 3D a ridge between those corners puts one of them far behind it, and every bend would be passed over.
        const [, , right, left] = corners;
        const across = Math.cos((left.lat * Math.PI) / 180);
        const own = (360 / (512 * 2 ** map.getZoom())) * across;
        const step = Math.min(2 * own, Math.hypot((right.lng - left.lng) * across, right.lat - left.lat) / reach);
        return {
            west: Math.min(...lons),
            east: Math.max(...lons),
            south: Math.min(...lats),
            north: Math.max(...lats),
            stepLon: step / across,
            stepLat: step,
        };
    }

    /** The shared heat geometry is indexed under its first walk. A later page can be any other one. */
    function findWalk(uuid: string) {
        for (const group of heat?.()?.groups.values() ?? []) {
            const walk = group.find((item) => item.uuid === uuid);
            if (walk) return walk;
        }
    }
    /** Only the walks we drew, once per walk even where two parts meet. */
    function walksAt(point: { x: number; y: number }, radius: number): Hit[] {
        if (!allowed) return [];
        const trails = heat?.();
        const { lines, owners } = trails?.lines.length ? trails : tracks();
        if (!lines.length) return [];
        const distances = new Map<string, number>();
        trackAt(lines, owners, point, (place) => map.project(place), { near: near(point, radius), distances, radius });
        const hits: Hit[] = [];
        for (const [owner, px] of distances) {
            const group = trails?.groups.get(owner);
            if (group) {
                for (const walk of group)
                    hits.push({
                        id: walk.uuid,
                        walk: true,
                        shared: walk.shared,
                        px,
                        lines: walk.lines,
                        startedAtMs: walk.startedAtMs,
                        length_m: walk.distanceM ?? undefined,
                        name: words(walk.uuid)?.name ?? walk.name ?? undefined,
                    });
            } else {
                const summary = words(owner);
                hits.push({
                    id: owner,
                    walk: true,
                    px,
                    lines: linesOf(owner),
                    name: summary?.name,
                    startedAtMs: summary?.startedAtMs,
                    length_m: summary?.length_m,
                });
            }
        }
        return hits;
    }

    /** The trip whose line is at a place of the map, the one in front kept while no other is clearly nearer. */
    function at(point: { x: number; y: number }, hits?: Set<string>): string | null {
        const trails = allowed ? heat?.() : null;
        if (trails?.lines.length) {
            return trackAt(trails.lines, trails.owners, point, (place) => map.project(place), {
                near: near(point),
                keep: under,
                hits,
            });
        }
        const { lines, owners } = tracks();
        if (!lines.length) return null;
        return trackAt(lines, owners, point, (place) => map.project(place), { near: near(point), keep: under });
    }

    function look() {
        asked = 0;
        if (!pointer || !allowed || map.isMoving()) return;
        const box = map.getCanvasContainer().getBoundingClientRect();
        const point = { x: pointer.x - box.left, y: pointer.y - box.top };
        const uuid = pointer.on ?? at(point);
        if (uuid) take(uuid, point);
        else leave();
    }

    function moved(event: PointerEvent) {
        if (event.pointerType === 'touch') return;
        const marker = (event.target as Element).closest<HTMLElement>('.map-marker, .route-place-pin');
        if (marker?.classList.contains('route-place-pin')) return gone();
        const on = marker?.dataset.trip;
        pointer = { x: event.clientX, y: event.clientY, on };
        asked ||= requestAnimationFrame(look);
    }
    function gone() {
        pointer = null;
        leave();
    }
    /** A finger is no pointer: what a mouse left in front goes. */
    function pressed(event: PointerEvent) {
        if (event.pointerType !== 'touch') return;
        pointer = null;
        release();
    }
    const host = map.getCanvasContainer();
    host.addEventListener('pointermove', moved);
    host.addEventListener('pointerdown', pressed);
    host.addEventListener('pointerleave', gone);
    map.on('movestart', label.hide);
    map.on('moveend', look);

    return {
        /**
         * Puts what is ours on the style that is on. A style made again has none of it; one brought back after the graphics
         * context was away has all of it as it was when that went, and nothing of what was asked since. So both are said
         * anew what they are to hold now.
         */
        install() {
            if (!map.getSource(FRONTS[0]!)) addFronts();
            for (const [set, front] of FRONTS.entries()) {
                clearTimeout(emptying[set]);
                const up = set === turn && shown.length > 0;
                give(set, up ? shown : []);
                fadeTo(map, layersOf(front), up ? 1 : 0);
            }
            own.dress();
            show();
        },

        /**
         * My tracks come and go with a fade (R43). `put` gives the map their lines, or none: before
         * they come, and after they went.
         */
        present: (there: boolean, put: () => void) => own.show(there, put),
        /** Those on their way out are gone now, and so is a trip that was in front of them. */
        cut: () => {
            own.cut();
            for (const set of FRONTS.keys()) {
                if (set === turn && shown.length) continue;
                clearTimeout(emptying[set]);
                give(set, []);
            }
        },

        /** The row under the pointer or with the focus; `null` once it has none. */
        row(next: PointedTrack | null) {
            row = next;
            show();
        },

        /** The walk on the card stays in front until its page turns or closes. */
        select(uuid: string | undefined, dim: boolean) {
            if (selected === uuid && quiet === dim) return;
            selected = uuid;
            quiet = dim;
            release();
            show();
        },
        walksAt,
        linesOf,

        /** Whether the map may be pointed at: not while a walk is recorded, a review is open or a zone is placed. */
        allow(on: boolean) {
            allowed = on;
            if (!on) release();
        },

        /** The tracks or their footprints were drawn anew. */
        redrawn() {
            own.dress();
            clearTimeout(boxing);
            boxing = setTimeout(box, 0, 0);
            if (under !== null && !tracks().owners.includes(under) && !heat?.()?.groups.has(under)) release();
            else show();
        },

        /** Another base map is under the lines: how far the others step back goes with it. */
        restyled: show,

        /** A footprints button: the focus on it from the keyboard does what the pointer does. */
        watch(element: HTMLElement, uuid: string, place: [number, number]) {
            element.dataset.trip = uuid;
            element.addEventListener('focus', () => {
                if (allowed && element.matches(':focus-visible')) take(uuid, map.project(place));
            });
            // `focusout`, not the other event's name: Tailwind reads that word in quotes as a utility to build.
            element.addEventListener('focusout', () => {
                if (under === uuid) release();
            });
        },

        /** The trip whose line is at a place of the map, the one in front first: what a press there opens. */
        at,

        /** Whether a track has the pointer this moment: the route finder's paths under it then leave it alone. */
        over: () => over,

        dispose() {
            clearTimeout(boxing);
            own.stop();
            clearTimeout(leaving);
            for (const timer of emptying) clearTimeout(timer);
            if (asked) cancelAnimationFrame(asked);
            host.removeEventListener('pointermove', moved);
            host.removeEventListener('pointerdown', pressed);
            host.removeEventListener('pointerleave', gone);
            map.off('movestart', label.hide);
            map.off('moveend', look);
            label.remove();
        },
    };
}
