// The marked routes as paths on the live map (`docs/route-catalogue.md`, "Map tiles"): all of them, wherever the map
// goes, until it is too far out to read them, from vector tiles
// drawn at the import, a small dot for a result that no path shows, and the few in front of the others drawn once more,
// stronger. Which those are is `route-layer.ts`'s to say; this asks where the tiles are, draws paths and dots, and
// answers what lies under the pointer, with a small label of its name and facts there. In the finder's lazy chunk, like
// the layer.
//
//   * One vector source (`GET /api/routes/map` says its address), drawn on beyond its last zoom by the map itself, and one of
//     the dots. A casing, a line and a dot layer for all of it, and two more such sets that take turns for what is in front,
//     so that one fades out while the next fades in. A line layer fades as one (`line-layer-opacity`), so that routes along
//     one trail do not add up where faded.
//   * What a set in front shows is a state of each feature, not a filter: the map draws it with its next frame. A filter would
//     have it lay every tile out again, and show what the set held before until then.
//   * But for what a name search found where that is many (`MANY`): states for thousands block the page. Two more sets take
//     turns for those, told apart by a filter, which the map's worker reads. The price is that a change shows only when
//     every tile in sight is laid out anew, some tenths of a second. So what stands forward stays until then (`TILES_MS`
//     at most), and only then do the two change places; where the new ones only add to the old, the same set is given them.
//     While an answer comes in pieces, one layout is let finish before the next is asked for, and nothing is let go before
//     the answer is whole.
//   * Under the base map's names, over its roads; put back and moved there again after a change of base map (`tidy`, at
//     once). After a restored graphics context the style is as it stood when that went, so `render` and `tidy` make what is
//     on it as things are now, and what was to be taken off meanwhile is taken off then, also after `dispose`. Neither
//     touches the map where nothing is amiss: a touch is a new frame, and a new frame ends in another `idle`.
//   * Each source names whose data it is, so the map's own credits do while anything of it is drawn: the one of the dots is
//     there only while there are dots.
//   * The address is one publication's and says nothing when it has passed (a tile's 404 is an empty tile to the map), so it
//     is asked for again beside each search the gate has let through and when the paths are put on again. It is never asked
//     for past the gate: what comes with no search asks it first. It is waited for as long as the client waits.
//   * From afar, from where the map's scale bar says 20 km and outwards, no path is drawn, and no dot of an area search:
//     they were a web over the country. A name search keeps its dots, and what is looked at or pointed at its place. A button on
//     the map says so and comes in to where they show. The lines fade by their opacity and are then not visible at all, so that
//     no tile is asked for. On the way in their tiles are asked for only then, so their strength waits for them, a short
//     while at most. The zoom is only compared as it changes: no layer is remade, a frame is looked at only while tiles
//     are waited for, and the dots are gathered anew where the map stops.
//   * Like the search, a tile is asked for without cookie or referrer.
//   * The address and another try for a tile are `route-tiles.ts`; what is under the pointer is `path-pointing.ts`.
//   * A tile that did not arrive stays a hole in MapLibre until it has left the view and come back. So it is asked for again
//     on the clock of the other tiles (`retry.ts`), which waits a minute after a 429, and not while there are no paths, as on
//     a walk. A 429 for the address is waited out once. Nothing is said.
import type { GeoJSONSource, VectorTileSource } from 'maplibre-gl';
import { reducedMotion, SCREEN_MS } from '../motion';
import { mapCredit } from '../routes/credit';
import { pathPointing, type TrailPicker } from './path-pointing';
import { AERIAL_DIM, DIM, FADE_MS, WIDE } from './pointing';
export { WIDE } from './pointing';
import type { Spot } from './route-layer';
import { routeProtocol } from './route-protocol';
import { routeTiles } from './route-tiles';

type Live = Awaited<ReturnType<typeof import('./live').startLiveMap>>;
type Map_ = Live['map'];

/** What of the paths is on the map: the activities' routes, and, on a name search, the found ones alone in full strength. */
export interface PathsView {
    activities: readonly string[];
    named: boolean;
    /** Mine dims the public paths. Favourites brings just its own ids forward. */
    quiet?: boolean;
    favourites?: readonly string[];
    /** A missing filter means all, an empty one means none. */
    matches?: readonly string[];
    own?: readonly string[];
    heat?: boolean;
    /** The public list is open. My tracks step back for its rows. */
    listing?: boolean;
    source?: import('../routes/client').RouteSource;
}

/** The finder's words for what the map itself says: this chunk has no texts of its own. */
export interface PathWords {
    /** That TurLink has processed the data, for the credit. */
    processed: string;
    /** A route that has a number and no name. */
    numbered: (number: string) => string;
    /** A path with neither, by what one does on it. */
    path: (activity: string, place?: string) => string;
    distance?: (metres: number) => string;
    /** The button on a map too far out for the paths. */
    zoomIn: string;
}

const SOURCE = 'found-routes';
const SOURCE_LAYER = 'routes';
const DOTS = 'found-dots';
const WALKERS = 'found-walkers';
const FRONTS = ['found-front-0', 'found-front-1'];
/** What a name search found, where that is many: one of the two stands forward while the other is laid out. */
const NAMEDS = ['found-named-0', 'found-named-1'];
/**
 * From this many found by name, they are told apart by their lines' filter and by a property of their dots, which the
 * map's worker reads, and not by a state of each feature: a state is done over on the page's own thread, for every layer
 * of every tile, and thousands of them block it.
 */
const MANY = 100;
/** The sets: every path and dot, the two for many found by name, and the two that take turns in front. */
const SETS = [SOURCE, ...NAMEDS, ...FRONTS];
const linesOf = (set: string) => [`${set}-casing`, set];
const walkerSet = (set: string) => (set === SOURCE ? WALKERS : set + '-walkers');
const strokes = (set: string) => [...linesOf(set), ...linesOf(walkerSet(set))];
const dotOf = (set: string) => `${set}-dot`;
/** As they are drawn, from the lowest: the dots over all the lines. */
const OURS = [...SETS.flatMap(strokes), ...SETS.map(dotOf)];
/** `style.ts`'s `PLACEHOLDER_LAYER`, said again so that this chunk does not pull the style in: the base map lies under it. */
const BASE_END = 'kart3d-basemap-host';
/** From where the scale bar says this many metres, nothing of an area is drawn. */
const FAR_M = 20_000;
/** The Earth's radius as MapLibre measures the scale bar's distance. */
const EARTH_M = 6_371_008.8;
/** The camera's way in when the button is pressed. */
const ZOOM_MS = SCREEN_MS;
/** The longest the lines' strength waits for their tiles; after that they are drawn as the tiles come. */
const TILES_MS = 1500;
/** A route under this many px on the screen is too small to see as a path: it has a dot besides. */
export const SMALL_PX = 8;
/**
 * The zoom at which a scale bar `px` wide says `FAR_M` at this latitude, in tiles of 512 px: nearer than that the paths are
 * drawn.
 */
