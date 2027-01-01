// The warnings on the live map (R52). Each warned area has an edge in its level's colour, cased in a thin dark line, for
// the lighter levels are hardly told from the ground (WCAG 1.4.11: 3:1), a light fill that fades as the map
// comes closer, and a sign with the level as a number, so that colour is never the only one. The kind is told apart by the
// edge and the sign: an avalanche region has a solid edge and a round sign, a flood area dashes and a flood's word, a
// landslide area dots and a landslide's word. For avalanche, grey is "not assessed" (–) and "unknown" (?).
//
// In the warnings' own chunk, so it takes the map as `map/live.ts` hands it out and imports nothing of MapLibre. The areas lie
// under the contours, roads and tracks, the signs right over the names, on either base map: a base map that is swapped puts its
// layers elsewhere, and ours are then moved back (`arrange`). A press answers with everything warned under it, unless something
// that lies over the areas took the press (a track, footprints, a route's path or part, any marker).
import type { GeoJSONSource, MapMouseEvent } from 'maplibre-gl';
import { PANE_MS, reducedMotion } from '../motion';
import { within } from '../warnings/applies';
import { HAZARDS, LAYERS, type Hazard, type Layer, type Outline } from '../warnings/model';
import { UNDER } from './view';

type Map_ = Awaited<ReturnType<typeof import('./live').startLiveMap>>['map'];

/** One area to draw. A level of -1 is unknown. */
export interface Area {
    id: number;
    level: number;
    geometry: Outline['geometry'];
}

/** An area under a press. */
export interface Hit {
    source: Layer;
    id: number;
    level: number;
}

/** The names of one source's source and layers. The avalanche ones are the first there were, and have no kind in them. */
const names = (source: Layer) => {
    const stem = source === 'avalanche' ? 'warnings' : `warnings-${source}`;
    return {
        source: `${stem}-areas`,
        fill: `${stem}-fill`,
        casing: `${stem}-casing`,
        edge: `${stem}-edge`,
        number: `${stem}-number`,
    };
};
/**
 * The signs go over the last of the base map's names that is there. What lies highest is given its room first: a name gives way
 * to a sign, never the other way round, or an area's level would be told by its colour alone (WCAG 1.4.1).
 */
const NAMES = ['place-country', 'place-region', 'place-town', 'place-small', 'poi', 'peak', 'water-name'];
const SIGN = 'warnings-sign';
/** The sign's image, two px to one of the screen: a disc of 22 px with room for its ring. */
const SIGN_PX = 56;
const SIGN_RADIUS = 22;
/**
 * What a hazard's sign stretches between, and where its words stand in it, so that the disc becomes a pill as wide as they are.
 */
const STRETCH: [number, number] = [SIGN_PX / 2 - 1, SIGN_PX / 2 + 1];
const CONTENT: [number, number, number, number] = [14, 10, 42, 46];
/** How the edges differ, in widths of the line. The two hazards are often warned over the same area. */
const DASHES: Record<Hazard, number[]> = { flood: [3, 1.5], landslide: [0.1, 2] };
/** How much wider than the edge the line under it is. By a factor, so that the dashes of the two go together at every zoom. */
const CASING = 1.9;
/** The dashes of that line, in widths of its own: out past both ends of a flood's dash, as it is along the sides. */
const CASING_DASHES: Record<Hazard, number[]> = {
    // Three parts: the last dash and the first are one.
    flood: [3 + (CASING - 1) / 2, 1.5 - (CASING - 1), (CASING - 1) / 2].map((length) => length / CASING),
    // The round ends reach out by themselves.
    landslide: DASHES.landslide.map((length) => length / CASING),
};
/**
 * Where a hazard's sign stands, in ems from its area's middle: a flood's over it and a landslide's under it, both clear of an
 * avalanche region's sign. Where another sign has that room it takes the next of these, so that none goes unsaid.
 */
