// What a fit of the live map frames (R38, R37), as `[lon, lat]` places. Kept apart from the map so that the choice can be tested
// without a browser: the map only turns the places into bounds.

/** Choose the copy of this longitude nearest to a previous point, across the antimeridian. */
export function nearestLongitude(lon: number, previous: number) {
    return lon + Math.round((previous - lon) / 360) * 360;
}

/** Lines of `[lon, lat]`. */
export type Lines = Array<Array<[number, number]>>;

/**
 * The places a fit frames, in R38's order: the lines asked for (the trip just saved, R37) if there are any, else the walk, else
 * the trip in review, else the route being followed with the position, else every track shown with the position, else the
 * position. Empty when there is nothing to frame.
 */
export function framePlaces(from: {
    walk: Lines;
    review?: Lines | null;
    route?: Lines | null;
    tracks: Lines;
    position: { lon: number; lat: number } | null;
    only?: Lines;
}): Array<[number, number]> {
    const only = from.only?.flat() ?? [];
    if (only.length > 0) return only;
    const walk = from.walk.flat();
    if (walk.length > 0) return walk;
    const review = from.review?.flat() ?? [];
    if (review.length > 0) return review;
    return [
        ...(from.route?.length ? from.route : from.tracks).flat(),
        ...(from.position ? [[from.position.lon, from.position.lat] as [number, number]] : []),
    ];
}
