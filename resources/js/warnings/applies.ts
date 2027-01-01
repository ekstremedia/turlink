// What applies where: the warned areas a place is in and what is warned there today, and the areas a route's line runs into
// and what is warned there on the days the warnings are for. Worked out on the device, so that our server is never told a
// place or a route.
import { inside } from '../map/coverage';
import type { Shown, ShownAreas, ShownAvalanche } from './client';
import {
    coversDay,
    dayDate,
    levelsOn,
    tellsNone,
    warningsOn,
    type AreaWarning,
    type Hazard,
    type Outline,
    type Region,
    type Shapes,
    type Source,
    type WeatherWarning,
} from './model';

/** Inside the outer ring of one of the area's polygons, and in none of that polygon's holes. */
export function within(area: Pick<Outline, 'geometry'>, lon: number, lat: number): boolean {
    return area.geometry.coordinates.some(
        ([outer, ...holes]) => !!outer && inside(lon, lat, outer) && !holes.some((hole) => inside(lon, lat, hole)),
    );
}

/** The region `[lon, lat]` lies in, or `undefined` for none. */
export function regionAt(shapes: Shapes, lon: number, lat: number): Region | undefined {
    return shapes.features.find((region) => within(region, lon, lat));
}

/**
 * Whether a warning is one to put a sign up for: avalanche from level 3, for levels 1 and 2 are most of the winter and the
 * sign would always be on; every other kind from its first level, and a weather warning of a colour nobody here knows too.
 * This is the rule of the sign, and of how loud the strip in a route's preview is: every warning at the place is listed.
 */
export const counts = (kind: Source, level: number) =>
    kind === 'avalanche' ? level >= 3 : kind === 'weather' || level >= 1;

/** One warning that holds at a place today. */
export interface Warned {
    kind: Source;
    level: number;
    /** The region's number for avalanche, else the warning's id. */
    id: number | string;
    /** The region's name, or the warning's area in the source's Norwegian words. */
    name: string;
    /** It has no area on the map, so it is told wherever one looks. */
    everywhere: boolean;
}

/**
 * The avalanche warning at `[lon, lat]` on the day Norway has at `now`, from level 1. An empty list is that nothing is warned
 * there: no region, or level 0 (not assessed, as every region is all summer). `null` is that it cannot be told (no list, no
 * areas, no forecast for today, or none for the region), which is never the same as nothing warned.
 */
function avalancheAt(shown: ShownAvalanche, lon: number, lat: number, now: number): Warned[] | null {
    if (shown.state === 'unavailable' || !shown.shapes) return null;
    const levels = levelsOn(shown.days, dayDate(0, now), now);
    if (!levels) return null;
    const region = regionAt(shown.shapes, lon, lat);
    if (!region) return [];
    const level = levels[String(region.id)];
    if (level === undefined) return null;
    if (level < 1) return [];
    return [{ kind: 'avalanche', level, id: region.id, name: region.properties.name, everywhere: false }];
}

/** A warning with an area of its own: a flood, landslide or weather warning. */
type OfArea = AreaWarning | WeatherWarning;

/**
 * The flood, landslide or weather warnings at `[lon, lat]` on that day. One with no area applies everywhere: too much is
 * safer than too little. `null` where it cannot be told. While areas are on their way, a warning with none yet, or whose
 * held one does not reach the place, is left out, and where no other is there it cannot be told either.
 */
function areasAt(
    kind: Hazard | 'weather',
    shown: ShownAreas<OfArea>,
    lon: number,
    lat: number,
    now: number,
): Warned[] | null {
    if (shown.state === 'unavailable') return null;
    const here = warningsOn(shown.warnings, dayDate(0, now), now).flatMap(({ id, level, area }) => {
        const shape = shown.shapes?.features.find((feature) => feature.id === id);
        if (shape ? !within(shape, lon, lat) : shown.pending) return [];
        return [{ kind, level, id, name: area, everywhere: !shape }];
    });
    return shown.pending && !here.length ? null : here;
}

