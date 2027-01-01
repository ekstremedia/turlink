// What is drawn along a route that is followed (R27): the stretches that have been walked, and the way from the person to a goal.
//
// The core has the whole line and says places on it in metres along it. The map has a lighter one (`routes/follow.ts`), somewhat
// shorter, and of an outing that comes back the same way only the way out. So a place is found on the drawn line near where its
// share of the length puts it, by the place itself, and what is cut out of that line lies exactly on it.
import type { AlongRoute, ToGoal, WalkedEnd } from '../record/core';
import type { Lines } from './api';

type Point = Lines[number][number];
type Stretch = [number, number];

const DEGREE_M = 111_195;
/** So far from where its share of the length puts it a place may lie: of the line's length, and in metres. */
const SEARCH_SHARE = 0.03;
const SEARCH_M = 100;
/**
 * Two places on the line that are as near as this to one another's distance are equally near: the drawn line
 * is this far from the whole one.
 */
const ALIKE = 1 / DEGREE_M;

export interface DrawnRoute {
    /** The walked stretches, cut out of the drawn line. */
    walked(stretches: ReadonlyArray<[AlongRoute, AlongRoute]>): Lines;
    /** From where the person is to the goal, in the direction they go. Of a way out and back only the leg they are on. */
    towards(from: AlongRoute, goal: ToGoal): Lines;
}

/**
 * What has been walked of a route that is followed as its lines: each stretch is cut out of its own.
 * `lengths` are the whole lines'.
 */
export function drawnLines(lines: Lines, lengths: readonly number[]) {
    const made: DrawnRoute[] = [];
    const drawn = (at: number) =>
        (made[at] ??= drawnRoute([lines[at]!], lengths[at]!, { closed: false, returns: false }));
    return {
        walked(stretches: ReadonlyArray<[WalkedEnd, WalkedEnd]>): Lines {
            const byLine = new Map<number, Array<[WalkedEnd, WalkedEnd]>>();
            for (const stretch of stretches) {
                const { line } = stretch[0];
                if (!byLine.get(line)?.push(stretch)) byLine.set(line, [stretch]);
            }
            return [...byLine].flatMap(([line, walked]) => drawn(line).walked(walked));
        },
    };
}

