// Types for the parts of `terrain.mjs` that TypeScript tests use (the browser tests read the fixture's heights with it).

/** The height in metres, to a decimetre, at each place, read from the committed terrain archive. */
export function sampleHeights(
    points: ReadonlyArray<{ lat: number; lon: number }>,
    archivePath?: string,
): Promise<number[]>;
