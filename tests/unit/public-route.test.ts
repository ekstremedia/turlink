// A viewer may receive safe line segments, never timestamps, a location in a hidden zone or the previous link's credentials.
import { describe, expect, it } from 'vite-plus/test';
import { canShareRoute, publicRoute, publicWalkCode } from '../../resources/js/record/public-route';
import type { Lines } from '../../resources/js/trips/api';

describe('a public walk credential', () => {
    const legacy = 'b'.repeat(64);
    const short = 'xY_-' + '0'.repeat(18);

    it('prefers a 22-character URL-safe code and accepts a legacy-only response', () => {
        expect(publicWalkCode({ public_short_code: short, public_code: legacy })).toBe(short);
        expect(publicWalkCode({ public_short_code: short })).toBe(short);
        expect(publicWalkCode({ public_code: legacy })).toBe(legacy);
        expect(publicWalkCode({ public_code: 'z'.repeat(64) })).toBeUndefined();
        expect(publicWalkCode({ public_code: legacy.slice(1) })).toBeUndefined();
    });

    it.each([null, 1, '', short.slice(1), short + 'y', '/' + short.slice(1), 'ø' + short.slice(1)])(
        'never falls back after an invalid short credential (%s)',
        (value) => expect(publicWalkCode({ public_short_code: value, public_code: legacy })).toBeUndefined(),
    );
});

describe('a plan for public viewers', () => {
    const zone = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 0, fraction: 0.5 } };

    it('preserves breaks and discards metadata, isolated points and hidden edges', () => {
        const lines = [
            [
                [7, 60, 250],
                [8, 60],
                [10, 60],
                [11, 60],
                [12, 60],
            ],
            [[14, 60]],
            [
                [15, 60],
                [16, 60],
            ],
        ] as Lines;
        expect(publicRoute(lines, [zone])).toBe('[[[7,60],[8,60]],[[11,60],[12,60]],[[15,60],[16,60]]]');
        expect(publicRoute(lines, [{ ...zone, radius: NaN }])).toBeUndefined();
        expect(canShareRoute(null)).toBe(false);
        expect(canShareRoute(undefined)).toBe(false);
    });

    it('rejects a missing or invalid plan, including coordinates JSON would silently turn into null', () => {
        expect(publicRoute([], [])).toBeUndefined();
        expect(publicRoute([[[1, 2]]], [])).toBeUndefined();
        for (const point of [
            [181, 60],
            [-181, 0],
            [0, 91],
            [10, -91],
            [NaN, 12],
            [12, Infinity],
        ] as Lines[number]) {
            expect(publicRoute([[[1, 2], [3, 4], point]], [])).toBeUndefined();
        }
    });

    it('cuts a zone that wraps across the date line as well as edges crossing the line', () => {
        const zones = [{ ...zone, lon: 179.9999 }];
        const wrapped: Lines = [
            [
                [-179.9999, 60],
                [-179, 60],
            ],
        ];
        const crossing: Lines = [
            [
                [179, 60],
                [-179, 60],
            ],
        ];
        expect(publicRoute(wrapped, zones)).toBeUndefined();
        expect(publicRoute(crossing, zones)).toBeUndefined();
    });

    it('bounds the whole plan by both the point count and the encoded byte count', () => {
        const full = Array.from({ length: 8000 }, (_, i): [number, number] => [i / 100, 60]);
        expect(publicRoute([full], [])).toBe(JSON.stringify([full]));
        expect(
            publicRoute(
                [
                    full,
                    [
                        [12, 59],
                        [12, 60],
                    ],
                ],
                [],
            ),
        ).toBeUndefined();
        const large = full.map(([x]): [number, number] => [x + 0.123456789012345, 60.12345678901234]);
        expect(JSON.stringify([large]).length).toBeGreaterThan(256_000);
        expect(publicRoute([large], [])).toBeUndefined();
    });
});