/**
 * What is warned at a place today, source by source: one that cannot be told says nothing of the others. MET's is empty
 * where it is not part of the site.
 */
export const warnedAt = (shown: Shown, lon: number, lat: number, now: number): Record<Source, Warned[] | null> => ({
    avalanche: avalancheAt(shown.avalanche, lon, lat, now),
    flood: areasAt('flood', shown.flood, lon, lat, now),
    landslide: areasAt('landslide', shown.landslide, lon, lat, now),
    weather: shown.weather ? areasAt('weather', shown.weather, lon, lat, now) : [],
});

/** A line of `[lon, lat]`. */
type Line = ReadonlyArray<readonly [number, number]>;
type Point = Line[number];
/** `[west, south, east, north]`. */
type Box = [number, number, number, number];

/**
 * How many segments of a line, and edges of an area's ring, are boxed together, so that what is far off is ruled out for
 * all of them at once.
 */
const RUN = 32;

function boxOf(points: Line): Box {
    const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [lon, lat] of points) {
        box[0] = Math.min(box[0], lon);
        box[1] = Math.min(box[1], lat);
        box[2] = Math.max(box[2], lon);
        box[3] = Math.max(box[3], lat);
    }
    return box;
}

const apart = (a: Box, b: Box) => a[0] > b[2] || a[2] < b[0] || a[1] > b[3] || a[3] < b[1];

/** Kept by the array, so that each is measured once: neither a line nor an area's ring is ever changed. */
const boxes = new WeakMap<Line, Box>();
const boxed = (points: Line) => boxes.get(points) ?? boxes.set(points, boxOf(points)).get(points)!;
/** A line, or a ring, in runs of `RUN` segments, each beginning where the one before it ends. */
const runsOfLines = new WeakMap<Line, Line[]>();
function runsOf(line: Line): Line[] {
    let runs = runsOfLines.get(line);
    if (!runs) {
        const count = Math.max(1, Math.ceil((line.length - 1) / RUN));
        runs = Array.from({ length: count }, (_, at) => line.slice(at * RUN, (at + 1) * RUN + 1));
        runsOfLines.set(line, runs);
    }
    return runs;
}

/** On which side of the line through `a` and `b` the point `p` lies: -1, 1, or 0 for on it. */
const side = (a: Point, b: Point, p: Point) => Math.sign((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]));

/**
 * Whether the segments `ab` and `cd` have a point in common, a touch too. Their bounds are compared as they stand, and
 * first: a box made for each pair of a long line and a large area is millions of arrays.
 */
const meet = (a: Point, b: Point, c: Point, d: Point) =>
    Math.max(a[0], b[0]) >= Math.min(c[0], d[0]) &&
    Math.min(a[0], b[0]) <= Math.max(c[0], d[0]) &&
    Math.max(a[1], b[1]) >= Math.min(c[1], d[1]) &&
    Math.min(a[1], b[1]) <= Math.max(c[1], d[1]) &&
    side(c, d, a) * side(c, d, b) <= 0 &&
    side(a, b, c) * side(a, b, d) <= 0;

/** Whether any segment of one run of a line, within `box`, meets any edge of one run of a ring. */
function runsMeet(run: Line, [west, south, east, north]: Box, edges: Line): boolean {
    for (let at = 1; at < edges.length; at++) {
        const from = edges[at - 1]!;
        const to = edges[at]!;
        // Most edges near a run are not near enough: one look spares all its segments.
        if ((from[0] < west && to[0] < west) || (from[0] > east && to[0] > east)) continue;
        if ((from[1] < south && to[1] < south) || (from[1] > north && to[1] > north)) continue;
        for (let i = 1; i < run.length; i++) {
            if (meet(run[i - 1]!, run[i]!, from, to)) return true;
        }
    }
    return false;
}

