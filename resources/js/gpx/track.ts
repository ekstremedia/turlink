// The trip the viewer shows, as columns of numbers, and the totals the core measured.
//
// All of it comes from the WebAssembly core (`core.ts`): this file holds no maths. The core parses the
// file and measures it (distance, ascent, moving time, speed, ...), and hands the page one value per
// point as typed arrays, which cross the worker boundary by transfer, not by copy, and are what the
// graphs and the map read. A 100,000-point track is a handful of arrays and not 100,000 small objects.
//
// A value the file cannot give is `null` (a total) or `NaN` (a column entry), never zero: a track
// without heights has no highest point, and a flat one at 0 m would be a lie. A column nobody has a
// value for is `null` (a file without times has no `speed`, one without a heart-rate sensor no `hr`).

/** What the file adds up to, as the core measured it. `null` is "the file cannot say", not zero. */
export interface Totals {
    /** Horizontal length in metres, summed segment by segment: a gap between segments counts for nothing. */
    distanceM: number;
    ascentM: number | null;
    descentM: number | null;
    highestM: number | null;
    lowestM: number | null;
    /**
     * Time in seconds summed over the segments (a pause is in it; the time between segments is not). The speeds are made from it.
     */
    durationS: number | null;
    /**
     * From the first timed point to the last, in seconds, the gaps between segments included: how long the trip
     * took, which is what the page shows as the duration. `null` below two timed points, and for a route.
     */
    elapsedS: number | null;
    /** The part of the measurable time spent moving, in seconds. */
    movingTimeS: number | null;
    /** The part spent standing still (within 10 m for at least a minute), in seconds. */
    pauseTimeS: number | null;
    /** Metres per second while moving. */
    averageMovingSpeedMs: number | null;
}

/** A place worth a marker (`<wpt>`). */
export interface Waypoint {
    lon: number;
    lat: number;
    ele: number | null;
    name: string | null;
    desc: string | null;
    sym: string | null;
}

/** A planned route (`<rte>`) drawn beside a recorded track, as a line on the map. */
export interface PlannedRoute {
    name: string | null;
    distanceM: number;
    /** `lon, lat, lon, lat, ...` */
    lonlat: Float64Array;
}

/** What the columns of a track are made of. */
export type LineKind = 'track' | 'route' | 'none';

/**
 * Where the visitor's edits stand (`gpx/editing.ts` makes them, the core keeps the working copy): whether there is a
 * track to edit, how many steps can be taken back and done again, and what the totals were when the file was opened,
 * to show beside the edited ones. `original` is `null` for a file with nothing to edit.
 */
export interface EditInfo {
    editable: boolean;
    /** The current title differs from the one read from the original file. */
    renamed?: boolean;
    /**
     * The trip is a route the visitor draws: it began as nothing at all and has no original file to compare with. It has no
     * times, so no duration, speed or pause (absent, not zero), and its heights are the terrain's, marked as computed.
     */
    drawn: boolean;
    undo: number;
    redo: number;
    original: Totals | null;
}

/**
 * A run of points that looks like a GPS spike (`crates/turlink-core/src/spikes.rs`): the track jumps away and straight
 * back. The core finds it for the trip as it is, with what removing exactly those points would change. `first` and
 * `count` address the track's columns, so a suggestion belongs to the track it came with: the next edit gives new ones.
 */
export interface Suggestion {
    /** The index of the first point of the run, in the track's columns. */
    first: number;
    count: number;
    /** How far the run is from the track, in metres. */
    offsetM: number;
    /** `speed` when the track has times there and the jumps were too fast; `distance` when it was judged by length. */
    basis: 'speed' | 'distance';
    /** What removing the run does to the trip's distance, in metres (negative when it is shorter). */
    distanceChangeM: number;
    /** The same for ascent and descent; `null` when the trip has no heights to compare. */
    ascentChangeM: number | null;
    descentChangeM: number | null;
}

/** What an edit left on a point (`Marks` in `crates/turlink-core/src/model.rs`), one bit each, as the `marks` column holds it. */
export const MARK_MOVED = 1;
export const MARK_INSERTED = 2;
export const MARK_HEIGHT_COMPUTED = 4;

