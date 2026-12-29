// What may go out with an explicit public walk link, and which credential the recorder keeps on screen.
import type { Follow } from '../trips/types';
import type { Zone } from './types';
import { zonesReach } from './zones';

/** What a public link can show. `public_mask` is the sum of the parts chosen (`docs/app-api.md`, "Public live walks"). */
export const PUBLIC_PARTS = {
    TRAIL: 1,
    POSITION: 2,
    SUMMARY: 4,
    GRAPHS: 8,
    NAME: 16,
    USERNAME: 32,
    /** The picture in link previews. It needs the trail. */
    PICTURE: 64,
};
/** The parts that show something of the walk. A link needs at least one of them. */
export const PUBLIC_WALK_PARTS =
    PUBLIC_PARTS.TRAIL | PUBLIC_PARTS.POSITION | PUBLIC_PARTS.SUMMARY | PUBLIC_PARTS.GRAPHS;

/** Following another person's trip gives no right to publish its line. */
export function canShareRoute(
    follow: Follow | null | undefined,
): follow is Follow & { source: 'trip' | 'outing'; shared?: false } {
    return !!follow && !follow.shared && (follow.source === 'trip' || follow.source === 'outing');
}

/** Older servers return just the original credential. Never downgrade a malformed short one. */
export function publicWalkCode(body: Record<string, unknown> | undefined): string | undefined {
    if (!body) return;
    if ('public_short_code' in body) {
        const code = body.public_short_code;
        return typeof code === 'string' && /^[A-Za-z0-9_-]{22}$/.test(code) ? code : undefined;
    }
    const code = body.public_code;
    return typeof code === 'string' && /^[a-f0-9]{64}$/.test(code) ? code : undefined;
}

/** Encode only safe, contiguous edges of the chosen plan. Keep the limits in sync with public_route.rs. */
export function publicRoute(segments: Follow['segments'], zones: readonly Zone[]): string | undefined {
    const lines: Follow['segments'] = [];
    // zonesReach measures a flat box. A zone near ±180° can reach a point on the other side of the date line.
    const cuts = zones.flatMap((zone) => [zone, { ...zone, lon: zone.lon + (zone.lon < 0 ? 360 : -360) }]);
    let count = 0;
    for (const segment of segments) {
        let previous: [number, number] | undefined;
        let line: [number, number][] | undefined;
        for (const [lon, lat] of segment) {
            if (
                ++count > 8000 ||
                !Number.isFinite(lon) ||
                Math.abs(lon) > 180 ||
                !Number.isFinite(lat) ||
                Math.abs(lat) > 90
            )
                return;
            const point: [number, number] = [lon, lat];
            if (previous) {
                const [x, y] = previous;
                // Two safe endpoints can still cross a zone. Never bridge the gap after a cut.
                const box = {
                    west: Math.min(x, lon),
                    east: Math.max(x, lon),
                    south: Math.min(y, lat),
                    north: Math.max(y, lat),
                };
                if (cuts.length && (box.east - box.west > 180 || zonesReach(cuts, box))) line = undefined;
                else {
                    if (!line) {
                        line = [previous];
                        lines.push(line);
                    }
                    line.push(point);
                }
            }
            previous = point;
        }
    }
    if (!lines.length) return;
    // Only numbers and JSON punctuation remain, so each character is one byte.
    const encoded = JSON.stringify(lines);
    return encoded.length <= 256_000 ? encoded : undefined;
}
