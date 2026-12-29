// The hidden zone's cut (R19 to R21 of docs/map-screen.md): the shifted circle, which fix is inside it, and which stretches
// of an uploaded track a zone added later would have cut. The Android app tests the same table (`CUT_TABLE`): the numbers
// are the contract's, and a change here is a change there.
import { describe, expect, it } from 'vite-plus/test';
import {
    ZONE_MAX_M,
    ZONE_MIN_M,
    boxForServer,
    clampRadius,
    cutCircle,
    insideAnyZone,
    insideCut,
    newZone,
    regionForServer,
    stretchesInside,
} from '../../resources/js/record/zones';
import type { LatLon, Zone } from '../../resources/js/record/types';
import { haversine } from './record-support';

/** A zone at 60 N, 10 E with a shift fixed by hand (`length` metres, kept as the fraction of the radius it is), so that the table needs no random numbers. */
function zone(radius: number, bearing: number, length: number): Zone {
    return { id: 1, lat: 60, lon: 10, radius, shift: { bearing, fraction: length / radius } };
}

/** A fixed series of "random" numbers, as `Math.random` would give them. */
const draws = (...values: number[]) => {
    let at = 0;
    return () => values[at++ % values.length]!;
};

describe('a new zone (R20)', () => {
    it('has a direction chosen evenly in 0 to 360 and a length between 0.3 and 0.6 of its radius, fixed at once', () => {
        const low = newZone({ id: 1, lat: 60, lon: 10, radius: 200, random: draws(0, 0) });
        expect(low.shift).toEqual({ bearing: 0, fraction: 0.3 });

        const high = newZone({ id: 2, lat: 60, lon: 10, radius: 200, random: draws(0.999999, 0.999999) });
        expect(high.shift.bearing).toBeCloseTo(360, 3);
        expect(high.shift.bearing).toBeLessThan(360);
        expect(high.shift.fraction).toBeCloseTo(0.6, 5);

        const middle = newZone({ id: 3, lat: 60, lon: 10, radius: 1000, random: draws(0.25, 0.5) });
        expect(middle.shift.bearing).toBe(90);
        expect(middle.shift.fraction).toBeCloseTo(0.45, 9);
    });

    it('keeps the radius between 100 m and 1 km', () => {
        expect(ZONE_MIN_M).toBe(100);
        expect(ZONE_MAX_M).toBe(1000);
        expect(clampRadius(40)).toBe(100);
        expect(clampRadius(5000)).toBe(1000);
        expect(clampRadius(333.4)).toBe(333);
        expect(newZone({ id: 1, lat: 60, lon: 10, radius: 50_000, random: draws(0, 0) }).radius).toBe(1000);
    });

    it('never has a shift shorter than 0.3 of the radius, so the true centre is never nearer than that to the fitted one', () => {
        for (let i = 0; i < 200; i++) {
            const made = newZone({ id: i, lat: 60, lon: 10, radius: 100 + i * 4, random: Math.random });
            expect(made.shift.fraction).toBeGreaterThanOrEqual(0.3 - 1e-9);
            expect(made.shift.fraction).toBeLessThanOrEqual(0.6 + 1e-9);
        }
    });
});

describe('the cut circle (R20)', () => {
    it('has its centre moved by the shift and a radius of r plus the shift, so it always contains the circle that was drawn', () => {
        for (const bearing of [0, 45, 90, 180, 270, 359]) {
            const made = zone(300, bearing, 150);
            const cut = cutCircle(made);

            expect(cut.radius).toBe(450);
            // The centre is 150 m from the true one, in the direction chosen (to within the flat-earth step).
            expect(haversine(made, cut)).toBeCloseTo(150, 0);
            // Every point of the drawn circle's edge is inside the cut circle.
            for (let around = 0; around < 360; around += 30) {
                const edge = at(made, around, 300);
                expect(haversine(cut, edge)).toBeLessThanOrEqual(cut.radius + 0.5);
            }
        }
    });

    it('moves east for 90 degrees and north for 0', () => {
        const east = cutCircle(zone(200, 90, 100));
        expect(east.lat).toBeCloseTo(60, 6);
        // 100 m east at 60 N is 100 / (111,195 m x cos 60) degrees of longitude.
        expect(east.lon).toBeCloseTo(10 + 100 / (111_195 * 0.5), 5);

        const north = cutCircle(zone(200, 0, 100));
        expect(north.lon).toBeCloseTo(10, 6);
        expect(north.lat).toBeCloseTo(60 + 100 / 111_195, 5);
    });
});

