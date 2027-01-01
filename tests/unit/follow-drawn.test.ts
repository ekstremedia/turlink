// What is drawn along a route that is followed (`trips/drawn.ts`, R27): the walked stretches and the way to a goal, cut out of the line
// the map has, which is lighter and somewhat shorter than the one the core counts along.
import { describe, expect, it } from 'vite-plus/test';
import { bearingTo, drawnLines, eighthOf, drawnRoute, metresApart } from '../../resources/js/trips/drawn';
import type { ToGoal } from '../../resources/js/record/core';

type Point = [number, number];
/** Metres north and east of a place, as `[lon, lat]`. */
const at = (north: number, east = 0): Point => [
    10 + east / (111_195 * Math.cos((60 * Math.PI) / 180)),
    60 + north / 111_195,
];
/** A place on the route: so many metres along it, and where that is. */
const along = (alongM: number, [lon, lat]: Point) => ({ alongM, lat, lon });
const goal = (atM: number, [lon, lat]: Point, forwards = true): ToGoal => ({
    leftM: 0,
    atM,
    lat,
    lon,
    forwards,
    reached: false,
});
/** The lines as metres north and east, to read them. */
const metres = (lines: ReadonlyArray<ReadonlyArray<Point>>) =>
    lines.map((line) =>
        line.map(([lon, lat]) => [
            Math.round((lat - 60) * 111_195) + 0,
            Math.round((lon - 10) * 111_195 * Math.cos((60 * Math.PI) / 180)) + 0,
        ]),
    );

