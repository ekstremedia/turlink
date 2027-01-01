// The parts of a route that is in parts (`docs/route-catalogue.md`, "Shape"). One that is chosen is
// looked at as a route of its own: its preview is made here from the route's, so that what follows, turns and pictures a
// route does the same for a part.
import type { PreviewAnswer } from './contract';

export type Part = NonNullable<PreviewAnswer['sections']>[number];
/** Lines of `[lon, lat]`, apart from each other. */
type Lines = Part['lines'];

/** `[west, south, east, north]` of some lines. */
export function boundsOf(lines: number[][][]): [number, number, number, number] {
    const bounds: [number, number, number, number] = [180, 90, -180, -90];
    for (const line of lines)
        for (const point of line) {
            const lon = point[0]!;
            const lat = point[1]!;
            bounds[0] = Math.min(bounds[0], lon);
            bounds[1] = Math.min(bounds[1], lat);
            bounds[2] = Math.max(bounds[2], lon);
            bounds[3] = Math.max(bounds[3], lat);
        }
    return bounds;
}

/** What is looked at: the route as it was answered, or with `part` that part of it as a route of its own. */
export function lookedAt(preview: PreviewAnswer, part: number | null): PreviewAnswer {
    const chosen = part === null ? undefined : preview.sections?.[part];
    if (!chosen) return preview;
    const { shape, length_m, crossing, crossing_m, follow, follow_reason, lines } = chosen;
    const told = { shape, sections: 1, length_m, crossing, crossing_m, follow, follow_reason };
    return {
        ...preview,
        result: { ...preview.result, ...told, bounds: boundsOf(lines) },
        preview: { lines, partial: false },
    };
}

/** What following a route, or one part of it, is told apart by. */
export const followedId = (id: string, part: number | null) => (part === null ? id : `${id}#${part}`);

/** Some lines as a row's small picture: whole units in a square of 240, y down, in true proportions. */
export function drawingOf(lines: Lines): number[][] {
    const [west, south, east, north] = boundsOf(lines);
    const across = Math.cos((((south + north) / 2) * Math.PI) / 180);
    const [width, height] = [(east - west) * across, north - south];
    const scale = 240 / Math.max(width, height, 1e-9);
    return lines.map((line) =>
        line.flatMap(([lon, lat]) => [
            Math.round((240 - width * scale) / 2 + (lon - west) * across * scale),
            Math.round((240 - height * scale) / 2 + (north - lat) * scale),
        ]),
    );
}

/** The route's whole line cut into its told parts, which come first in it: `counts` lines each. */
export function cut<T>(lines: T[], counts: readonly number[]): T[][] {
    let at = 0;
    return counts.map((count) => lines.slice(at, (at += count)));
}
