// Shared by the unit and component tests: the fixtures, the REAL WebAssembly core read from its file,
// and a builder for tracks whose shape a test decides.
//
// The core is `resources/wasm/turlink_core.wasm`, built on each machine by `npm run build:wasm` (and by
// `npm run build` and `make verify`, which run it first). It is never mocked here: a test that reads a
// fixture asks the same module the page asks. A missing file is a failure with the command to fix it,
// not a skipped test that passes for nothing.
import { existsSync, readFileSync } from 'node:fs';
import { openGpx, readGpx, restoreGpx, type ParseResult, type Session } from '../../resources/js/gpx/core';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { createEditing, type MapAccess } from '../../resources/js/gpx/editing';
import type { Parser } from '../../resources/js/gpx/parser';
import type { Track } from '../../resources/js/gpx/track';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n, type Messages } from '../../resources/js/i18n';
import nb from '../../lang/nb.json';

const WASM = 'resources/wasm/turlink_core.wasm';
if (!existsSync(WASM)) {
    throw new Error(`The WebAssembly core is not built (${WASM} is missing). Run: npm run build:wasm`);
}

/** The compiled core. */
export const core = await WebAssembly.compile(readFileSync(WASM));

/** `tests/fixtures/manifest.json`'s entries by name. */
export const manifest: Record<string, { path: string; expect: string; facts: Record<string, any> }> = JSON.parse(
    readFileSync('tests/fixtures/manifest.json', 'utf8'),
).fixtures;

/** The text of a committed fixture. */
export const fixtureText = (name: string) => readFileSync(manifest[name]!.path, 'utf8');

/** `data` as an `ArrayBuffer` of its own (a Node `Buffer` may be a slice of a bigger one). */
export function bytesOf(data: string | Uint8Array): ArrayBuffer {
    const view = typeof data === 'string' ? Buffer.from(data) : data;
    return new Uint8Array(view).buffer;
}

/** What the core says about GPX text or bytes. */
export const read = (data: string | Uint8Array): Promise<ParseResult> => readGpx(core, bytesOf(data));

/** What the core says about a committed fixture. */
export const readFixture = (name: string): Promise<ParseResult> => read(readFileSync(manifest[name]!.path));

/** The track of GPX text the core can read; a refusal fails the test with its code. */
export async function trackFromGpx(data: string | Uint8Array): Promise<Track> {
    const result = await read(data);
    if (!result.ok) throw new Error(`the core refused the file: ${result.code}`);
    return result.track;
}

/**
 * The track of coordinates, read by the real core: each segment is a list of `[lon, lat, ele]`
 * (`null` for no height) and, optionally, the time of each point in epoch milliseconds (`null` for none).
 */
export function trackOf(
    segments: Array<Array<[number, number, number | null]>>,
    times?: Array<Array<number | null>>,
): Promise<Track> {
    const body = segments
        .map((coords, s) => {
            const points = coords.map(([lon, lat, ele], i) => {
                const time = times?.[s]?.[i];
                const inner =
                    (ele === null ? '' : `<ele>${ele}</ele>`) +
                    (time == null ? '' : `<time>${new Date(time).toISOString()}</time>`);
                return `<trkpt lat="${lat}" lon="${lon}">${inner}</trkpt>`;
            });
            return `<trkseg>${points.join('')}</trkseg>`;
        })
        .join('');
    return trackFromGpx(
        `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>${body}</trk></gpx>`,
    );
}

/** The track of a committed fixture. */
export const fixtureTrack = (name: string) =>
    readFixture(name).then((result) => {
        if (!result.ok) throw new Error(`the core refused ${name}: ${result.code}`);
        return result.track;
    });

/**
 * The example trip with its GPS jump put back into the speed column, as 748 and 501 m/s. The core smooths a jump out of
 * that column (R48), so what a graph does with a value far above the rest is proven on these.
 */
export async function trackWithSpeedSpike(): Promise<Track> {
    const track = await fixtureTrack('jotunheimen');
    const at: number = manifest.jotunheimen!.facts.spike.index;
    const speed = track.speed!.slice();
    speed[at] = 748;
    speed[at + 1] = 501;
    return { ...track, speed };
}

/** One point of a track built by hand. */
export interface Spot {
    /** Metres along the line. */
    at: number;
    ele?: number;
    speed?: number;
    hr?: number;
}

/**
 * A track whose columns a test decides: each list is a segment. Positions are made up (they step east a
 * thousandth of a degree a point), distances are the `at` given, and a column is present only when a spot
 * has a value for it. The totals say only what a graph reads: the distance, and the highest point.
 */