export function drawnRoute(
    segments: Lines,
    lengthM: number,
    { closed, returns }: { closed: boolean; returns: boolean },
): DrawnRoute {
    /**
     * Each leg: its two ends, and the metres along the drawn line where it begins and ends. A break between segments adds none.
     */
    const legs: Array<{ a: Point; b: Point; from: number; to: number }> = [];
    let drawnM = 0;
    for (const line of segments) {
        for (let i = 1; i < line.length; i++) {
            const [a, b] = [line[i - 1]!, line[i]!];
            const narrow = Math.cos((a[1] * Math.PI) / 180);
            const long = Math.hypot((b[0] - a[0]) * narrow, b[1] - a[1]) * DEGREE_M;
            legs.push({ a, b, from: drawnM, to: drawnM + long });
            drawnM += long;
        }
    }
    /** What the drawn line shows of the route: all of it, or the way out. */
    const shownM = returns ? lengthM / 2 : lengthM;
    const back = (alongM: number) => returns && alongM > shownM;

    /** The metres along the drawn line of a place on the route. */
    function find({ alongM, lat, lon }: AlongRoute): number {
        const near = ((back(alongM) ? lengthM - alongM : alongM) / shownM) * drawnM;
        const reach = SEARCH_M + SEARCH_SHARE * drawnM;
        const narrow = Math.cos((lat * Math.PI) / 180);
        let [best, found] = [Infinity, Math.min(drawnM, Math.max(0, near))];
        for (const { a, b, from, to } of legs) {
            if (to < near - reach || from > near + reach) continue;
            const [ax, ay] = [(a[0] - lon) * narrow, a[1] - lat];
            const [dx, dy] = [(b[0] - a[0]) * narrow, b[1] - a[1]];
            const long = dx * dx + dy * dy;
            const share = long ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / long)) : 0;
            const away = Math.hypot(ax + share * dx, ay + share * dy);
            const spot = from + share * (to - from);
            // Where the line passes one place twice, as a small ring does at its ends, it is the time the metres say.
            const alike = away <= best + ALIKE && Math.abs(spot - near) < Math.abs(found - near);
            if (away < best - ALIKE || alike) found = spot;
            best = Math.min(best, away);
        }
        return found;
    }

    /** The drawn line from `from` to `to`, in its own pieces. */
    function cut(from: number, to: number): Lines {
        const pieces: Point[][] = [];
        let end: Point | undefined;
        for (const leg of legs) {
            if (leg.to <= from || leg.from >= to) continue;
            const long = leg.to - leg.from;
            const at = (metres: number): Point => {
                const share = Math.min(1, Math.max(0, (metres - leg.from) / long));
                if (share === 0) return leg.a;
                if (share === 1) return leg.b;
                return [leg.a[0] + share * (leg.b[0] - leg.a[0]), leg.a[1] + share * (leg.b[1] - leg.a[1])];
            };
            // The next leg of the same piece begins at the very point the last one ended.
            if (leg.a !== end) pieces.push([at(from)]);
            pieces.at(-1)!.push(at(to));
            end = leg.b;
        }
        return pieces;
    }
    const reversed = (lines: Lines): Lines => lines.map((line) => [...line].reverse()).reverse();

    return {
        walked(stretches) {
            const shown = stretches
                .map(([from, to]): Stretch => {
                    const ends: Stretch = [find(from), find(to)];
                    // One that goes round the turn has been out to it.
                    if (!back(from.alongM) && back(to.alongM)) return [Math.min(...ends), drawnM];
                    return [Math.min(...ends), Math.max(...ends)];
                })
                .sort((one, other) => one[0] - other[0]);
            // Out and back over the same ground is drawn once: twice would be twice as pale.
            const joined: Stretch[] = [];
            for (const [from, to] of shown) {
                const last = joined.at(-1);
                if (last && from <= last[1]) last[1] = Math.max(last[1], to);
                else joined.push([from, to]);
            }
            return joined.flatMap(([from, to]) => cut(from, to));
        },
        towards(from, goal) {
            const [here, there] = [find(from), find({ alongM: goal.atM, lat: goal.lat, lon: goal.lon })];
            if (returns) {
                const [homeward, past] = [back(from.alongM), back(goal.atM)];
                // The goal is on the other leg: over the turn, whichever way.
                if (homeward !== past) return cut(here, drawnM);
                return there >= here ? cut(here, there) : reversed(cut(there, here));
            }
            if (goal.forwards)
                return there >= here || !closed ? cut(here, there) : [...cut(here, drawnM), ...cut(0, there)];
            return there <= here || !closed
                ? reversed(cut(there, here))
                : [...reversed(cut(0, here)), ...reversed(cut(there, drawnM))];
        },
    };
}

/** Which way it is from one place to another nearby, in degrees clockwise from north. */
export function bearingTo(from: { lat: number; lon: number }, to: { lat: number; lon: number }): number {
    const east = (to.lon - from.lon) * Math.cos((from.lat * Math.PI) / 180);
    return (Math.atan2(east, to.lat - from.lat) * 180) / Math.PI;
}

const EIGHTHS = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const;

/** The eighth of the compass a bearing of so many degrees is in, for who is told it in words (`map.follow.towards.`). */
export const eighthOf = (bearing: number) => EIGHTHS[((Math.round(bearing / 45) % 8) + 8) % 8]!;

/** How far it is between two `[lon, lat]` near each other. */
export function metresApart([lon, lat]: readonly [number, number], [toLon, toLat]: readonly [number, number]): number {
    return Math.hypot((toLon - lon) * Math.cos((lat * Math.PI) / 180), toLat - lat) * DEGREE_M;
}