describe('the cut circle from the TRUE centre (R20): the table Android ports', () => {
    /**
     * Each row: a zone as it is stored (true centre, drawn radius, the shift's bearing and its FRACTION of the radius) and the
     * cut circle that follows (its centre, and its radius, which is r + the shift). The expected numbers are worked out by hand
     * from 111,195.08 m to a degree of latitude and a degree of longitude of that times cos(latitude): they are not the code's
     * output. The same table is in docs/map-screen.md, R20; the app tests the same rows.
     */
    const FROM_TRUE_CENTRE: Array<[string, number, number, number, number, number, number, number, number]> = [
        // name, lat, lon, radius, bearing, fraction, cut lat, cut lon, cut radius
        ['north, half a radius', 60, 10, 200, 0, 0.5, 60.0008993, 10, 300],
        ['east, half a radius', 60, 10, 200, 90, 0.5, 60, 10.0017986, 300],
        ['south, the shortest shift of the smallest zone', 60, 10, 100, 180, 0.3, 59.9997302, 10, 130],
        ['west, the longest shift of the largest zone', 60, 10, 1000, 270, 0.6, 60, 9.9892082, 1600],
        ['north-east, in the middle of the range', 60, 10, 400, 45, 0.45, 60.0011446, 10.0022893, 580],
        // One zone resized across the whole range keeps its bearing and its fraction, so its shift is 0.45 r at both ends.
        ['the same zone resized to 100 m', 60, 10, 100, 45, 0.45, 60.0002862, 10.0005723, 145],
        ['the same zone resized to 1 km', 60, 10, 1000, 45, 0.45, 60.0028616, 10.0057232, 1450],
    ];

    it.each(FROM_TRUE_CENTRE)('%s', (_name, lat, lon, radius, bearing, fraction, cutLat, cutLon, cutRadius) => {
        const cut = cutCircle({ id: 1, lat, lon, radius, shift: { bearing, fraction } });

        // The table's seven decimals are the precision: half a unit in the seventh place is 5e-8 degrees, about 6 mm.
        expect(cut.lat).toBeCloseTo(cutLat, 7);
        expect(cut.lon).toBeCloseTo(cutLon, 7);
        expect(cut.radius).toBeCloseTo(cutRadius, 9);
    });
});

describe('a stored zone that is not whole fails closed (R19)', () => {
    const place = { lat: 60, lon: 10 };

    it('cuts at least what was drawn when its shift has no fraction: a zone that cut nothing would let home go up', () => {
        const broken = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 90 } } as unknown as Zone;

        expect(Number.isFinite(cutCircle(broken).radius)).toBe(true);
        expect(cutCircle(broken).radius).toBeGreaterThanOrEqual(200);
        expect(insideCut(broken, place, haversine)).toBe(true);
        expect(insideCut(broken, at(place, 90, 150), haversine)).toBe(true);
    });

    it('cuts at least what was drawn when the shift is missing altogether, or its numbers are not numbers', () => {
        for (const shift of [undefined, null, { bearing: NaN, fraction: NaN }, { bearing: 'north', fraction: '0.5' }]) {
            const broken = { id: 1, lat: 60, lon: 10, radius: 200, shift } as unknown as Zone;

            expect(insideCut(broken, at(place, 0, 150), haversine)).toBe(true);
            expect(insideCut(broken, at(place, 180, 150), haversine)).toBe(true);
        }
    });
});

