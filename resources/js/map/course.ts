// What the live map says of a line somebody walks (`docs/map-screen.md`, R27): named dots where it starts and where it ends or
// turns, and small arrows along the way. One for the route that is followed, which has arrows only towards a goal, and one for
// the outing being looked at in the route finder; the line itself is drawn by whoever has it, under these. It is data of the map,
// not elements of the page, so nothing runs here while the map moves. Part of the map's own chunk: the finder's asks for
// it through `LiveMap.setCourse`.
//
// `credit` is the source's own attribution, so that MapLibre has it in the map's credits for as long as this is drawn, on every
// base map and in 3D (`MapCredits.vue`).
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import { PANE_MS, reducedMotion } from '../motion';
import type { CourseMark } from '../trips/types';
import type { Lines } from './frame';

export interface Course {
    /** The line, which the words keep clear of. */
    way: Lines;
    /** Where the arrows are, in the direction they point; along the line itself where this is left out. */
    arrows?: Lines;
    marks: ReadonlyArray<CourseMark>;
    credit?: string;
}

const ARROW = 'way-arrow';
/** The arrow's square, in its own px, two to a px of the screen. */
const SIZE = 40;
/**
 * The arrowhead's corners, pointing east as a symbol along a line does: solid, so that it stands on the line and does not cut it.
 */
const HEAD = [
    [31, 20],
    [11, 8],
    [15, 20],
    [11, 32],
] as const;

/**
 * The arrow as the distance from its edge, which is what MapLibre needs to give one picture any colour and an outline: 191 of 255
 * on the edge, and an eighth of it all for each px.
 */
export function arrowImage() {
    const data = new Uint8ClampedArray(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
            let away = Infinity;
            let inside = false;
            HEAD.forEach(([ax, ay], at) => {
                const [bx, by] = HEAD[(at + 1) % HEAD.length]!;
                const [dx, dy] = [bx - ax, by - ay];
                const along = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
                away = Math.min(away, Math.hypot(x - ax - along * dx, y - ay - along * dy));
                if (ay > y !== by > y && x < ax + ((y - ay) * dx) / dy) inside = !inside;
            });
            data[(y * SIZE + x) * 4 + 3] = 255 * (0.75 + (inside ? away : -away) / 8);
        }
    }
    return { width: SIZE, height: SIZE, data };
}

/**
 * Which way is away from the line at `at`, as east and north: against where the line goes from there, for each end of it that is
 * there. So a turn or an end gives the way on from where one came, and the start of a loop the side of neither leg. A leg is
 * where the line has come a tenth as far off as it ever does: about where the words would lie over
 * it with all of it on the screen.
 */
export function awayFrom([lon, lat]: readonly number[], way: Lines): [number, number] {
    const narrow = Math.cos((lat! * Math.PI) / 180);
    const points = way.flat().map(([x, y]) => {
        const [east, north] = [(x! - lon!) * narrow, y! - lat!];
        return { east, north, far: Math.hypot(east, north) };
    });
    const near = points.reduce((most, { far }) => Math.max(most, far), 0) / 10;
    const away: [number, number] = [0, 0];
    for (const line of [points, points.slice().reverse()]) {
        const leg = line[0] && line[0].far < near ? line.find(({ far }) => far >= near) : undefined;
        if (!leg) continue;
        away[0] -= leg.east / leg.far;
        away[1] -= leg.north / leg.far;
    }
    return away;
}

/**
 * How far to the other side a turned map must have the line before the words go over: a heading that shakes does not move them.
 */
const CLEARLY = 0.2;
/** From the dot's middle to the words, in their own size. */
const OFF = 0.9;
/** How much farther apart two ends that have one name must be before they have two again, for the same reason. */
const CLEAR_PX = 8;
/** The words' size in px, and about how wide a letter of them is and how high they are, with the ring round them. */
const [WORDS, LETTER, HIGH] = [13, 8, 17];