const ROOM: Record<Hazard, Array<string | [number, number]>> = {
    flood: ['bottom', [0, -2.3], 'left', [1.6, 0], 'right', [-1.6, 0], 'top', [0, 2.3], 'center', [0, 0]],
    landslide: ['top', [0, 2.3], 'right', [-1.6, 0], 'left', [1.6, 0], 'bottom', [0, -2.3], 'center', [0, 0]],
};

/** A disc as the distance from its edge, which is what MapLibre needs to give one picture any colour and a ring. */
function disc() {
    const data = new Uint8ClampedArray(SIGN_PX * SIGN_PX * 4);
    for (let y = 0; y < SIGN_PX; y++) {
        for (let x = 0; x < SIGN_PX; x++) {
            const inside = SIGN_RADIUS - Math.hypot(x + 0.5 - SIGN_PX / 2, y + 0.5 - SIGN_PX / 2);
            data[(y * SIGN_PX + x) * 4 + 3] = 255 * (0.75 + inside / 8);
        }
    }
    return { width: SIGN_PX, height: SIGN_PX, data };
}

/** Whether two sets of areas draw the same: each new list and each tick of the clock makes a new array of them. */
const alike = (a: readonly Area[] | undefined, b: readonly Area[]) =>
    a?.length === b.length &&
    b.every(({ id, level, geometry }, at) => {
        const was = a[at]!;
        return was.id === id && was.level === level && was.geometry === geometry;
    });