export const farZoom = (px: number, lat: number) =>
    Math.log2((px * 2 * Math.PI * EARTH_M * Math.cos((lat * Math.PI) / 180)) / (512 * FAR_M));

const widths = (...stops: number[]) => ['interpolate', ['linear'], ['zoom'], ...stops] as unknown as number;
/** `[casing, line]`, by zoom: of all the paths, and of those in front, which the chosen one's full line matches. */
// Far out, hundreds of paths meet round a town: hairlines there, with no casing, so that the map still reads under them.
const THIN = [widths(10, 0, 11, 2.8, 13, 5, 16, 6.6), widths(7, 0.6, 9, 0.8, 10, 1.1, 11, 1.6, 13, 2.4, 16, 3.4)];
// Over the photograph a thin purple line is lost among the trees: there the far zooms keep their casing.
const AERIAL = [
    widths(7, 2, 9, 2.6, 10, 2.9, 11, 3, 13, 5, 16, 6.6),
    widths(7, 0.8, 9, 1.2, 10, 1.4, 11, 1.7, 13, 2.4, 16, 3.4),
];
const NAMED = ['any', ['has', 'name'], ['has', 'number']];
/** A zoom interpolation must be the outermost expression. Keep one layer for both kinds of path. */
function strokesAt(aerial: boolean, heat = false) {
    const stops = aerial ? AERIAL : THIN;
    return stops.map((spec, edge) => {
        const [method, curve, input, ...pairs] = spec as unknown as number[];
        const result: unknown[] = [method, curve, input];
        const thin: Record<number, number> = { 10: 0.6, 11: 1, 13: 1.6, 16: 2.4 };
        for (let at = 0; at < pairs.length; at += 2) {
            const zoom = pairs[at]!;
            const width = pairs[at + 1]!;
            const plain = aerial ? width * 0.7 : edge === 0 ? 0 : (thin[zoom] ?? 0);
            result.push(zoom, ['case', NAMED, heat ? width * 0.78 : width, plain]);
        }
        return result as unknown as number;
    });
}
const LAND = strokesAt(false);
const PHOTO = strokesAt(true);
const WARM_LAND = strokesAt(false, true);
const WARM_PHOTO = strokesAt(true, true);
/** `[radius, casing]` of a dot, 6 px across, and of one in front. */
const DOT = [3, 1.5];
const DOT_FRONT = [5.5, 2];

/** Routes that would have dots on each other: one dot. */
export interface Dot {
    ids: string[];
    lon: number;
    lat: number;
}

/**
 * Takes something off the map: at once or, where there is no style, as while the graphics context is away, on the one that
 * is back, which has it as it stood.
 */
export function offStyle(map: Map_, remove: () => void) {
    if (map.getStyle()) return remove();
    const later = () => {
        map.off('style.load', later);
        remove();
    };
    map.on('style.load', later);
}

/** Whether the feature is one that the front set of this number shows. */
const inFront = (at: number, value: number) =>
    ['case', ['boolean', ['feature-state', `front${at}`], false], value, 0] as unknown as number;

