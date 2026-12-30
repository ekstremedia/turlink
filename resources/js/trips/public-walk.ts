// Only already-authorized measurements arrive here. The end of a line is never a marker.
export type XY = [number, number];
type Sample = [number, number | null, number | null];
interface Measures {
    distance: number;
    duration?: number;
    moving?: number;
    up?: number;
    down?: number;
    speed?: number;
    height?: number;
}
export interface Block {
    path?: { join: boolean; segments: XY[][] };
    stats?: Measures;
    graphs?: Sample[][];
}
export interface Snapshot {
    version: number;
    server_ms: number;
    valid_until_ms: number;
    /** When the walker's phone was last heard, once it has been silent for a while. The link waits for it. */
    silent_since_ms?: number;
    name?: string;
    /** Independent of display name. Existing name-only grants reveal no handle. */
    username?: string;
    public_viewers?: number;
    /** Included on a full display only. Never join a break in the planned route. */
    public_route?: XY[][];
    position?: { lon: number; lat: number; t: number };
    reset: boolean;
    replace_last: boolean;
    chunks: Block[];
}
export function mergeBlocks(previous: Block[], update: Snapshot) {
    if (update.reset) return update.chunks;
    if (!update.replace_last && !update.chunks.length) return previous;
    return [...(update.replace_last ? previous.slice(0, -1) : previous), ...update.chunks];
}
export function pathLines(blocks: Block[]) {
    const lines: XY[][] = [];
    for (const block of blocks) {
        const path = block.path;
        if (!path) continue;
        for (const [i, line] of path.segments.entries()) {
            if (!i && path.join && lines.length) lines[lines.length - 1].push(...line);
            else lines.push([...line]);
        }
    }
    return lines;
}
export function totals(blocks: Block[]) {
    const parts = blocks.flatMap((b) => (b.stats ? [b.stats] : []));
    const latest = parts.at(-1);
    if (!latest) return;
    const sum = (key: keyof Measures) => {
        const values = parts.flatMap((part) => (part[key] === undefined ? [] : [part[key]]));
        return values.length ? values.reduce((x, y) => x + y, 0) : undefined;
    };
    return {
        distance: sum('distance') ?? 0,
        duration: sum('duration'),
        moving: sum('moving'),
        up: sum('up'),
        down: sum('down'),
        height: latest.height,
        speed: latest.speed,
    };
}
export function plot(blocks: Block[], column: 1 | 2) {
    let distance = 0;
    let min = Infinity,
        max = -Infinity;
    const runs: XY[][] = [];
    for (const segment of blocks.flatMap((b) => b.graphs ?? [])) {
        let run: XY[] = [];
        for (const point of segment) {
            const value = point[column];
            if (value === null) {
                run = [];
                continue;
            }
            if (!run.length) runs.push(run);
            run.push([distance + point[0], value]);
            min = Math.min(min, value);
            max = Math.max(max, value);
        }
        distance += segment.at(-1)?.[0] ?? 0;
    }
    // A speed needs two fixes. A single measured speed cannot draw a profile yet.
    if (!distance || !runs.length || (runs.length === 1 && runs[0].length < 2)) return;
    return {
        min,
        max,
        path: runs
            .map((run) => {
                const points = run.map(([x, y]) => {
                    const height = min === max ? 34 : 64 - ((y - min) / (max - min)) * 60;
                    return (2 + (x / distance) * 316).toFixed(1) + ' ' + height.toFixed(1);
                });
                // Preserve isolated samples as round dots without drawing across a gap.
                return 'M' + points.join(' L') + (points.length === 1 ? ' l0 0' : '');
            })
            .join(' '),
    };
}