export function builtTrack(segments: Spot[][]): Track {
    const spots = segments.flat();
    const column = (value: (spot: Spot) => number | undefined) => Float64Array.from(spots, (s) => value(s) ?? NaN);
    const optional = (value: (spot: Spot) => number | undefined) =>
        spots.some((spot) => value(spot) !== undefined) ? column(value) : null;
    const starts: number[] = [];
    let at = 0;
    for (const segment of segments) {
        starts.push(at);
        at += segment.length;
    }
    const ele = column((spot) => spot.ele);
    const heights = [...ele].filter((height) => !Number.isNaN(height));
    return {
        title: null,
        line: 'track',
        pointCount: spots.length,
        lon: Float64Array.from(spots, (_, i) => 8.8 + i * 0.001),
        lat: Float64Array.from(spots, () => 61.5),
        ele,
        smoothEle: null,
        distance: Float64Array.from(spots, (spot) => spot.at),
        speed: optional((spot) => spot.speed),
        hr: optional((spot) => spot.hr),
        cad: null,
        atemp: null,
        wtemp: null,
        marks: null,
        starts,
        // The first of the highest, as the core's `highest_point` has it; none without a height.
        highestPoint: heights.length > 0 ? ele.indexOf(Math.max(...heights)) : null,
        totals: {
            distanceM: Math.max(0, ...spots.map((spot) => spot.at)),
            ascentM: null,
            descentM: null,
            highestM: heights.length > 0 ? Math.max(...heights) : null,
            lowestM: heights.length > 0 ? Math.min(...heights) : null,
            durationS: null,
            elapsedS: null,
            movingTimeS: null,
            pauseTimeS: null,
            averageMovingSpeedMs: null,
        },
        routes: [],
        waypoints: [],
        edit: { editable: true, drawn: false, undo: 0, redo: 0, original: null },
    };
}

/** A parser over the REAL core, on this thread: the worker's job without the worker, editing included. */
export function coreParser(): Parser {
    let session: Session | null = null;
    return {
        warm() {},
        prepare() {},
        dispose: () => session?.close(),
        async parse(bytes) {
            session?.close();
            const opened = await openGpx(core, bytes);
            session = opened.session;
            return opened.result;
        },
        async restore(bytes, journal) {
            session?.close();
            const opened = await restoreGpx(core, bytes, journal);
            session = opened.session;
            return opened.result;
        },
        async edit(command) {
            return session ? session.edit(command) : { ok: false, code: 'no_file' };
        },
        async exportGpx() {
            return session ? session.exportGpx() : { ok: false, code: 'no_file' };
        },
    };
}

/**
 * The editing stack of the page over the real core, with `data` open: the viewer, the cursor and the editor,
 * and the texts in `messages` (Bokmål unless given). Rejects if the file is not shown.
 */
export async function openForEditing(data: string | Uint8Array, messages: Messages = nb as Messages) {
    const parser = coreParser();
    const viewer = createViewer(parser, async () => bytesOf(data));
    const cursor = createTripCursor();
    const i18n = createI18n(() => ({ locale: 'nb', messages }));
    const editing = createEditing(viewer, cursor, i18n);
    await viewer.openExample('test');
    if (viewer.state.value.status !== 'ready')
        throw new Error(`the file was not shown: ${JSON.stringify(viewer.state.value)}`);
    /** The trip as it is now. */
    const track = (): Track => {
        const state = viewer.state.value;
        if (state.status !== 'ready') throw new Error('no trip is open');
        return state.track;
    };
    return { parser, viewer, cursor, editing, track };
}

/**
 * The editing stack after opening a blank route and choosing the pen. `map` is what
 * the map gives the editor (heights, the middle of the view); none until the map's code has loaded.
 */
export async function openDrawn(map: MapAccess | null = null, messages: Messages = nb as Messages) {
    const parser = coreParser();
    const viewer = createViewer(parser);
    const cursor = createTripCursor();
    const editing = createEditing(
        viewer,
        cursor,
        createI18n(() => ({ locale: 'nb', messages })),
    );
    await viewer.openDrawing('Tegnet rute');
    editing.attachMap(map);
    editing.startDrawing();
    editing.setTool('draw');
    /** The trip as it is now. */
    const track = (): Track => {
        const state = viewer.state.value;
        if (state.status !== 'ready') throw new Error('no trip is open');
        return state.track;
    };
    return { parser, viewer, cursor, editing, track };
}

/** An editor with no file open, for a component that needs one and does not edit. */
export function idleEditing() {
    const parser = coreParser();
    const viewer = createViewer(parser);
    return createEditing(
        viewer,
        createTripCursor(),
        createI18n(() => ({ locale: 'nb', messages: nb as Messages })),
    );
}
