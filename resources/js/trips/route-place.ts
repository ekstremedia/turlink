// Where a walker is on the route that was planned, in numbers, for the words beside the map of a live walk
// (`PublicWalkMap.vue`): only what that map draws goes in.
import { metresApart } from './drawn';
import type { XY } from './public-walk';

/** So near to the route somebody is on it, as for a route that is followed (`docs/map-screen.md`). */
const ON_M = 50;
/** Two places on the route further apart along it than this are different places. */
const SAME_M = 200;

/**
 * How far `at` is from the route and, on it, how far along. `alongM` is `null` off the route, and where the route comes by the
 * same place more than once, as on a way out and back: which time it is cannot be told from the place alone.
 */
export function placeOnRoute(
    route: readonly XY[][],
    at: readonly [number, number],
): { awayM: number; alongM: number | null; lengthM: number } | null {
    const narrow = Math.cos((at[1] * Math.PI) / 180);
    let [awayM, alongM, lengthM] = [Infinity, 0, 0];
    const near: number[] = [];
    for (const line of route) {
        for (let i = 1; i < line.length; i++) {
            const [a, b] = [line[i - 1]!, line[i]!];
            const [dx, dy] = [(b[0] - a[0]) * narrow, b[1] - a[1]];
            const long = dx * dx + dy * dy;
            const share = long ? ((at[0] - a[0]) * narrow * dx + (at[1] - a[1]) * dy) / long : 0;
            const part = Math.min(1, Math.max(0, share));
            const off = metresApart(at, [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part]);
            const legM = metresApart(a, b);
            const along = lengthM + legM * part;
            if (off <= ON_M) near.push(along);
            if (off < awayM) [awayM, alongM] = [off, along];
            lengthM += legM;
        }
    }
    if (awayM === Infinity) return null;
    const once = awayM <= ON_M && near.every((along) => Math.abs(along - alongM) <= SAME_M);
    return { awayM: awayM <= ON_M ? 0 : awayM, alongM: once ? alongM : null, lengthM };
}