export function courseLayer(
    map: () => MapLibreMap,
    id: string,
    paint: () => { colour: string; ring: string; ink: string },
) {
    let course: Course | null = null;
    let going: ReturnType<typeof setTimeout> | undefined;
    /**
     * The marks that are drawn, which are not those of `course` while one fades out for another: which way is away from the line
     * at each, and whether its words are above it on the screen now.
     */
    let sides: Array<CourseMark & { away: [number, number]; above: boolean }> = [];
    /** The two ends have one name now, at the first (`near`). */
    let joined = false;
    const [arrows, dots, words] = [`${id}-way`, `${id}-dot`, `${id}-text`];
    const duration = () => (reducedMotion() ? 0 : PANE_MS);

    /** How far up the screen a direction on the ground points, as the map is turned. */
    function up([east, north]: [number, number]) {
        const bearing = (map().getBearing() * Math.PI) / 180;
        return east * Math.sin(bearing) + north * Math.cos(bearing);
    }
    /** Whether the words of the first two marks would lie on one another, as the map is zoomed and turned now. */
    function overlap() {
        const [one, two] = sides;
        if (one?.near === undefined || !two) return false;
        const [first, second] = [one, two].map(({ at, text, above }) => {
            const { x, y } = map().project(at);
            const off = OFF * WORDS + HIGH / 2;
            return { x, y: above ? y - off : y + off, half: (text.length * LETTER) / 2 };
        });
        const clear = joined ? CLEAR_PX : 0;
        return (
            Math.abs(first!.x - second!.x) < first!.half + second!.half + clear &&
            Math.abs(first!.y - second!.y) < HIGH + clear
        );
    }
    /** The words over or under their dot and centred on it, on the side where the line is not. */
    function placed() {
        const [one, two] = sides;
        const above = ['in', ['get', 'text'], ['literal', sides.filter((side) => side.above).map(({ text }) => text)]];
        const own = ['get', 'text'];
        return {
            // The second has none then, and any other mark, as a goal, keeps its own.
            'text-field': (joined
                ? ['case', ['==', own, one!.text], one!.near, ['==', own, two!.text], '', own]
                : own) as unknown as string,
            'text-anchor': ['case', above, 'bottom', 'top'] as unknown as 'top',
            'text-offset': ['case', above, ['literal', [0, -OFF]], ['literal', [0, OFF]]] as unknown as [
                number,
                number,
            ],
        };
    }

    function show(value: 0 | 1) {
        for (const [layer, properties] of [
            [arrows, ['icon-opacity']],
            [dots, ['circle-opacity', 'circle-stroke-opacity']],
            [words, ['text-opacity']],
        ] as const)
            for (const property of properties) map().setPaintProperty(layer, property, value);
    }

    function erase() {
        clearTimeout(going);
        going = undefined;
        // Nothing is left to take off a map that is gone.
        if (!map().getStyle()) return;
        for (const layer of [words, dots, arrows]) if (map().getLayer(layer)) map().removeLayer(layer);
        if (map().getSource(id)) map().removeSource(id);
    }

    const dataOf = ({ way, arrows = way, marks }: Course) => ({
        type: 'FeatureCollection' as const,
        features: [
            {
                type: 'Feature' as const,
                properties: {},
                geometry: { type: 'MultiLineString' as const, coordinates: arrows },
            },
            ...marks.map(({ at, text }) => ({
                type: 'Feature' as const,
                properties: { text },
                geometry: { type: 'Point' as const, coordinates: at },
            })),
        ],
    });

    /**
     * Puts it on a style that has just come, in the place of what that brought: one made again after the graphics context was
     * away is as it was when it went, and may have lost the picture.
     */
    function install() {
        erase();
        // Without a style there is nothing to draw on, and a source or a picture would make the map a new and empty one.
        if (!course || !map().getStyle()) return;
        const { way, credit, marks } = course;
        const { colour, ring, ink } = paint();
        sides = marks.map((mark) => {
            const away = awayFrom(mark.at, way);
            return { ...mark, away, above: up(away) >= 0 };
        });
        joined = false;
        joined = overlap();
        if (!map().hasImage(ARROW)) map().addImage(ARROW, arrowImage(), { sdf: true, pixelRatio: 2 });
        const eased = { duration: duration() };
        map().addSource(id, {
            type: 'geojson',
            ...(credit ? { attribution: credit } : {}),
            data: dataOf(course),
        });
        map().addLayer({
            id: arrows,
            type: 'symbol',
            source: id,
            filter: ['!', ['has', 'text']],
            layout: {
                'symbol-placement': 'line',
                'symbol-spacing': 110,
                'icon-image': ARROW,
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
            },
            paint: {
                'icon-color': colour,
                'icon-halo-color': ring,
                'icon-halo-width': 2,
                'icon-opacity': 0,
                'icon-opacity-transition': eased,
            },
        });
        map().addLayer({
            id: dots,
            type: 'circle',
            source: id,
            filter: ['has', 'text'],
            paint: {
                'circle-color': ring,
                'circle-radius': 5,
                'circle-stroke-color': colour,
                'circle-stroke-width': 3,
                'circle-opacity': 0,
                'circle-stroke-opacity': 0,
                'circle-opacity-transition': eased,
                'circle-stroke-opacity-transition': eased,
            },
        });
        map().addLayer({
            id: words,
            type: 'symbol',
            source: id,
            filter: ['has', 'text'],
            layout: {
                // One of the two the base maps' own names are in, so there is nothing more to fetch.
                'text-font': ['Noto Sans Bold'],
                'text-size': WORDS,
                ...placed(),
                // Never left out for a name of the base map.
                'text-allow-overlap': true,
            },
            paint: {
                'text-color': ink,
                'text-halo-color': ring,
                'text-halo-width': 2,
                'text-opacity': 0,
                'text-opacity-transition': eased,
            },
        });
        show(1);
    }

    return {
        install,
        shown: () => course !== null,
        /** One on its way out is gone now. */
        cut() {
            if (!course && going) erase();
        },
        /**
         * The map has come to rest, perhaps turned or zoomed: words that now lie over the line go to the other side of their dot,
         * and those of two ends that would lie on one another become one name.
         */
        turned() {
            const over = sides.filter(({ away, above }) => (above ? up(away) < -CLEARLY : up(away) > CLEARLY));
            if (!map().getLayer(words)) return;
            for (const side of over) side.above = !side.above;
            const before = joined;
            joined = overlap();
            if (!over.length && joined === before) return;
            const now = placed();
            for (const name of ['text-field', 'text-anchor', 'text-offset'] as const)
                map().setLayoutProperty(words, name, now[name]);
        },
        /**
         * Another course, in place of the one that is drawn; `null` fades it out and takes it away. One whose marks are
         * elsewhere (turned round, or begun where the person came to it) fades out where it was before it fades in.
         */
        set(next: Course | null) {
            const places = (of: Course) => JSON.stringify(of.marks.map(({ at }) => at));
            const drawn = !!map().getStyle() && !!map().getSource(id);
            const moves = !!next && !!course && !!duration() && drawn && places(next) !== places(course);
            const onlyArrows =
                next?.way === course?.way &&
                next?.credit === course?.credit &&
                JSON.stringify(next?.marks) === JSON.stringify(course?.marks);
            course = next;
            if (next && drawn && onlyArrows) {
                // The arrows go with the walker, every few metres: nothing is made anew for them. A
                // fade that is under way takes them.
                if (going === undefined) void map().getSource<GeoJSONSource>(id)!.setData(dataOf(next));
            } else if (moves) {
                show(0);
                clearTimeout(going);
                going = setTimeout(install, duration());
            } else if (next) install();
            else if (map().getSource(id) && going === undefined) {
                show(0);
                going = setTimeout(erase, duration());
            }
        },
        dispose: () => clearTimeout(going),
    };
}