describe('a stored zone whose numbers are out of range or missing fails closed (R19, R20)', () => {
    const place = { lat: 60, lon: 10 };

    it('keeps the shift inside 0.3 to 0.6 of the radius: a fraction stored outside it is brought in', () => {
        const small = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 90, fraction: 0.05 } };
        const huge = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 90, fraction: 3 } };
        const negative = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 90, fraction: -2 } };

        // 0.3 and 0.6 of 200 m, as the circle is `radius + length` wide.
        expect(cutCircle(small).radius).toBeCloseTo(260, 6);
        expect(cutCircle(huge).radius).toBeCloseTo(320, 6);
        expect(cutCircle(negative).radius).toBeCloseTo(260, 6);
    });

    it('cuts everything when the radius, the latitude or the longitude is missing or not a number', () => {
        const far = { lat: 10, lon: -120 };
        for (const broken of [
            { id: 1, lat: 60, lon: 10, shift: { bearing: 90, fraction: 0.5 } },
            { id: 1, lat: 60, lon: 10, radius: NaN, shift: { bearing: 90, fraction: 0.5 } },
            { id: 1, lat: 60, lon: 10, radius: '200', shift: { bearing: 90, fraction: 0.5 } },
            { id: 1, lon: 10, radius: 200, shift: { bearing: 90, fraction: 0.5 } },
            { id: 1, lat: 60, lon: NaN, radius: 200, shift: { bearing: 90, fraction: 0.5 } },
            { id: 1, lat: null, lon: 10, radius: 200, shift: { bearing: 90, fraction: 0.5 } },
        ] as unknown as Zone[]) {
            expect(insideCut(broken, place, haversine)).toBe(true);
            expect(insideCut(broken, far, haversine)).toBe(true);
            expect(insideAnyZone([broken], far, haversine)).toBe(true);
        }
    });

    it('refuses to select points for deletion when the zone cannot be measured', () => {
        const track = { seq: [0, 1, 2], lat: [60, 61, 62], lon: [10, 10, 10] };
        const broken = { id: 1, lat: 60, lon: 10, shift: { bearing: 0, fraction: 0.5 } } as unknown as Zone;

        expect(stretchesInside(track, broken, haversine)).toBeNull();
        for (const distance of [NaN, Infinity, -1]) {
            expect(insideCut(zone(200, 0, 100), place, () => distance)).toBe(true);
            expect(stretchesInside(track, zone(200, 0, 100), () => distance)).toBeNull();
        }
    });

    it.each([{ lat: 91 }, { lat: -91 }, { lon: 181 }, { lon: -181 }, { radius: 99 }, { radius: 1001 }])(
        'withholds points and precise map bounds when stored numbers are out of range (%o)',
        (damage) => {
            const broken = { ...zone(200, 90, 100), ...damage };
            expect(insideCut(broken, { lat: 10, lon: 0 }, haversine)).toBe(true);
            expect(boxForServer([broken], { west: 0, south: 0, east: 0.01, north: 0.01 })).toBeNull();
        },
    );

    it('protects a small view across the date line from a shifted centre', () => {
        const home = { ...zone(1000, 90, 600), lat: 0, lon: 179.999 };
        expect(boxForServer([home], { west: -180, east: -179.99, south: 0, north: 0.01 })).toBeNull();
        expect(insideCut(home, { lat: 0, lon: 0 }, haversine)).toBe(false);
    });

    it('does not widen a whole zone: one far from the zone is still outside', () => {
        const whole = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 0, fraction: 0.5 } };
        expect(insideCut(whole, { lat: 61, lon: 10 }, haversine)).toBe(false);
    });
});

/** The place `metres` from `from` in the direction `bearing`, by the flat step the tests may use at these sizes. */
function at(from: LatLon, bearing: number, metres: number): LatLon {
    const rad = (bearing * Math.PI) / 180;
    return {
        lat: from.lat + (metres * Math.cos(rad)) / 111_195,
        lon: from.lon + (metres * Math.sin(rad)) / (111_195 * Math.cos((from.lat * Math.PI) / 180)),
    };
}