/** An opened file as columns: one entry per point of its line, over all segments in file order. */
export interface Track {
    title: string | null;
    /** The description supplied by the GPX author, when present. */
    description?: string | null;
    /**
     * `track`: the recorded segments. `route`: the file has no recording, so its planned routes are the line
     * (end to end, no speed, no time). `none`: a file of waypoints only, with no line at all.
     */
    line: LineKind;
    pointCount: number;
    lon: Float64Array;
    lat: Float64Array;
    /** Metres above sea level, as the file has it; `NaN` where it has no height for the point. */
    ele: Float64Array;
    /**
     * The heights to draw (R48: a recording's are smoothed), or `null` when they are the file's own. Read it through
     * `shownHeights`; the map's line and everything that leaves the page are made from `ele`.
     */
    smoothEle: Float64Array | null;
    /** Metres along the line from its start. Non-decreasing; a gap between segments adds nothing. */
    distance: Float64Array;
    /** Metres per second over the leg that ends at each point; `NaN` where there is none. `null` without times. */
    speed: Float64Array | null;
    /** Beats per minute; `NaN` where the sensor gave nothing. `null` when the file has no heart rate at all. */
    hr: Float64Array | null;
    /** Cadence per minute. `null` when the file has none. */
    cad: Float64Array | null;
    /** Air temperature in degrees Celsius. `null` when the file has none. */
    atemp: Float64Array | null;
    /** Water temperature in degrees Celsius. `null` when the file has none. */
    wtemp: Float64Array | null;
    /** What was done to each point (the `MARK_*` bits): moved, inserted, height computed. `null` while nothing has been. */
    marks: Float64Array | null;
    /** Index of the first point of each segment (or route): where the line is broken. Empty for `none`. */
    starts: number[];
    /** First timed fix or the recording's GPX metadata time, in UTC milliseconds. Absent on plans. */
    startedAtMs?: number;
    /** Per-fix UTC milliseconds for local photo matching. Missing fixes are NaN. */
    timeMs?: Float64Array;
    /** The index of the highest point (the core's `highest_point`), or `null` when no point has a height: never 0 by default. */
    highestPoint: number | null;
    /** Anchor index and duration in milliseconds from the core’s movement pass. */
    longestPause?: [number, number];
    /** The line's totals; `null` for a file of waypoints only. */
    totals: Totals | null;
    /** Planned routes that come with a recorded track (when the routes are the line they are not here). */
    routes: PlannedRoute[];
    waypoints: Waypoint[];
    edit: EditInfo;
}

/** The typed arrays of a track, for a transfer list: moving them to the page copies nothing. */
export function transferables(track: Track): ArrayBuffer[] {
    const columns = [track.lon, track.lat, track.ele, track.distance];
    for (const optional of [
        track.smoothEle,
        track.timeMs,
        track.speed,
        track.hr,
        track.cad,
        track.atemp,
        track.wtemp,
        track.marks,
    ]) {
        if (optional) columns.push(optional);
    }
    for (const route of track.routes) columns.push(route.lonlat);
    return columns.map((column) => column.buffer as ArrayBuffer);
}

/** The heights a graph or a height number shows for each point (R48): never the recorded ones of a recording. */
export function shownHeights(track: Track): Float64Array {
    return track.smoothEle ?? track.ele;
}

/** Whether any point has a height: without one there is no height graph and no height total. */
export function hasHeights(track: Track): boolean {
    return track.totals?.highestM != null;
}

/**
 * The index of the point nearest `metres` along the track (clamped to the track). Where two
 * points are equally near, such as either side of a gap (which has no length), the first wins.
 */
export function nearestPoint(track: Pick<Track, 'distance'>, metres: number): number {
    const { distance } = track;
    let low = 0;
    let high = distance.length - 1;
    // The first point at or beyond the target...
    while (low < high) {
        const middle = (low + high) >> 1;
        if (distance[middle]! < metres) low = middle + 1;
        else high = middle;
    }
    // ...or the one before it, if that is closer.
    return low > 0 && metres - distance[low - 1]! <= distance[low]! - metres ? low - 1 : low;
}
