// Map forecasts and rain always use the same rounded cell. An outing's start and coordinates in Yr links
// also check the whole cell for hidden zones (`resources/js/weather/place.ts`, R46).
import { describe, expect, it } from 'vite-plus/test';
import type { Zone } from '../../resources/js/record/types';
import { cutCircle, newZone } from '../../resources/js/record/zones';
import {
    mapWeatherPlace,
    outingWeatherPlace,
    reachesWeatherCell,
    type WeatherPlace,
} from '../../resources/js/weather/place';
import { haversine } from './record-support';

/** A repeatable series of numbers in [0, 1) (mulberry32). */
function series(seed: number) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const at = (lat: number, lon: number, zoom = 12) => ({ lat, lon, zoom });

/** A zone whose cut circle is around `lat`, `lon` (the shift is drawn, so it is never far from there). */
const zoneAt = (lat: number, lon: number, radius = 200, random: () => number = () => 0) =>
    newZone({ id: 1, lat, lon, radius, random });

/** Whether the cut circle of `zone` reaches any of a dense grid of points of the sent cell, edges included. */
function reachesCell(zone: Zone, place: WeatherPlace) {
    const cut = cutCircle(zone);
    const steps = 40;
    for (let i = 0; i <= steps; i++) {
        for (let j = 0; j <= steps; j++) {
            const point = {
                lat: Number(place.lat) - 0.005 + (0.01 * i) / steps,
                lon: Number(place.lon) - 0.005 + (0.01 * j) / steps,
            };
            if (haversine(cut, point) <= cut.radius) return true;
        }
    }
    return false;
}

/** The middle of the cell a coordinate is in. */
const exactly = (value: number) => Math.round(value * 100) / 100;

/**
 * Whether `zone` comes within the margin `zonesReach` keeps (5 % of the radius and 50 m, and 1 m for the other ruler) of the
 * cell around `lat`, `lon`.
 */
function comesNear(zone: Zone, lat: number, lon: number) {
    const cut = cutCircle(zone);
    const clamp = (value: number, middle: number) => Math.min(middle + 0.005, Math.max(middle - 0.005, value));
    return haversine(cut, { lat: clamp(cut.lat, lat), lon: clamp(cut.lon, lon) }) <= cut.radius * 1.05 + 51;
}

describe('the place the weather is asked for', () => {
    it('is the cell of two decimals around what is looked at, never the spot', () => {
        expect(mapWeatherPlace(at(61.50423, 8.73161), [])).toEqual({ lat: '61.50', lon: '8.73' });
        // The same form where a decimal would be left out by writing the number.
        expect(mapWeatherPlace(at(60, 11.0004), [])).toEqual({ lat: '60.00', lon: '11.00' });
        // Jan Mayen, west of Greenwich.
        expect(mapWeatherPlace(at(70.98, -8.4951), [])).toEqual({ lat: '70.98', lon: '-8.50' });
    });

    it('is nothing while the zones are not known', () => {
        expect(mapWeatherPlace(at(61.5, 8.73), null)).toBeNull();
        expect(outingWeatherPlace(at(61.5, 8.73), null)).toBeNull();
    });

    it('is nothing below zoom 8, or with no zoom', () => {
        expect(mapWeatherPlace(at(61.5, 8.73, 7.99), [])).toBeNull();
        expect(mapWeatherPlace(at(61.5, 8.73, Number.NaN), [])).toBeNull();
        expect(mapWeatherPlace(at(61.5, 8.73, 8), [])).not.toBeNull();
    });

    it('is nothing outside Norway', () => {
        expect(mapWeatherPlace(at(59.33, 18.07), [])).toBeNull(); // Stockholm
        expect(mapWeatherPlace(at(55.68, 12.57), [])).toBeNull(); // Copenhagen
        expect(mapWeatherPlace(at(78.22, 15.65), [])).not.toBeNull(); // Longyearbyen
    });

    it('keeps the map cell in a saved zone and withholds the outing and Yr coordinates', () => {
        const zones = [zoneAt(61.5101, 8.7401)];
        const inside = at(61.5101, 8.7401);
        expect(mapWeatherPlace(inside, zones)).toEqual({ lat: '61.51', lon: '8.74' });
        expect(reachesWeatherCell(zones, inside)).toBe(true);
        expect(outingWeatherPlace(inside, zones)).toBeNull();
        expect(outingWeatherPlace(at(61.5401, 8.7401), zones)).toEqual({ lat: '61.54', lon: '8.74' });
    });

    it('tests the whole cell, not the point looked at', () => {
        // The point is 0.004 degrees of latitude (445 m) from the zone, outside its circle; its cell is not.
        const zone = zoneAt(61.514, 8.74, 100);
        expect(haversine(cutCircle(zone), { lat: 61.5061, lon: 8.74 })).toBeGreaterThan(cutCircle(zone).radius);
        const edge = at(61.5061, 8.74);
        expect(mapWeatherPlace(edge, [zone])).toEqual({ lat: '61.51', lon: '8.74' });
        expect(reachesWeatherCell([zone], edge)).toBe(true);
        expect(outingWeatherPlace(edge, [zone])).toBeNull();
    });

    it('withholds outing starts and Yr coordinates everywhere when a stored zone is damaged', () => {
        const damaged = { ...zoneAt(61.5, 8.7), radius: Number.NaN };
        expect(reachesWeatherCell([damaged], at(70, 25))).toBe(true);
        expect(outingWeatherPlace(at(70, 25), [damaged])).toBeNull();
    });

    it.each([
        { where: 'southern Norway', south: 59, north: 62, west: 7, east: 11 },
        { where: 'Jan Mayen, west of Greenwich', south: 70.8, north: 71.2, west: -9.1, east: -7.9 },
    ])(
        'always rounds the map cell in $where and withholds only overlapping outing cells',
        ({ south, north, west, east }) => {
            const random = series(325);
            const counts = { exact: 0, nothing: 0 };
            for (let run = 0; run < 600; run++) {
                const lat = south + random() * (north - south);
                const lon = west + random() * (east - west);
                // Near the place, so that both answers occur.
                const zones = Array.from({ length: Math.floor(random() * 4) }, (_, i) =>
                    newZone({
                        id: i + 1,
                        lat: lat + (random() - 0.5) * 0.04,
                        lon: lon + (random() - 0.5) * 0.08,
                        radius: 100 + random() * 900,
                        random,
                    }),
                );
                const point = at(lat, lon);
                expect(mapWeatherPlace(point, zones)).toEqual({
                    lat: exactly(lat).toFixed(2),
                    lon: exactly(lon).toFixed(2),
                });
                const place = outingWeatherPlace(point, zones);
                const seen = JSON.stringify({ lat, lon, zones });
                if (!place) {
                    counts.nothing++;
                    // Silence only where a zone comes to the cell.
                    expect(
                        zones.some((zone) => comesNear(zone, exactly(lat), exactly(lon))),
                        seen,
                    ).toBe(true);
                    continue;
                }
                counts.exact++;
                expect(place.lat).toMatch(/^-?\d+\.\d{2}$/);
                expect(place.lon).toMatch(/^-?\d+\.\d{2}$/);
                for (const zone of zones) expect(reachesCell(zone, place), seen).toBe(false);
                expect([Number(place.lat), Number(place.lon)], seen).toEqual([exactly(lat), exactly(lon)]);
            }
            expect(Math.min(counts.exact, counts.nothing)).toBeGreaterThan(20);
        },
    );
});