describe('which fix is cut', () => {
    /**
     * Each row: the zone (radius, bearing, length of its shift) and where a fix lies, as a distance and a bearing from the
     * CUT circle's centre, and whether it is cut. The cut circle is `r + length` wide. The same rows are in the app's tests.
     */
    const CUT_TABLE: Array<[string, number, number, number, number, number, boolean]> = [
        // name, radius, shift bearing, shift length, fix distance from the cut centre, fix bearing, cut?
        ['at the cut centre', 200, 90, 100, 0, 0, true],
        ['well inside', 200, 90, 100, 150, 45, true],
        ['just inside the cut edge (300 m)', 200, 90, 100, 299, 180, true],
        ['just outside the cut edge', 200, 90, 100, 301, 180, false],
        ['far outside', 200, 90, 100, 5000, 270, false],
        ['the smallest zone, inside its widest cut', 100, 0, 60, 159, 10, true],
        ['the smallest zone, outside its widest cut', 100, 0, 60, 161, 10, false],
        ['the largest zone, inside its widest cut', 1000, 135, 600, 1599, 300, true],
        ['the largest zone, outside its widest cut', 1000, 135, 600, 1601, 300, false],
    ];

    it.each(CUT_TABLE)('%s', (_name, radius, bearing, length, distance, fixBearing, cut) => {
        const made = zone(radius, bearing, length);
        const fix = at(cutCircle(made), fixBearing, distance);

        expect(insideCut(made, fix, haversine)).toBe(cut);
    });

    it('cuts a fix that lies exactly on the edge: inside or on', () => {
        const made = zone(200, 90, 100);
        // The measure is handed in, so the edge can be hit exactly: 300 m from the cut centre, whatever the bearing.
        expect(insideCut(made, { lat: 1, lon: 1 }, () => 300)).toBe(true);
        expect(insideCut(made, { lat: 1, lon: 1 }, () => 300.0000001)).toBe(false);
    });

    it('is the edge of the shifted circle that cuts, and not the circle that was drawn', () => {
        const made = zone(200, 90, 100);
        // 250 m west of the true centre: outside the circle drawn (200 m), and still cut? The cut centre is 100 m east, so the
        // fix is 350 m from it: not cut. 250 m EAST of the true centre is 150 m from the cut centre: cut.
        expect(insideCut(made, at(made, 270, 250), haversine)).toBe(false);
        expect(insideCut(made, at(made, 90, 250), haversine)).toBe(true);
    });

    it('is cut by any of the zones, and by none when there are none', () => {
        const home = zone(200, 0, 100);
        const work: Zone = { id: 2, lat: 61, lon: 11, radius: 100, shift: { bearing: 0, fraction: 0.3 } };

        expect(insideAnyZone([], { lat: 60, lon: 10 }, haversine)).toBe(false);
        expect(insideAnyZone([home, work], { lat: 60.0001, lon: 10 }, haversine)).toBe(true);
        expect(insideAnyZone([home, work], { lat: 61.0001, lon: 11 }, haversine)).toBe(true);
        expect(insideAnyZone([home, work], { lat: 60.5, lon: 10.5 }, haversine)).toBe(false);
    });
});

describe('a map view that would tell the server where a zone is (R19)', () => {
    // A zone of 200 m at 60 N, 10 E, shifted 100 m east: its cut circle has a radius of 300 m. Boxes are in degrees.
    const made = zone(200, 90, 100);
    const around = (half: number) => ({ west: 10 - half, south: 60 - half / 2, east: 10 + half, north: 60 + half / 2 });
    const centre = (box: { west: number; south: number; east: number; north: number }) => ({
        lon: (box.west + box.east) / 2,
        lat: (box.south + box.north) / 2,
    });

    it('is not asked about when it is small and reaches the cut circle', () => {
        expect(boxForServer([made], around(0.02))).toBeNull();
        // The zone is at the box's edge: its circle still reaches in.
        expect(boxForServer([made], { west: 10.003, south: 59.99, east: 10.1, north: 60.01 })).toBeNull();
    });

    it('is asked about as it is when it lies beside the circle, or there is no zone', () => {
        const beside = { west: 10.01, south: 59.99, east: 10.1, north: 60.01 };
        expect(boxForServer([made], beside)).toBe(beside);
        expect(boxForServer([], around(0.02))).toEqual(around(0.02));
    });

    it('is widened outward to a grid of 0.25 degree when it is large and reaches the circle: the middle is the grid’s', () => {
        // A 37 km wide desktop view with the map following a person at home: centred exactly on the zone's centre.
        const home = { ...made, lat: 60.0371, lon: 10.0613 };
        const view = { west: 10.0613 - 0.33, south: 60.0371 - 0.17, east: 10.0613 + 0.33, north: 60.0371 + 0.17 };
        expect(centre(view)).toEqual({ lon: 10.0613, lat: 60.0371 });
        const sent = boxForServer([home], view)!;
        expect(sent).toEqual({ west: 9.5, south: 59.75, east: 10.5, north: 60.25 });
        // It contains the view and is on the grid, and its middle is the grid's, not the zone's.
        expect(centre(sent)).not.toEqual(centre(view));
        expect(Math.abs(centre(sent).lon - home.lon)).toBeGreaterThan(0.05);
        expect(Math.abs(centre(sent).lat - home.lat)).toBeGreaterThan(0.03);
    });

    it('takes the SHORTER side to say a box is small: a strip 26 km long and 1.3 km high is a street', () => {
        const strip = { west: 10 - 0.24, south: 60 - 0.0058, east: 10 + 0.24, north: 60 + 0.0058 };
        expect(boxForServer([made], strip)).toBeNull();
        // Wide AND tall over 25 km is a region.
        expect(boxForServer([made], around(0.7))).not.toBeNull();
        expect(boxForServer([made], around(0.7))).not.toEqual(around(0.7));
    });

    it('fails closed for a damaged zone: it reaches every box', () => {
        const damaged = { ...made, lat: Number.NaN };
        expect(boxForServer([damaged], { west: 0, south: 0, east: 0.01, north: 0.01 })).toBeNull();
        expect(boxForServer([damaged], { west: 0, south: 0, east: 2, north: 2 })).toEqual({
            west: 0,
            south: 0,
            east: 2,
            north: 2,
        });
    });
});