export function routePaths(
    map: Map_,
    {
        words,
        press,
        near,
        picker,
        changed,
        may,
        unfollow,
        taken,
        scaleWidth,
    }: {
        words: PathWords;
        /** The most the map's scale bar is wide, in px. */
        scaleWidth: number;
        /** Whether the gate lets the address be asked for now; `recheck` is told that it has. */
        may: () => Promise<boolean>;
        /** A press on the paths: every route within reach, the nearest first. */
        press: (ids: string[]) => void;
        /** The routes under the pointer changed; none once it has left them. */
        near: (ids: string[]) => void;
        picker?: TrailPicker;
        /**
         * The paths came or went, or went out of sight: which routes need a dot is another matter now. Without `dots` the map
         * is passing the zoom where they do, and they are gathered where it stops.
         */
        changed: (dots: boolean) => void;
        /** Ends following the position, before the camera is moved from here. */
        unfollow: () => void;
        /** One of the person's own tracks is under the pointer: it has the pointer, as it has a press. */
        taken?: () => boolean;
    },
) {
    let view: PathsView | null = null;
    let filtered: PathsView | null = null;
    let gone = false;
    let spots = new Map<string, Spot>();
    /** Each route's outings in the list, which its path stands for: the list may not have the route itself. */
    let outings = new Map<string, string[]>();
    let front: string[] = [];
    let section: number | undefined;
    let sectionId: string | undefined;
    let overview: readonly Spot[] | undefined;
    let listed: readonly Spot[] = [];
    /** Each with the number its state goes by. */
    let dots: Array<Dot & { at: number }> = [];
    let dotted = '';
    /** The grouping with the numbers its states go by, and what of that the dots' source was last given. */
    let stamp = '';
    let given = '';
    /** What is in front has been said, or may have been, with no style to hear it. */
    let untold = false;
    /** How many numbers dots have been given, and those that a dot of an earlier grouping has left. */
    let numbered = 0;
    const spare: number[] = [];
    let dim = false;
    let turn = 0;
    /**
     * What the last name search found, as results and as paths (an outing that is all of its route with that route's path),
     * and the name and activities it is of. While more of it is coming, this only grows.
     */
    let results: string[] = [];
    let paths: string[] = [];
    let of = '';
    let whole = true;
    /** Its paths where that is many, to be shown by the lines' filter; and, where not, what `route-layer.ts` puts in front. */
    let many: string[] = [];
    let few: string[] = [];
    /** What each of the two sets of many is filtered to, how often that changed, and what the lines were given. */
    const sifted: [string[], string[]] = [[], []];
    const sifts = [0, 0];
    const sieved = ['', ''];
    /** The set of many that stands forward, the one whose layout is waited for, and the one that stood forward before. */
    let up: number | null = null;
    let laying: number | null = null;
    let last = 1;
    /** The set that stands forward is of another name than the one now found. */
    let outdated = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let emptying: ReturnType<typeof setTimeout> | undefined;
    /** What the map has been told that each of the two sets shows: routes by their ids, and dots by their numbers. */
    const held = [new Set<string>(), new Set<string>()];
    const heldWalkers = [new Set<string>(), new Set<string>()];
    const catalogue = () => !!view && view.source !== 'walkers';
    const walkers = () => !!map.getSource(WALKERS);
    let focused = false;
    let walkerStamp = '';
    let appliedWalkers = '';
    let rows: Spot[] = [];
    const heldDots = [new Set<number>(), new Set<number>()];
    /** Whether the lines have the widths of the photograph. */
    let aerial = false;
    let heating = false;
    const widthsNow = () => (view?.heat ? (aerial ? WARM_PHOTO : WARM_LAND) : aerial ? PHOTO : LAND);
    let going: ReturnType<typeof setTimeout> | undefined;
    let withheld = false;
    const protocol = routeProtocol(async () => {
        const allowed = await may();
        if (!allowed) withheld = true;
        return allowed && catalogue() && !gone;
    });
    const published = routeTiles({
        map,
        source: SOURCE,
        may,
        wanted: () => catalogue() && !gone,
        found() {
            // A search admitted after a walk can fill in tiles we withheld even if the address is unchanged.
            if (withheld && drawn() && catalogue()) {
                const source = map.getSource<VectorTileSource>(SOURCE)!;
                if (source.serialize().tiles?.[0] === about()!.tiles) source.setTiles([about()!.tiles]);
            }
            withheld = false;
            offer();
            render();
        },
        lost() {
            pointing.release();
            erase();
            changed(true);
            offer();
        },
    });
    const { about } = published;

    const duration = () => (reducedMotion() ? 0 : FADE_MS);
    const drawn = () => !!map.getSource(SOURCE);
    const isFar = () => map.getZoom() <= farZoom(scaleWidth, map.getCenter().lat);
    // Only distance hides the paths. A selection leaves its neighbours available.
    let linesHidden = isFar();
    /** A preview hides the area's dots, as does a distant view with no name searched. */
    const hidden = () => focused || (linesHidden && !view?.named);
    /** The area's dots are fading out: they stay as they are until they have gone. */
    let fading: ReturnType<typeof setTimeout> | undefined;
    /** The lines are fading out: once clear, they are not to be visible either. */
    let unseen: ReturnType<typeof setTimeout> | undefined;
    /** MapLibre asks for the tiles of a layer that is only clear, and for none of a source with no layer visible. */
    const visibility = () => (linesHidden ? 'none' : 'visible');
    /** A preview or a list to choose from is on show: the button does not stand over it. */
    let hushed = false;
    /** The lines have come back to view and not all their tiles have: no path is drawn yet. */
    let awaited = false;
    /** Their strength waits for them too, so that they fade in and do not turn up tile by tile. */
    let holding: ReturnType<typeof setTimeout> | undefined;
    const lineAt = (value: number) => (linesHidden || holding !== undefined ? 0 : value);
    /** The sets in front hold what is looked at, pointed at or found by name: those keep their dots. */
    const dotAt = (set: string, value: number) => (set === SOURCE && hidden() ? 0 : value);
    /** Whether the tiles have this route's path as the map stands, there or on its way. An outing is not in them. */
    const has = (id: string) =>
        !!view &&
        !linesHidden &&
        (spots.get(id)?.walker
            ? walkers()
            : !!about() && drawn() && map.getZoom() >= about()!.minzoom && spots.get(id)?.kind !== 'outing');
    /** Each with its route's path besides, for an outing that is all of that route. */
    const withPaths = (ids: readonly string[]) =>
        ids.flatMap((id) => {
            const { route, covers } = spots.get(id) ?? {};
            return route && covers ? [id, route] : [id];
        });
    /** Whether that path is drawn now. */
    const shows = (id: string) => (!awaited || !!spots.get(id)?.walker) && has(id);
    /** Whether `[west, south, east, north]` is too small on the screen to be seen as a line. */
    function tiny(bounds: number[]): boolean {
        const [west, south, east, north] = bounds as [number, number, number, number];
        const low = map.project([west, south]);
        const high = map.project([east, north]);
        return Math.max(Math.abs(high.x - low.x), Math.abs(high.y - low.y)) < SMALL_PX;
    }
    const activitiesFilter = () => ['in', ['get', 'activity'], ['literal', [...(view?.activities ?? [])]]];
    const chosenActivities = () => {
        const activities = activitiesFilter();
        if (!view?.matches) return activities as unknown as boolean;
        const ids = withPaths(view.matches);
        return (ids.length
            ? ['all', activities, ['in', ['get', 'route'], ['literal', ids]]]
            : ['literal', false]) as unknown as boolean;
    };
    /** This set holds its own complete batch of results. Applying the previous row filter to it
     * would exclude the newest page, or blink out results as the map moves. */
    const namedFilter = (at: number) =>
        (sifted[at]!.length
            ? ['all', activitiesFilter(), ['match', ['get', 'route'], sifted[at]!, true, false]]
            : ['literal', false]) as unknown as boolean;
    function dotData() {
        const found = sifted.map((ids) => new Set(ids));
        return {
            type: 'FeatureCollection' as const,
            features: dots.map(({ ids, lon, lat, at }) => ({
                type: 'Feature' as const,
                // What its state goes by.
                id: at,
                // Whether each set of many has it, also one that is fading out.
                properties: {
                    ids: ids.join(' '),
                    ...(ids.every((id) => spots.get(id)?.walker?.waiting) ? { waiting: true } : {}),
                    many0: ids.some((id) => found[0]!.has(id)),
                    many1: ids.some((id) => found[1]!.has(id)),
                },
                geometry: { type: 'Point' as const, coordinates: [lon, lat] },
            })),
        };
    }
    const color = (name: string) => getComputedStyle(map.getContainer()).getPropertyValue(name).trim();

    /** The layer ours go under: the first of the base map's names, else the end of the base map. */
    function anchor(): string | undefined {
        if (map.getLayer('heat-visits')) return 'heat-visits';
        const order: string[] = map.getLayersOrder?.() ?? [];
        const end = order.indexOf(BASE_END);
        const base = order.slice(0, end < 0 ? order.length : end).filter((id) => !OURS.includes(id));
        let at = base.length;
        while (at > 0 && map.getLayer(base[at - 1]!)?.type === 'symbol') at--;
        return base[at] ?? (end < 0 ? undefined : BASE_END);
    }

    /** A strength of a layer that is there. One that stands so is left: a style that is touched draws a new frame. */
    function paint(layer: string, property: Parameters<Map_['setPaintProperty']>[1], value: number) {
        if (map.getLayer(layer) && map.getPaintProperty(layer, property) !== value)
            map.setPaintProperty(layer, property, value);
    }

    /** A set's lines and dot. The lines of a view that is gone only ever fade out. */
    function opacity(set: string, value: number) {
        if (view || !value) for (const layer of linesOf(set)) paint(layer, 'line-layer-opacity', lineAt(value));
        if (walkers())
            for (const layer of linesOf(walkerSet(set))) paint(layer, 'line-layer-opacity', linesHidden ? 0 : value);
        for (const property of ['circle-opacity', 'circle-stroke-opacity'] as const)
            paint(dotOf(set), property, dotAt(set, value));
    }

    /** Has the lines be there, or not at all, as far out as the map stands. */
    function reveal() {
        for (const layer of SETS.flatMap(strokes))
            if (map.getLayer(layer) && map.getLayoutProperty(layer, 'visibility') !== visibility())
                map.setLayoutProperty(layer, 'visibility', visibility());
    }
    const unshown = () => map.getLayoutProperty(SOURCE, 'visibility') === 'none';

    /** Has the lines be there again, at full strength once their tiles are: those are asked for only from here. */
    function appear() {
        stopAwaiting();
        awaited = true;
        holding = setTimeout(() => {
            holding = undefined;
            weigh();
        }, TILES_MS);
        map.on('render', arrived);
        reveal();
    }
    /** A frame is drawn: whether all the tiles in sight are in it. */
    function arrived() {
        if (!drawn() || !map.isSourceLoaded(SOURCE)) return;
        stopAwaiting();
        weigh();
        // The paths are drawn: the chosen one's own line and a name search's dots may give way to them.
        changed(!map.isMoving());
    }
    function stopAwaiting() {
        clearTimeout(holding);
        holding = undefined;
        awaited = false;
        map.off('render', arrived);
    }

    // How the others step back and how the ones in front come forward is said here and nowhere else.
    const others = (back: boolean) => (back ? (aerial ? AERIAL_DIM : DIM) : 1);
    /** All the paths and dots step back, or come back. */
    function stepBack(back: boolean) {
        opacity(SOURCE, others(back));
        tone();
    }
    /** Tells the map what differs between what a set of a source showed and what it shows now. */
    function say<Id extends string | number>(
        source: { source: string; sourceLayer?: string },
        at: number,
        was: Set<Id>,
        now: Set<Id>,
    ) {
        for (const id of was)
            if (!now.has(id)) map.setFeatureState({ ...source, id }, { [`front${at}`]: false, [`part${at}`]: null });
        for (const id of now) if (!was.has(id)) map.setFeatureState({ ...source, id }, { [`front${at}`]: true });
        was.clear();
        for (const id of now) was.add(id);
    }
    /** Has the set of this number show the routes in front, and their dots. */
    function mark(at: number) {
        untold = !map.getSource('position-ring');
        const ids = new Set(front);
        if (drawn()) {
            const source = { source: SOURCE, sourceLayer: SOURCE_LAYER };
            say(source, at, held[at]!, ids);
            // All sections share a promoted route id. A separate state restricts the lifted section
            // without asking a worker to lay out any of the tiles again.
            if (sectionId && ids.has(sectionId))
                map.setFeatureState({ ...source, id: sectionId }, { [`part${at}`]: section ?? null });
        }
        if (walkers())
            say({ source: WALKERS }, at, heldWalkers[at]!, new Set(front.filter((id) => spots.get(id)?.walker)));
        if (!map.getSource(DOTS)) return;
        const lit = dots.filter((dot) => dot.ids.some((id) => ids.has(id))).map((dot) => dot.at);
        say({ source: DOTS }, at, heldDots[at]!, new Set(lit));
    }
    /**
     * Numbers the dots of a new grouping: one of the same routes keeps its number. The map keeps an entry for every id it was
     * ever told a state of, also after the state is removed, so a number that a dot leaves is given to a later one; not to
     * one of the same grouping, which the tile still on the screen would light in its place.
     */
    function number(next: Dot[]) {
        const had = new Map(dots.map(({ ids, at }) => [ids.join(' '), at]));
        dots = next.map((dot) => {
            const key = dot.ids.join(' ');
            const at = had.get(key) ?? spare.pop() ?? numbered++;
            had.delete(key);
            return { ...dot, at };
        });
        for (const at of had.values()) spare.push(at);
    }
    /** A style made again has our sources and layers, but no state of any feature. */
    function forgotten() {
        const without = (at: number, source: string, sourceLayer: string | undefined, id?: string | number) =>
            id !== undefined &&
            !!map.getSource(source) &&
            !map.getFeatureState({ source, sourceLayer, id })?.[`front${at}`];
        return [0, 1].some(
            (at) =>
                without(at, SOURCE, SOURCE_LAYER, held[at]!.values().next().value) ||
                without(at, WALKERS, undefined, heldWalkers[at]!.values().next().value) ||
                without(at, DOTS, undefined, heldDots[at]!.values().next().value),
        );
    }

    /** Another set is in front: the one that had it fades out, and the other is given the new ones and fades in. */
    function comeForward() {
        opacity(FRONTS[turn]!, 0);
        if (!front.length) return;
        turn = 1 - turn;
        mark(turn);
        opacity(FRONTS[turn]!, 1);
    }
    /** How strong a set stands as it is put on the map. */
    const standing = (at: number) => (at === turn && front.length ? 1 : 0);
    /** The many found by name stand where nothing else is in front of the others, in the set that is laid out. */
    const namedStands = (at: number) => (many.length && !front.length && at === up ? 1 : 0);
    function weighNamed() {
        for (const [at, set] of NAMEDS.entries()) opacity(set, namedStands(at));
    }
    /** Every set's strength, as things are now. */
    function weigh() {
        opacity(SOURCE, others(dim));
        weighNamed();
        for (const [at, set] of FRONTS.entries()) opacity(set, standing(at));
    }

    const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, at) => id === b[at]);
    /** Gives each set of many its filter where it lacks it. It holds thousands of ids, so it is not read back. */
    function sieve() {
        for (const [at, set] of NAMEDS.entries()) {
            const key = `${sifts[at]} ${view?.activities.join()}`;
            if (sieved[at] === key || (!map.getLayer(set) && !walkers())) continue;
            sieved[at] = key;
            for (const layer of strokes(set))
                if (map.getLayer(layer)) map.setFilter(layer, namedFilter(at), { validate: false });
        }
    }
    /** Has this set of many show these from now, and says whether that is another lot than before. */
    function sift(at: number, ids: string[]): boolean {
        if (same(ids, sifted[at]!)) return false;
        sifted[at] = ids;
        sifts[at]!++;
        sieve();
        redot();
        return true;
    }
    /** The sets of many that are neither shown nor on their way are emptied once they have faded. */
    function emptyLater() {
        clearTimeout(emptying);
        emptying = setTimeout(() => {
            for (const at of [0, 1]) if (at !== up && at !== laying) sift(at, []);
        }, duration());
    }
    function stopLaying() {
        clearTimeout(limit);
        limit = undefined;
        map.off('render', rendered);
        laying = null;
    }
    /** The set that stands forward is let go, and does not come back. */
    function letGo() {
        if (up === null) return;
        last = up;
        up = null;
        outdated = false;
        emptyLater();
    }
    /**
     * Gives the many to a set of theirs: to the one that stands forward where they only add to it, else to the other, which
     * takes its place once laid out.
     */
    function lay() {
        // While more is coming, one layout is let finish before the next is asked for.
        if (!many.length || (laying !== null && !whole)) return;
        const next = new Set(many);
        const adds = up !== null && !outdated && sifted[up]!.every((id) => next.has(id));
        // Found again while they fade: the set that has them, laid out as it is, stands forward again.
        const again = up === null && laying === null && same(many, sifted[last]!);
        const at = adds ? up! : again ? last : 1 - (up ?? last);
        if (at === up && laying === null && same(many, sifted[at]!)) return;
        const changed = sift(at, many);
        const waited = laying === at;
        laying = at;
        // A layout is waited for only where one is asked for and can be seen.
        if ((!changed && !waited) || !drawn() || linesHidden || !map.getStyle()) return stand(false);
        if (limit !== undefined) return;
        limit = setTimeout(stand, TILES_MS, true);
        map.on('render', rendered);
    }
    function rendered() {
        if (drawn() && map.isSourceLoaded(SOURCE)) stand(true);
    }
    /** The set that was waited for takes its place; `later` where `route-layer.ts` is not in the middle of saying so. */
    function stand(later: boolean) {
        const at = laying;
        stopLaying();
        if (at === null) return;
        const turned = at !== up;
        if (turned) {
            last = up ?? last;
            up = at;
            few = [];
        }
        // The other set, where it was asked for and is not wanted any more, too.
        emptyLater();
        outdated = false;
        if (turned && later) {
            // What the set in front held for the few gives way in the same frame.
            changed(false);
            weighNamed();
        }
        // What has come meanwhile.
        lay();
    }

    /** What the dots' source is to be given: their grouping, their numbers, and which sets of many have them. */
    const stamped = () => `${dotted}#${dots.map(({ at }) => at).join()}#${sifts.join()}`;
    function redot() {
        stamp = stamped();
        const source = map.getSource<GeoJSONSource>(DOTS);
        if (!source || given === stamp) return;
        given = stamp;
        void source.setData(dotData());
    }

    /** A shared dot can stand for both a walker and a catalogue route. */
    const catalogueDots = () => dots.some(({ ids }) => ids.some((id) => !spots.get(id)?.walker));

    /** MapLibre names the sources that layers use, empty ones too: with no dot there is no source. */
    function removeDots() {
        for (const set of SETS) if (map.getLayer(dotOf(set))) map.removeLayer(dotOf(set));
        map.removeSource(DOTS);
    }

    /** One that waits for a reviewer has a colour of its own. The national tiles have none. */
    const tinted = (usual: string, waits: string) =>
        ['case', ['==', ['get', 'waiting'], true], waits, usual] as unknown as string;

    /** Nameless paths get a lighter stroke. They have no edge on the outdoor map. */
    function strength() {
        const named = view?.heat ? 0.6 : 0.9;
        const plain = (view?.heat ? 0.4 : 0.78) * (dim ? 0.3 / DIM : 1);
        return ['step', ['zoom'], ['case', NAMED, named, 0], 10, ['case', NAMED, named, plain]] as unknown as number;
    }
    function ink(walker: boolean, heat: boolean) {
        if (heat) return color('--heat-route');
        const usual = color('--found-route') || '#8a2f6b';
        const waits = walker && color('--waiting-route');
        return waits ? tinted(usual, waits) : usual;
    }
    function tone() {
        const value = strength();
        for (const id of linesOf(SOURCE))
            if (map.getLayer(id) && JSON.stringify(map.getPaintProperty(id, 'line-opacity')) !== JSON.stringify(value))
                map.setPaintProperty(id, 'line-opacity', value);
    }
    /** Different route sections in the same tile share the same feature state. */
    function lineOpacity(set: string, at: number | undefined, walker: boolean) {
        if (set === SOURCE) return walker ? (view?.heat ? 0.6 : 0.9) : strength();
        if (at === undefined) return 1;
        if (walker) return inFront(at, 1);
        const part = ['feature-state', `part${at}`];
        const here = ['any', ['==', part, null], ['==', ['get', 'part'], part]];
        return inFront(at, ['case', here, 1, 0] as unknown as number);
    }
    function addLines(set: string, [casing, line]: number[], value: number, at?: number, walker = false) {
        const name = walker ? walkerSet(set) : set;
        const edge = color('--ring') || '#fff';
        const waits = walker && color('--waiting-ring');
        for (const [layer, stroke, width] of [
            [`${name}-casing`, waits ? tinted(edge, waits) : edge, casing!],
            [name, ink(walker, set === SOURCE && !!view?.heat), line!],
        ] as const) {
            map.addLayer(
                {
                    id: layer,
                    type: 'line',
                    source: walker ? WALKERS : SOURCE,
                    ...(walker ? {} : { 'source-layer': SOURCE_LAYER }),
                    // The same for the sets that states drive, so the map lays the tiles out once for them.
                    filter: NAMEDS.includes(set) ? namedFilter(NAMEDS.indexOf(set)) : chosenActivities(),
                    layout: { 'line-join': 'round', 'line-cap': 'round', visibility: visibility() },
                    paint: {
                        'line-opacity': lineOpacity(set, at, walker),
                        'line-color': stroke,
                        'line-width': width,
                        'line-layer-opacity': 0,
                        'line-layer-opacity-transition': { duration: duration() },
                    },
                },
                anchor(),
            );
            map.setPaintProperty(layer, 'line-layer-opacity', lineAt(value));
        }
    }

    function addDot(set: string, [radius, casing]: number[], value: number, at?: number) {
        const fades = { duration: duration() };
        map.addLayer(
            {
                id: dotOf(set),
                type: 'circle',
                source: DOTS,
                ...(NAMEDS.includes(set)
                    ? { filter: ['==', ['get', `many${NAMEDS.indexOf(set)}`], true] as unknown as boolean }
                    : {}),
                paint: {
                    'circle-color': tinted(color('--found-route') || '#8a2f6b', color('--waiting-route') || '#ffbf5c'),
                    'circle-radius': at === undefined ? radius! : inFront(at, radius!),
                    'circle-stroke-color': tinted(color('--ring') || '#fff', color('--waiting-ring') || '#102c24'),
                    'circle-stroke-width': at === undefined ? casing! : inFront(at, casing!),
                    'circle-opacity': 0,
                    'circle-stroke-opacity': 0,
                    'circle-opacity-transition': fades,
                    'circle-stroke-opacity-transition': fades,
                },
            },
            anchor(),
        );
        if (walkers())
            for (const layer of linesOf(walkerSet(set))) paint(layer, 'line-layer-opacity', linesHidden ? 0 : value);
        for (const property of ['circle-opacity', 'circle-stroke-opacity'] as const)
            map.setPaintProperty(dotOf(set), property, dotAt(set, value));
    }

    /** Ours in their order, together under the names: where one was just added, or a new base map lies over them. */
    function arrange() {
        const order: string[] = map.getLayersOrder?.() ?? [];
        const before = anchor();
        const there = OURS.filter((id) => map.getLayer(id));
        const end = before ? order.indexOf(before) : order.length;
        if (order.slice(end - there.length, end).join() !== there.join())
            for (const id of there) map.moveLayer(id, before);
    }

    /** Use the current public overview, and let the list add outings and the person's pending routes. */
    function index() {
        filtered = null;
        const extra = overview ? listed.filter((s) => !s.walker || s.walker.waiting) : listed;
        spots = new Map([...extra, ...(overview ?? [])].map((spot) => [spot.id, spot]));
        updateWalkers();
        outings = new Map();
        for (const { id, route } of listed) if (route) outings.set(route, [...(outings.get(route) ?? []), id]);
    }
    /** Draw the activities currently visible. */
    function updateWalkers() {
        rows =
            view && view.source !== 'catalogue'
                ? [...spots.values()].filter((s) => s.walker && view!.activities.includes(s.walker.activity))
                : [];
        walkerStamp = rows.map((s) => s.id + '/' + s.walker!.revision + (s.walker!.waiting ? '*' : '')).join();
        if (map.getSource('position-ring')) drawWalkers();
        offer();
    }

    /** Reuse the catalogue's strokes and feature states. Hover never retessellates a line. */
    function drawWalkers() {
        const source = map.getSource<GeoJSONSource>(WALKERS);
        if (!rows.length) {
            if (source) {
                for (const id of SETS.flatMap((set) => linesOf(walkerSet(set))))
                    if (map.getLayer(id)) map.removeLayer(id);
                map.removeSource(WALKERS);
            }
            return;
        }
        if (source && appliedWalkers === walkerStamp) return;
        appliedWalkers = walkerStamp;
        const data = {
            type: 'FeatureCollection' as const,
            features: rows.map(({ id, name, walker }) => ({
                type: 'Feature' as const,
                properties: { route: id, name, activity: walker!.activity, ...(walker!.waiting && { waiting: true }) },
                geometry: { type: 'LineString' as const, coordinates: walker!.line },
            })),
        };
        if (source) {
            void source.setData(data);
            return;
        }
        map.addSource(WALKERS, { type: 'geojson', promoteId: 'route', data });
        for (const set of heldWalkers) set.clear();
        addLines(SOURCE, widthsNow(), others(dim), undefined, true);
        for (const [at, set] of NAMEDS.entries()) addLines(set, WIDE, namedStands(at), undefined, true);
        for (const [at, set] of FRONTS.entries()) addLines(set, WIDE, standing(at), at, true);
        if (front.length) mark(turn);
        arrange();
    }

    /** The lines are from the address of now, and of the activities of the view. */
    function current() {
        const source = map.getSource<VectorTileSource>(SOURCE)!;
        if (source.serialize().tiles?.[0] !== about()!.tiles) {
            published.forgetLost();
            source.setTiles([about()!.tiles]);
        }
    }

    function filterPaths() {
        // styledata and idle arrive on every change of strength. A filter can hold thousands of rows.
        if (filtered !== view) {
            filtered = view;
            const filter = chosenActivities();
            const said = JSON.stringify(filter);
            for (const layer of [SOURCE, ...FRONTS].flatMap(strokes))
                if (map.getLayer(layer) && JSON.stringify(map.getFilter(layer)) !== said) map.setFilter(layer, filter);
        }
        sieve();
    }

    /**
     * Makes what of ours is on the style as things are now: gone where there is no view, or no dot to draw; else from this
     * address, of these activities, with these dots, under the names, as wide as this base map asks for, as strong as it is
     * to be, and with its states. A style that is back after the graphics context was away has it all as it stood when that
     * went. Nothing is touched that stands so.
     */
    function dress() {
        // A view that is gone keeps its lines only while they fade.
        if (drawn() && (!about() || (!catalogue() && going === undefined))) erase();
        if (map.getSource(DOTS)) {
            if (!dots.length) removeDots();
            else if (given !== stamp) {
                given = stamp;
                untold = true;
                void map.getSource<GeoJSONSource>(DOTS)!.setData(dotData());
            }
        }
        if (view && drawn()) current();
        if (view && (drawn() || walkers())) filterPaths();
        if ((drawn() || walkers()) && (aerial !== !!map.getLayer('imagery') || heating !== !!view?.heat)) {
            aerial = !!map.getLayer('imagery');
            heating = !!view?.heat;
            const [casing, line] = widthsNow();
            for (const id of [SOURCE, WALKERS])
                if (map.getLayer(id)) {
                    map.setPaintProperty(`${id}-casing`, 'line-width', casing);
                    map.setPaintProperty(id, 'line-width', line);
                    map.setPaintProperty(id, 'line-color', ink(id === WALKERS, heating));
                    if (id === WALKERS)
                        for (const stroke of linesOf(id))
                            map.setPaintProperty(stroke, 'line-opacity', heating ? 0.6 : 0.9);
                }
            tone();
        }
        arrange();
        // The map may have gone out or come in while there was no style.
        if (view && !linesHidden && drawn() && unshown()) appear();
        else if (
            (linesHidden && (drawn() || walkers()) && unseen === undefined) ||
            (!linesHidden && walkers() && map.getLayoutProperty(WALKERS, 'visibility') === 'none')
        )
            reveal();
        weigh();
        if (forgotten()) {
            for (const set of [...held, ...heldWalkers, ...heldDots]) set.clear();
            untold = true;
        }
        // Only where it may not stand: with many in front it is much to reckon at every `idle`.
        if (untold && front.length) mark(turn);
    }

    /** Makes what is on the map match things as they are: puts what is missing on the style that is on, and `dress`es it. */
    function render() {
        // The base map puts its own on first, on every style; before that there is nothing to draw on.
        if (!map.getSource('position-ring')) return;
        if (dots.length && !map.getSource(DOTS)) {
            map.addSource(DOTS, {
                type: 'geojson',
                data: dotData(),
                ...(catalogueDots() ? { attribution: mapCredit(words.processed) } : {}),
            });
            given = stamp;
            untold = true;
            for (const set of heldDots) set.clear();
            addDot(SOURCE, DOT, others(dim));
            for (const [at, set] of NAMEDS.entries()) addDot(set, DOT_FRONT, namedStands(at));
            for (const [at, set] of FRONTS.entries()) addDot(set, DOT_FRONT, standing(at), at);
        }
        drawWalkers();
        const added = catalogue() && !!about() && !drawn();
        if (added) {
            const { tiles, minzoom, maxzoom } = about()!;
            map.setTransformRequest?.(protocol.transform);
            map.addSource(SOURCE, {
                type: 'vector',
                tiles: [tiles],
                minzoom,
                maxzoom,
                promoteId: 'route',
                attribution: mapCredit(words.processed),
            });
            for (const set of held) set.clear();
            untold = true;
            aerial = false;
            addLines(SOURCE, widthsNow(), others(dim));
            for (const [at, set] of NAMEDS.entries()) {
                addLines(set, WIDE, namedStands(at));
                sieved[at] = `${sifts[at]} ${view!.activities.join()}`;
            }
            for (const [at, set] of FRONTS.entries()) addLines(set, WIDE, standing(at), at);
        }
        dress();
        if (added) changed(true);
    }

    /** Takes the paths off; the dots stay. */
    function erase() {
        published.forgetLost();
        stopAwaiting();
        // Nothing is left to take off a map that is gone.
        if (!map.getStyle() || !drawn()) return;
        for (const id of SETS.flatMap(linesOf)) if (map.getLayer(id)) map.removeLayer(id);
        map.removeSource(SOURCE);
        map.setTransformRequest?.(null);
        if (laying !== null) stand(false);
    }

    /** "Zoom in to see the routes", at the top of the map: there while the paths would be drawn but for the distance. */
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'route-zoom comes from-above';
    button.dataset.testid = 'route-zoom-in';
    button.textContent = words.zoomIn;

    function offer() {
        const on =
            !focused &&
            linesHidden &&
            !hushed &&
            !!view &&
            !view.quiet &&
            (rows.length > 0 || (catalogue() && !!about())) &&
            !gone;
        // Put on the map when it is first wanted, which eases it in (`motion.css`); after that it stays, and `inert` takes it
        // out. In the terrain, where there is one: that has its new layout from the first frame, while the map's own element
        // reaches over the old room and the new until the panel has slid (`components/map/stage.ts`).
        if (on && !button.isConnected)
            (map.getContainer().closest('.map-terrain') ?? map.getContainer()).append(button);
        if (!on && document.activeElement === button) map.getCanvas?.()?.focus?.({ preventScroll: true });
        button.toggleAttribute('inert', !on);
    }

    /** In about the middle, to where the paths show and the server has tiles. */
    button.addEventListener('click', () => {
        const zoom = Math.max(farZoom(scaleWidth, map.getCenter().lat) + 0.01, about()?.minzoom ?? 0);
        // The button goes: the focus goes to the map, whose keys zoom too.
        map.getCanvas?.()?.focus?.({ preventScroll: true });
        // The next fix of a map that follows the position would stop the move half way, still too far out.
        unfollow();
        // A press that looks somewhere new (`live-map.ts`), and the person's move (`route-layer.ts`).
        map.easeTo({ zoom, duration: reducedMotion() ? 0 : ZOOM_MS }, { looks: true });
    });

    /** Recheck the catalogue after a camera change or a switch between the list and the preview. */
    function syncVisibility() {
        const next = isFar();
        if (next === linesHidden) return;
        linesHidden = next;
        clearTimeout(fading);
        fading = undefined;
        if (linesHidden) {
            pointing.release();
            stopAwaiting();
        }
        clearTimeout(unseen);
        unseen = undefined;
        // Before the strengths are said, which wait for the tiles; of a view that is gone, nothing is asked.
        if (!linesHidden && view && drawn()) appear();
        else if (!linesHidden && walkers()) reveal();
        if (linesHidden && laying !== null) stand(false);
        weigh();
        if (linesHidden && duration())
            unseen = setTimeout(() => {
                unseen = undefined;
                reveal();
            }, duration());
        else if (linesHidden) reveal();
        if (!focused && hidden())
            fading = setTimeout(() => {
                fading = undefined;
                if (!map.isMoving()) changed(true);
            }, duration());
        // At once for the lines, and the chosen one's own takes its path's place. The dots wait for the fade above, and for
        // the map to stop: a map that has, says so to the layer after this.
        changed(false);
        offer();
    }

    /** What of ours can be hit: nothing that is out of sight. */
    const hittable = () =>
        [
            !!view && !linesHidden && holding === undefined && SOURCE,
            !!view && !linesHidden && WALKERS,
            !hidden() && dotOf(SOURCE),
        ].filter((id): id is string => !!id && !!map.getLayer(id));
    // Before `syncVisibility` below: at the end of a move the map looks what is under the pointer first.
    const pointing = pathPointing({
        map,
        words,
        spots: () => spots,
        outings: () => outings,
        marked: () => drawn() || walkers() || !!map.getSource(DOTS),
        picker,
        layers: hittable,
        press,
        near,
        taken,
    });
    map.on('zoom', syncVisibility);
    // A move to the north or the south changes the scale at the same zoom.
    map.on('moveend', syncVisibility);

    return {
        /** Puts the paths on the map as `next` says, or takes them off it: with `null` nothing is asked for any more. */
        set(next: PathsView | null) {
            const had = view;
            view = next && { ...next, activities: [...next.activities] };
            updateWalkers();
            // The map may have come nearer while the view was gone.
            if (view && !linesHidden && drawn() && unshown()) appear();
            // From afar the dots are there for a name search only.
            if (view) stepBack(dim);
            if (!view) {
                published.stopAsking();
                // Said twice, "nothing" leaves the removal that is under way alone. Before what is under the pointer is let
                // go, which may have the dots gathered anew: by then the lines are on their way out. A wait for their tiles
                // goes on until they are off, for a view that is back before that.
                if (had && drawn()) {
                    for (const layer of SETS.flatMap(linesOf)) paint(layer, 'line-layer-opacity', 0);
                    going = setTimeout(() => {
                        going = undefined;
                        erase();
                        changed(true);
                    }, duration());
                }
                pointing.release();
                published.forgetLost();
                return;
            }
            clearTimeout(going);
            going = undefined;
            if (!catalogue()) {
                published.stopAsking();
                if (drawn()) erase();
                return render();
            }
            if (!about()) {
                render();
                return published.askAfresh();
            }
            // Put on again: there may have been a publication meanwhile.
            if (!had || had.source === 'walkers') published.askAfresh();
            render();
        },

        /** The preview draws its own markers, with other paths still available behind it. */
        focus(on: boolean) {
            if (focused === on) return;
            focused = on;
            if (on) {
                pointing.release();
                clearTimeout(fading);
                fading = undefined;
            }
            syncVisibility();
            offer();
            weigh();
        },

        /** The routes of the list: their names, facts and extents. */
        know(next: ReadonlyArray<Spot>) {
            listed = next;
            index();
        },

        /** All approved walkers' routes have one short-lived answer, independent of the current search area. */
        walkers(next: readonly Spot[]) {
            overview = next;
            index();
        },

        /**
         * What a name search found, of the name and activities `name`, and whether that is all of it: rows come in pieces.
         * Where it is many, it stands forward by itself whenever `front` is given nothing, once it is laid out.
         */
        found(ids: readonly string[], name = '', all = true) {
            const more = !all && name === of;
            const union = (had: string[], now: readonly string[]) => [...new Set(more ? [...had, ...now] : now)];
            results = union(results, ids);
            paths = union(paths, withPaths(ids));
            if (name !== of && up !== null) outdated = true;
            of = name;
            whole = all;
            if (results.length < MANY) {
                many = [];
                few = results;
                stopLaying();
                letGo();
                emptyLater();
                return;
            }
            many = paths;
            lay();
        },

        /** What `front` is to be given for what is found, while the many do not stand forward by themselves. */
        held: (): readonly string[] => few,

        /**
         * Brings `ids` in front, an outing that is all of its route with that route's path. The others are faded where there are
         * paths to fade, or where `quiet` asks for it whatever there is; says whether they are.
         */
        front(ids: readonly string[], quiet: boolean, selected?: { id: string; part?: number }): boolean {
            const faded = quiet || (!!view && (drawn() || walkers()) && ids.length > 0);
            if (faded !== dim) {
                dim = faded;
                stepBack(dim);
            }
            // Once something else is in front of them, the routes of another name do not come back.
            if (ids.length && outdated) letGo();
            const all = withPaths(ids);
            if (all.join() !== front.join() || selected?.part !== section || selected?.id !== sectionId) {
                section = selected?.part;
                sectionId = selected?.id;
                front = all;
                comeForward();
            }
            weighNamed();
            return dim;
        },

        hidden,

        /** A withdrawn overview cannot keep a dot from an older search. */
        contains: (id: string) => spots.has(id),

        /** No overview path can stand for the selected route here. */
        linesHidden: () => linesHidden,

        tiny,

        /** Keeps the button to come in off the map, while something else is on show. */
        hush(on: boolean) {
            hushed = on;
            offer();
        },

        /**
         * Whether the route needs a dot: it has no path here, or one too small to see as a path. While paths are on their
         * way a name search's dots stay until they are drawn; an area search gets none that would only go again.
         */
        small(id: string): boolean {
            const bounds = (view?.named ? shows(id) : has(id)) ? spots.get(id)?.bounds : undefined;
            return !bounds || tiny(bounds);
        },

        /** The dots as they are to stand now. */
        dots(next: Dot[]) {
            if (fading !== undefined) return;
            const key = next.map(({ ids, lon, lat }) => `${ids.join(' ')}@${lon},${lat}`).join();
            if (key === dotted) return;
            dotted = key;
            number(next);
            stamp = stamped();
            const source = map.getSource<GeoJSONSource>(DOTS);
            if (!source) return render();
            if (!next.length) return removeDots();
            if (!!source.attribution !== catalogueDots()) {
                removeDots();
                return render();
            }
            given = stamp;
            void source.setData(dotData());
            if (front.length) mark(turn);
        },

        render,

        /** What a new base map has upset, set right at once: for every change of the style, so it does no more than that. */
        tidy() {
            if (map.getSource('position-ring')) dress();
        },

        /** A search has passed the gate: the address is asked for again, while there are to be paths. */
        recheck() {
            if (catalogue()) published.ask();
        },

        /** What the tiles call a route that was under the pointer or pressed. */
        nameOf: pointing.nameOf,

        dispose() {
            gone = true;
            view = null;
            clearTimeout(going);
            clearTimeout(fading);
            clearTimeout(unseen);
            stopLaying();
            clearTimeout(emptying);
            button.remove();
            map.off('zoom', syncVisibility);
            map.off('moveend', syncVisibility);
            protocol.dispose();
            published.dispose();
            stopAwaiting();
            pointing.dispose();
            rows = [];
            offStyle(map, () => {
                drawWalkers();
                erase();
                if (map.getSource(DOTS)) removeDots();
            });
        },
    };
}