describe('what is drawn along a route', () => {
    /** Straight north for a kilometre, with one point on the way. */
    const line = [at(0), at(600), at(1000)];

    it('is the stretches that have been walked, whichever way, each once', () => {
        const route = drawnRoute([line], 1000, { closed: false, returns: false });
        const walked = route.walked([
            [along(800, at(800)), along(500, at(500))],
            [along(100, at(100)), along(200, at(200))],
            [along(150, at(150)), along(300, at(300))],
        ]);
        expect(metres(walked)).toEqual([
            [[100, 0], [300, 0]],
            [[500, 0], [600, 0], [800, 0]],
        ]); // prettier-ignore
        expect(route.walked([])).toEqual([]);
    });

    it('lies on the drawn line though that is shorter than the one the core has', () => {
        // The route winds: 1,300 m of it along the kilometre that is drawn.
        const route = drawnRoute([line], 1300, { closed: false, returns: false });
        expect(metres(route.towards(along(800, at(640, 12)), goal(1300, at(1000))))).toEqual([[[640, 0], [1000, 0]]]); // prettier-ignore
    });

    it('takes the leg that is walked where the route passes the same place twice', () => {
        // North, a loop out to the east, and back over the first point: 200 m is on both legs.
        const eight = [at(0), at(400), at(400, 2000), at(200, 2000), at(200), at(200, -600)];
        const route = drawnRoute([eight], 5400, { closed: false, returns: false });
        const [first, second] = [along(200, at(200)), along(4800, at(200))];
        expect(metres(route.towards(first, goal(0, at(0), false)))).toEqual([[[200, 0], [0, 0]]]); // prettier-ignore
        expect(metres(route.towards(second, goal(5400, at(200, -600))))).toEqual([[[200, 0], [200, -600]]]); // prettier-ignore
    });

    it('is cut out of the line it was walked on, where a route is followed as its lines', () => {
        // The other line begins where the first one ends, and the core's is 300 m longer than the 200 m that are drawn.
        const route = drawnLines([line, [at(1000), at(1000, 200)], [at(1000), at(1200)]], [1000, 500, 200]);
        const on = (n: number, alongM: number, place: Point) => ({ ...along(alongM, place), line: n });
        const walked = route.walked([
            [on(0, 700, at(700)), on(0, 1000, at(1000))],
            [on(1, 0, at(1000)), on(1, 250, at(1000, 100))],
            [on(0, 100, at(100)), on(0, 200, at(200))],
        ]);
        expect(metres(walked)).toEqual([
            [[100, 0], [200, 0]],
            [[700, 0], [1000, 0]],
            [[1000, 0], [1000, 100]],
        ]); // prettier-ignore
        expect(route.walked([])).toEqual([]);
    });

    it('is all of a small ring, or the half that was walked, though the ring ends where it begins', () => {
        // A turning place of 80 m at the end of a path: every part of it is close to where any place on it should be.
        const ring = [at(0), at(20), at(20, 20), at(0, 20), at(0)];
        const route = drawnLines([ring], [80]);
        const on = (alongM: number, place: Point) => ({ ...along(alongM, place), line: 0 });
        expect(metres(route.walked([[on(0, at(0)), on(80, at(0))]]))).toEqual([
            [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]],
        ]); // prettier-ignore
        expect(metres(route.walked([[on(50, at(10, 20)), on(80, at(0))]]))).toEqual([[[10, 20], [0, 20], [0, 0]]]); // prettier-ignore
        expect(metres(route.walked([[on(0, at(0)), on(30, at(20, 10))]]))).toEqual([[[0, 0], [20, 0], [20, 10]]]); // prettier-ignore
    });

    it('points from the walker to the goal, forwards and back', () => {
        const route = drawnRoute([line], 1000, { closed: false, returns: false });
        const here = along(500, at(500));
        expect(metres(route.towards(here, goal(1000, at(1000))))).toEqual([[[500, 0], [600, 0], [1000, 0]]]); // prettier-ignore
        expect(metres(route.towards(here, goal(0, at(0), false)))).toEqual([[[500, 0], [0, 0]]]); // prettier-ignore
    });

    it('goes round a loop over where its line begins, either way', () => {
        const ring = [at(0), at(1000), at(1000, 1000), at(0, 1000), at(0)];
        const route = drawnRoute([ring], 4000, { closed: true, returns: false });
        const over = route.towards(along(3500, at(0, 500)), goal(500, at(500)));
        expect(metres(over)).toEqual([[[0, 500], [0, 0]], [[0, 0], [500, 0]]]); // prettier-ignore
        const back = route.towards(along(500, at(500)), goal(3500, at(0, 500), false));
        expect(metres(back)).toEqual([[[500, 0], [0, 0]], [[0, 0], [0, 500]]]); // prettier-ignore
    });

    it('has only the way out of an outing that comes back the same way', () => {
        const route = drawnRoute([line], 2000, { closed: false, returns: true });
        // Out over the turn and a little home: all of it from where it began has been seen.
        const round = route.walked([[along(700, at(700)), along(1100, at(900))]]);
        expect(metres(round)).toEqual([[[700, 0], [1000, 0]]]); // prettier-ignore
        // On the way home the start is behind the walker; on the way out it is over the turn, which is shown.
        const home = goal(2000, at(0));
        expect(metres(route.towards(along(1500, at(500)), home))).toEqual([[[500, 0], [0, 0]]]); // prettier-ignore
        expect(metres(route.towards(along(500, at(500)), home))).toEqual([[[500, 0], [600, 0], [1000, 0]]]); // prettier-ignore
    });

    it('leaves the gap of a trip that was paused empty', () => {
        const route = drawnRoute([[at(0), at(400)], [at(700), at(1000)]], 700, { closed: false, returns: false }); // prettier-ignore
        expect(metres(route.towards(along(300, at(300)), goal(700, at(1000))))).toEqual([
            [[300, 0], [400, 0]],
            [[700, 0], [1000, 0]],
        ]); // prettier-ignore
    });
});

describe('from one place to another nearby', () => {
    const point = ([lon, lat]: Point) => ({ lon, lat });

    it('says which way, clockwise from north', () => {
        const ways = [at(100), at(0, 100), at(-100), at(0, -100)].map((to) => bearingTo(point(at(0)), point(to)));
        expect(ways.map((way) => Math.round(way + 360) % 360)).toEqual([0, 90, 180, 270]);
    });

    it('has the nearest of eight words for a way, whichever side of north it is counted from', () => {
        expect([0, 22, 23, 90, 180, 315, 359, -45, -180, -10].map(eighthOf)).toEqual(
            ['n', 'n', 'ne', 'e', 's', 'nw', 'n', 'nw', 's', 'n'], // prettier-ignore
        );
    });

    it('says how far', () => {
        expect(metresApart(at(0), at(30, 40))).toBeCloseTo(50, 1);
    });
});