describe('the form of a box says nothing of a zone (R19)', () => {
    /** A fixed series (mulberry32), so that a failure names the same view every time. */
    const series = (seed: number) => () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };

    it('sends with zones exactly what it sends without them, or nothing, for any view', () => {
        const random = series(306);
        const outcomes = { same: 0, withheld: 0, rounded: 0 };
        for (let i = 0; i < 5000; i++) {
            const zones = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, id) => ({
                id,
                lat: 59.5 + random(),
                // One zone in twenty is damaged on the device: it reaches every box.
                lon: random() < 0.05 ? Number.NaN : 9 + random() * 2,
                radius: 100 + random() * 900,
                shift: { bearing: random() * 360, fraction: 0.3 + random() * 0.3 },
            }));
            // From a street to half the country, each side by itself: strips too.
            const width = 0.002 * 4000 ** random();
            const height = 0.001 * 4000 ** random();
            const west = 9 + random() * 2 - width * random();
            const south = 59.5 + random() - height * random();
            const view = { west, south, east: west + width, north: south + height };

            const without = boxForServer([], view);
            const sent = boxForServer(zones, view);

            expect(without).not.toBeNull();
            if (sent === null) outcomes.withheld++;
            else {
                expect(sent, JSON.stringify({ zones, view })).toEqual(without);
                outcomes.same++;
                if (without !== view) outcomes.rounded++;
            }
        }
        // The property was tried on all three outcomes, not met by sending nothing.
        for (const count of Object.values(outcomes)) expect(count).toBeGreaterThan(200);
    });

    it('rounds a large view to the grid whether or not there is a zone, and leaves a small one exact', () => {
        const large = { west: 10.0613 - 0.33, south: 60.0371 - 0.17, east: 10.0613 + 0.33, north: 60.0371 + 0.17 };
        const small = { west: 10.01, south: 59.99, east: 10.1, north: 60.01 };

        expect(boxForServer([], large)).toEqual({ west: 9.5, south: 59.75, east: 10.5, north: 60.25 });
        expect(boxForServer([], small)).toBe(small);
    });
});

describe('the heatmap region (R30)', () => {
    it('asks the same region on either side of an edge within the same square, even with a grid line in view', () => {
        const near = regionForServer({ west: 9.999, east: 10.003, south: 59.999, north: 60.003 });
        const far = regionForServer({ west: 10.21, east: 10.214, south: 60.21, north: 60.214 });
        expect(near).toEqual(far);
        expect(near).toEqual({ west: 9.875, east: 10.375, south: 59.875, north: 60.375 });
    });

    it('rounds west and south down and keeps the whole view inside without leaving the world', () => {
        expect(regionForServer({ west: -0.02, south: -0.02, east: 0.01, north: 0.01 })).toEqual({
            west: -0.375,
            east: 0.125,
            south: -0.375,
            north: 0.125,
        });
        for (const box of [
            { west: -180, south: -90, east: -179.8, north: -89.95 },
            { west: 179.9, south: 89.4, east: 180, north: 90 },
            { west: -180, south: -90, east: 180, north: 90 },
            { west: 180, south: 90, east: 180, north: 90 },
        ]) {
            const { west, south, east, north } = regionForServer(box);
            expect(west >= -180 && west <= box.west && east >= box.east && east <= 180).toBe(true);
            expect(south >= -90 && south <= box.south && north >= box.north && north <= 90).toBe(true);
            expect(Math.min(east - west, north - south)).toBeGreaterThanOrEqual(0.25);
        }
    });
});

