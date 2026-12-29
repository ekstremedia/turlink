// The height profile's drawing (R36), as plain numbers: the paths of the line and of the area under it, in a box of
// `PROFILE_WIDTH` by `PROFILE_HEIGHT` that the component stretches to its place (the stroke is not scaled). The samples are the
// walk's heights, at most 300 (`format.ts`, `profileSamples`); the route panel can supply the distance fraction of each sample.

/** The box the paths are in; the component's SVG is stretched from it. */
export const PROFILE_WIDTH = 300;
export const PROFILE_HEIGHT = 100;

/** Where the lowest and the highest sample sit, as a part of the height from the top: the line never touches the edges. */
const LOW_AT = 0.83;
const HIGH_AT = 0.13;

/** Vertical position in the plot, shared with its interactive cursor. A flat walk still spans at least one metre. */
export function profileLevel(height: number, low: number, high: number): number {
    return LOW_AT - (LOW_AT - HIGH_AT) * ((height - low) / Math.max(1, high - low));
}

/** The line (`M x y L x y …`) and the area (the line, closed along the bottom) of at least two samples. */
export function profilePaths(
    samples: readonly number[],
    fractions?: readonly number[],
): { line: string; area: string } {
    const low = Math.min(...samples);
    const high = Math.max(...samples);
    const last = Math.max(1, samples.length - 1);
    const round = (value: number) => Math.round(value * 100) / 100;
    const line = samples
        .map((height, i) => {
            const x = round((fractions?.[i] ?? i / last) * PROFILE_WIDTH);
            const y = round(PROFILE_HEIGHT * profileLevel(height, low, high));
            return `${i === 0 ? 'M' : 'L'}${x} ${y}`;
        })
        .join('');
    return { line, area: `${line}L${PROFILE_WIDTH} ${PROFILE_HEIGHT}L0 ${PROFILE_HEIGHT}Z` };
}