/** Whether one run of a line meets an edge of one polygon, its holes' too. */
function runMeets(run: Line, polygon: Line[]): boolean {
    const box = boxed(run);
    if (apart(box, boxed(polygon[0]!))) return false;
    for (const ring of polygon) {
        for (const edges of runsOf(ring)) {
            if (!apart(box, boxed(edges)) && runsMeet(run, box, edges)) return true;
        }
    }
    return false;
}

/** Whether a line is anywhere in one polygon, its edges included. */
function lineMeets(line: Line, polygon: Line[]): boolean {
    const [outer, ...holes] = polygon;
    if (!outer) return false;
    if (runsOf(line).some((run) => runMeets(run, polygon))) return true;
    // It meets no edge, so it is all in the polygon or all out of it: one of its points tells which.
    const [lon, lat] = line[0]!;
    return inside(lon, lat, outer) && !holes.some((hole) => inside(lon, lat, hole));
}

/** What has been worked out, by area and line: the clock's tick asks again and again. */
const found = new WeakMap<Outline['geometry'], WeakMap<Line, boolean>>();

/**
 * Whether any of `lines` runs into the area: between two of its points as much as at one, and a line that only touches the
 * edge does too, for too much is safer than too little.
 */
export function crosses({ geometry }: Pick<Outline, 'geometry'>, lines: readonly Line[]): boolean {
    let known = found.get(geometry);
    if (!known) found.set(geometry, (known = new WeakMap()));
    return lines.some((line) => {
        let hit = known.get(line);
        if (hit === undefined) {
            hit = line.length > 0 && geometry.coordinates.some((polygon) => lineMeets(line, polygon));
            known.set(line, hit);
        }
        return hit;
    });
}

/** One warning that a route's line runs into. */
export interface Crossing {
    kind: Source;
    /** The region's number for avalanche, else the warning's id. */
    id: number | string;
    /** The highest level of the days it is told for. */
    level: number;
    /** The region's name, or the warning's area in the source's Norwegian words. */
    name: string;
    /** It has no area on the map, so it is told of every route. */
    everywhere: boolean;
    /**
     * The days the warnings are for, on which it holds. An avalanche region has all three, each with its own level: 0 for not
     * assessed, `null` for unknown.
     */
    days: Array<{ date: string; level: number | null }>;
}

/** What one source says of a line: what it runs into, and the days it cannot be told of whether there is more. */
export interface SourceAlong {
    found: Crossing[];
    untold: string[];
}

function avalancheAlong(shown: ShownAvalanche, lines: readonly Line[], dates: string[], now: number): SourceAlong {
    if (shown.state === 'unavailable' || !shown.shapes) return { found: [], untold: dates };
    const levels = dates.map((date) => levelsOn(shown.days, date, now));
    const regions = shown.shapes.features.filter((region) => crosses(region, lines));
    const crossings = regions.flatMap((region): Crossing[] => {
        const days = dates.map((date, at) => ({ date, level: levels[at]?.[String(region.id)] ?? null }));
        const level = Math.max(0, ...days.map((day) => day.level ?? 0));
        if (!level) return [];
        const { id, properties } = region;
        return [{ kind: 'avalanche', id, level, name: properties.name, everywhere: false, days }];
    });
    const untold = dates.filter(
        (_, at) => !levels[at] || regions.some(({ id }) => levels[at]![String(id)] === undefined),
    );
    return { found: crossings, untold };
}

function areasAlong(
    kind: Hazard | 'weather',
    shown: ShownAreas<OfArea>,
    lines: readonly Line[],
    dates: string[],
    now: number,
): SourceAlong {
    if (shown.state === 'unavailable') return { found: [], untold: dates };
    /** Warnings not found crossed while areas are on their way: whether the line runs into one cannot be told yet. */
    const waiting: OfArea[] = [];
    const crossings = shown.warnings.flatMap((warning): Crossing[] => {
        const { id, level, area } = warning;
        const days = dates.filter((date) => coversDay(warning, date, now)).map((date) => ({ date, level }));
        if (!days.length) return [];
        const shape = shown.shapes?.features.find((feature) => feature.id === id);
        const crossed = shape ? crosses(shape, lines) : !shown.pending;
        // An area on its way, or one that may have grown since the outline held, can still be run into.
        if (!crossed && shown.pending) waiting.push(warning);
        if (!crossed) return [];
        return [{ kind, id, level, name: area, everywhere: !shape, days }];
    });
    const untold = dates.filter(
        (date) =>
            waiting.some((warning) => coversDay(warning, date, now)) ||
            (!tellsNone(shown, date) && !crossings.some((one) => one.days.some((day) => day.date === date))),
    );
    return { found: crossings, untold };
}