describe('a pitched 3D view’s box (R19)', () => {
    // MapLibre's `getBounds` on a tilted map is the smallest box round the visible ground, up to the horizon: tall and larger than the
    // flat view (a trapezoid's box). The rule tests the box that would be sent, so it can only be wider than the screen, never narrower.
    const home = { ...zone(200, 90, 100), lat: 60.0, lon: 10.0 };
    /** A phone in 3D at zoom 14: 2 km wide at the bottom, 3 km at the top, 12 km of ground from the bottom edge to the horizon. */
    const phone = (south: number) => ({ west: 9.985, south, east: 10.015, north: south + 0.11 });

    it('is not asked about when the zone is in the far part of the picture only: the box is small, so it names a place', () => {
        // Home 9 km ahead of the bottom edge, at the top of the picture.
        expect(boxForServer([home], phone(59.92))).toBeNull();
        // And in the near part, under the person's feet.
        expect(boxForServer([home], phone(59.99))).toBeNull();
    });

    it('is asked about as it is when the zone is outside even the far part', () => {
        const away = phone(60.3);
        expect(boxForServer([home], away)).toBe(away);
    });

    it('is widened to the grid when the tilted view is a region (zoom 11: 26 km wide, 100 km tall), and the grid box holds all of it', () => {
        const region = { west: 9.7, south: 59.4, east: 10.3, north: 60.3 };
        const sent = boxForServer([home], region)!;
        expect(sent).not.toBeNull();
        expect(sent).not.toEqual(region);
        expect(sent.west).toBeLessThanOrEqual(region.west);
        expect(sent.south).toBeLessThanOrEqual(region.south);
        expect(sent.east).toBeGreaterThanOrEqual(region.east);
        expect(sent.north).toBeGreaterThanOrEqual(region.north);
        for (const value of Object.values(sent)) expect(value % 0.25).toBeCloseTo(0, 6);
    });

    it('fails closed for a damaged zone here too: it withholds the whole tilted view', () => {
        expect(boxForServer([{ ...home, radius: Number.NaN }], phone(59.92))).toBeNull();
    });
});

describe('the stretches a zone added later cuts from an uploaded track (R21)', () => {
    const made = zone(200, 0, 100);
    const inside = (from: number) => at(cutCircle(made), 0, from);

    /** A track as the server answers `GET trips/{uuid}?fields=seq`: flat arrays, `seq` among them. */
    function track(places: LatLon[], seq = places.map((_, i) => i)) {
        return { seq, lat: places.map((p) => p.lat), lon: places.map((p) => p.lon) };
    }

    it('is each run of points inside the cut circle, as the seq it starts at and the seq it ends at', () => {
        const far = at(made, 0, 5000);
        const places = [far, far, inside(10), inside(20), inside(30), far, far, inside(40), far];

        expect(stretchesInside(track(places), made, haversine)).toEqual([
            [2, 4],
            [7, 7],
        ]);
    });

    it('speaks in seq, which need not be the index: a stretch the person already deleted leaves a hole', () => {
        const far = at(made, 0, 5000);
        const places = [far, inside(10), inside(20), far];

        expect(stretchesInside(track(places, [0, 1, 5, 6]), made, haversine)).toEqual([[1, 5]]);
    });

    it('is nothing for a track that never comes near, and one stretch for a track that is all inside', () => {
        const far = at(made, 0, 5000);
        expect(stretchesInside(track([far, far]), made, haversine)).toEqual([]);
        expect(stretchesInside(track([inside(1), inside(2), inside(3)]), made, haversine)).toEqual([[0, 2]]);
        expect(stretchesInside(track([]), made, haversine)).toEqual([]);
    });
});