export function warningsLayer(map: Map_, words: Record<Hazard, string>, press: (hits: Hit[]) => void) {
    /** What each source is to draw, and the timer of one that is fading out. */
    const wanted: Partial<Record<Layer, readonly Area[]>> = {};
    const going: Partial<Record<Layer, ReturnType<typeof setTimeout>>> = {};
    const colour = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const fades = () => ({ duration: reducedMotion() ? 0 : PANE_MS });

    /** By level: 1 to 5 their own, and grey for 0 and -1. */
    const byLevel = <T>(levels: T[], other: T) =>
        ['match', ['get', 'level'], ...levels.flatMap((value, at) => [at + 1, value]), other] as never;
    const levelColour = () =>
        byLevel(
            [1, 2, 3, 4, 5].map((level) => colour(`--warning-${level}`)),
            colour('--warning-none'),
        );

    /** Ink on the light levels, white on the two darkest. */
    const contrast = () => {
        const [ink, paper] = [colour('--warning-ink'), colour('--warning-paper')];
        return byLevel([ink, ink, ink, paper, paper], ink);
    };
    /** Whether the satellite's imagery is the ground. It is dark itself, and there the two darkest levels are cased in white. */
    let aerial = false;
    const casingColour = () => (aerial ? contrast() : colour('--warning-ink'));

    function data(source: Layer) {
        const features = (wanted[source] ?? []).map(({ level, geometry }) => ({
            type: 'Feature' as const,
            properties: {
                level,
                sign:
                    source !== 'avalanche'
                        ? `${words[source]} ${level}`
                        : level > 0
                          ? String(level)
                          : level === 0
                            ? '–'
                            : '?',
            },
            geometry,
        }));
        // The higher level is drawn over its neighbour's edge, never under it.
        features.sort((a, b) => a.properties.level - b.properties.level);
        return { type: 'FeatureCollection' as const, features };
    }

    function opacity(source: Layer, value: 0 | 1) {
        const ids = names(source);
        // Far out the fill says where; close in it would hide the ground, and the edge and the sign stay. The two hazards
        // lie on one another, and fill more lightly.
        const weight = source === 'avalanche' ? value : 0.7 * value;
        map.setPaintProperty(ids.fill, 'fill-opacity', [
            'interpolate',
            ['linear'],
            ['zoom'],
            6,
            0.3 * weight,
            9,
            0.2 * weight,
            12,
            0.04 * weight,
        ]);
        for (const id of [ids.casing, ids.edge]) map.setPaintProperty(id, 'line-opacity', 0.9 * value);
        map.setPaintProperty(ids.number, 'icon-opacity', value);
        map.setPaintProperty(ids.number, 'text-opacity', value);
    }

    /** Ours where they belong. A layer that stands right is left: a style that is touched draws a new frame. */
    function arrange() {
        if (!map.getStyle()) return;
        if (!!map.getLayer('imagery') !== aerial) {
            aerial = !aerial;
            for (const { casing } of LAYERS.map(names))
                if (map.getLayer(casing)) map.setPaintProperty(casing, 'line-color', casingColour());
        }
        const areas = LAYERS.map(names)
            .flatMap(({ fill, casing, edge }) => [fill, casing, edge])
            .filter((id) => map.getLayer(id));
        // The avalanche regions' signs lie highest and have their room first: there are many of them, side by side.
        const signs = LAYERS.map((source) => names(source).number)
            .filter((id) => map.getLayer(id))
            .reverse();
        if (!areas.length) return;
        let order = map.getLayersOrder();
        /** Whether `ids` stand together in this order, the first of them at `from`. */
        const stand = (ids: string[], from: number) => ids.every((id, at) => order[from + at] === id);
        const under = UNDER.find((id) => order.includes(id));
        if (under && !stand(areas, order.indexOf(under) - areas.length)) {
            for (const id of areas) map.moveLayer(id, under);
            order = map.getLayersOrder();
        }
        const name = NAMES.find((id) => order.includes(id));
        if (!name) return;
        const from = order.indexOf(name) + 1;
        if (stand(signs, from)) return;
        const over = order.slice(from).find((id) => !signs.includes(id));
        for (const id of signs) map.moveLayer(id, over);
    }

    function add(source: Layer) {
        const ids = names(source);
        const ring = colour('--ring');
        const hazard = source === 'avalanche' ? null : source;
        map.addSource(ids.source, { type: 'geojson', data: data(source) });
        map.addLayer({
            id: ids.fill,
            type: 'fill',
            source: ids.source,
            paint: { 'fill-color': levelColour(), 'fill-opacity': 0, 'fill-opacity-transition': fades() },
        });
        const lines = [
            { id: ids.casing, colour: casingColour(), wider: CASING, dashes: CASING_DASHES },
            { id: ids.edge, colour: levelColour(), wider: 1, dashes: DASHES },
        ];
        for (const { id, colour, wider, dashes } of lines)
            map.addLayer({
                id,
                type: 'line',
                source: ids.source,
                layout: {
                    'line-join': 'round',
                    ...(hazard && { 'line-cap': hazard === 'landslide' ? 'round' : 'butt' }),
                },
                paint: {
                    'line-color': colour,
                    'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.2 * wider, 12, 3 * wider],
                    'line-opacity': 0,
                    'line-opacity-transition': fades(),
                    ...(hazard && { 'line-dasharray': dashes[hazard] }),
                },
            });
        map.addLayer({
            id: ids.number,
            type: 'symbol',
            source: ids.source,
            layout: {
                'icon-image': SIGN,
                'text-field': ['get', 'sign'],
                'text-font': ['Noto Sans Bold'],
                'text-size': hazard ? 12 : 13,
                // Signs that would lie on one another are not drawn: an area that crosses tiles is signed once in each.
                'icon-padding': 0,
                'symbol-sort-key': ['-', ['get', 'level']],
                ...(hazard && {
                    'icon-text-fit': 'width' as const,
                    'text-variable-anchor-offset': ROOM[hazard] as never,
                }),
            },
            paint: {
                'icon-color': levelColour(),
                'icon-halo-color': ring,
                'icon-halo-width': 1.5,
                'text-color': contrast(),
                'icon-opacity': 0,
                'text-opacity': 0,
                'icon-opacity-transition': fades(),
                'text-opacity-transition': fades(),
            },
        });
    }

    /** Puts ours on the style that is on, once the base map has put its own there. */
    function install() {
        // Without a style there is nothing to draw on, and a source would make the map a new and empty one.
        if (!map.getStyle() || !map.getSource('position-ring')) return;
        for (const source of LAYERS) {
            if (!wanted[source]) continue;
            if (!map.hasImage(SIGN))
                map.addImage(SIGN, disc(), {
                    sdf: true,
                    pixelRatio: 2,
                    stretchX: [STRETCH],
                    content: CONTENT,
                });
            if (map.getSource(names(source).source)) continue;
            add(source);
            opacity(source, 1);
        }
        arrange();
    }

    function erase(source: Layer) {
        clearTimeout(going[source]);
        delete going[source];
        // Nothing is left to take off a map that is gone.
        if (!map.getStyle()) return;
        const ids = names(source);
        for (const id of [ids.number, ids.edge, ids.casing, ids.fill]) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(ids.source)) map.removeSource(ids.source);
    }

    /** It may be on its way out: brings it back, with the data of this moment. */
    function refresh(source: Layer) {
        clearTimeout(going[source]);
        delete going[source];
        opacity(source, 1);
        void map.getSource<GeoJSONSource>(names(source).source)!.setData(data(source));
    }

    function clicked(event: MapMouseEvent) {
        // A press on anything that stands on the map (a marker, a popup) is that thing's.
        const target = event.originalEvent?.target;
        if (target && target !== map.getCanvas()) return;
        const { lng, lat } = event.lngLat;
        const found = LAYERS.flatMap((source) =>
            (wanted[source] ?? [])
                .filter((area) => within(area, lng, lat))
                .map(({ id, level }) => ({ source, id, level })),
        );
        // A region with no level is no warning: it is opened only where there is nothing else.
        const warned = found.filter((hit) => hit.level > 0);
        const hits = (warned.length ? warned : found).sort((a, b) => b.level - a.level);
        if (!hits.length) return;
        // After every listener of this press: what lies over the areas says it took it.
        queueMicrotask(() => {
            if (!event.defaultPrevented) press(hits);
        });
    }

    function rested() {
        install();
        arrange();
    }

    /**
     * A style came. After a lost graphics context it is as it stood when that went: what has changed since is not in it, and
     * what was taken away is.
     */
    function restored() {
        if (map.getStyle()) {
            for (const source of LAYERS) {
                if (!map.getSource(names(source).source)) continue;
                if (wanted[source]) refresh(source);
                else erase(source);
            }
        }
        rested();
    }
    map.on('click', clicked);
    map.on('style.load', restored);
    map.on('idle', rested);
    // A new base map is over ours from the frame that first draws it, and `idle` waits for all of its tiles.
    map.on('styledata', arrange);

    return {
        /** Change the signs in place. Hidden hazards use the new words when they are next drawn. */
        setLabels(next: Record<Hazard, string>) {
            const previous = words;
            words = next;
            if (!map.getStyle()) return;
            for (const hazard of HAZARDS) {
                if (previous[hazard] === next[hazard] || !wanted[hazard]) continue;
                void map.getSource<GeoJSONSource>(names(hazard).source)?.setData(data(hazard));
            }
        },
        /** Draws these areas of one source, or fades them out and takes them off for `null`. */
        show(source: Layer, areas: readonly Area[] | null) {
            const ids = names(source);
            const there = () => (map.getStyle() ? map.getSource<GeoJSONSource>(ids.source) : undefined);
            if (!areas) {
                delete wanted[source];
                if (there() && going[source] === undefined) {
                    opacity(source, 0);
                    going[source] = setTimeout(() => erase(source), fades().duration);
                }
                return;
            }
            const same = alike(wanted[source], areas);
            wanted[source] = areas;
            if (!there()) return install();
            if (!same) refresh(source);
        },
        dispose() {
            map.off('click', clicked);
            map.off('style.load', restored);
            map.off('idle', rested);
            map.off('styledata', arrange);
            for (const source of LAYERS) erase(source);
        },
    };
}