/**
 * Every warning, of every kind and level, that `lines` run into today, tomorrow or the day after, source by source. A source
 * that cannot be told has nothing found and every day untold, never nothing warned; MET's, where it is not part of the site,
 * has neither.
 */
export function warnedAlong(shown: Shown, lines: readonly Line[], now: number): Record<Source, SourceAlong> {
    const dates = [0, 1, 2].map((ahead) => dayDate(ahead, now));
    return {
        avalanche: avalancheAlong(shown.avalanche, lines, dates, now),
        flood: areasAlong('flood', shown.flood, lines, dates, now),
        landslide: areasAlong('landslide', shown.landslide, lines, dates, now),
        weather: shown.weather ? areasAlong('weather', shown.weather, lines, dates, now) : { found: [], untold: [] },
    };
}

/** The line of the route in the finder's preview, as the preview has it (`routes/RouteFinder.vue`). */
export interface RouteLine {
    lines: readonly Line[];
    /** It is the whole line: a coarse one says nothing by running into no warning. */
    whole: boolean;
    /** The whole line could not be had. */
    lost: boolean;
}

/** Whose the warnings are: a source's name and its page. */
export interface Credit {
    text: string;
    href: string;
}

/**
 * The warnings where the map looks, in words, for the weather chip and the forecast panel, which know nothing else of
 * them. Made by `WarningsOnMap.vue`; a press opens the whole warning.
 */
export interface Here {
    /**
     * The chip's sign, of the warnings that count for one (`counts`): the highest level, how many there are, and what its
     * button is named, in pieces that follow one another: a source's own words have their language (WCAG 3.1.2). A press opens
     * the one warning, or the list of those here. `null` for no sign.
     */
    sign: { level: number; count: number; said: Array<{ text: string; lang?: 'nb' | 'en' }>; open: () => void } | null;
    /** `area` is the source's own words for where, with their language; `place` is what follows them. */
    rows: Array<{
        key: string;
        level: number;
        title: string;
        area?: { text: string; lang: 'nb' | 'en' };
        place: string;
        open: () => void;
    }>;
    /**
     * Said over the rows: what is on its way, is not to be had, or is old. `href` is the source's page, and `site` what the
     * link to it says where that is not "Varsom.no".
     */
    notes: Array<{ text: string; href?: string; site?: string }>;
    /** Said at the panel's foot: that no warning does not mean safe, and whose the warnings in the rows are. */
    foot: { safe: string; credits: Credit[] } | null;
}

/**
 * The warnings along the route in the finder's preview, in words (`routes/RouteWarnings.vue`). Made by `WarningsOnMap.vue`,
 * and until its code is here by `WarningsHost.vue`; a press opens the whole warning.
 */
export interface Along {
    title: string;
    /** `lang` is the language of `place`, where it is the source's own words. `loud` is one that puts a sign up (`counts`). */
    rows: Array<Here['rows'][number] & { days: string; lang?: 'nb' | 'en'; loud: boolean }>;
    /**
     * What is on its way, cannot be told or is old; `kind` is the warnings it is about. With any of these, or
     * with a row, there is no `none`.
     */
    notes: Array<Here['notes'][number] & { kind?: string }>;
    /** That there is no warning, in full: only of the whole line, with every source current and telling of all three days. */
    none?: string;
    foot: Here['foot'];
}
