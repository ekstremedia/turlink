// The link between the map's playback and the graph's cursor, in both directions.
//
// Graph to map: a cursor the visitor moves on the graph is a violet marker on the map (kart3d's
// `setCursor`), which never moves the camera or the playhead.
// Map to graph: during playback kart3d reports a `frame` for every frame it draws, and the graph's
// cursor follows the playhead. A frame is applied as it arrives: kart3d reports it from inside its own
// animation frame, so waiting for the next one showed it a frame late. What reads the cursor is
// drawn once however many moves come at once.
// The graph's marker on the map gives way to the playhead while it plays, and comes back where the
// graph's cursor is once kart3d hides the playhead (a stop, a new route).
//
// Both ends speak DISTANCE along the trip, never a point index: a trip that goes out and comes
// back over the same places has two points at one coordinate, and only the distance says which
// pass is meant. The distance is the fraction of the route's length times our own length, not
// kart3d's `progress_m`, so a difference in how the two measure (kart3d resamples the route for its
// flyover) never moves the cursor off the end of the graph: the fraction is 1 at the end of both.
// The other way, our metres are scaled to kart3d's (`scale` below) when it holds a thinned copy of a big track.
//
// This file knows no MapLibre and no DOM, so it runs under jsdom with a fake viewer.
import type { CursorTarget, FlyoverFrame } from 'kart3d/route';
import type { TripCursor } from '../gpx/cursor';

/** The part of a route viewer this link uses, so a test can give it a fake. */
export interface LinkedViewer {
    on(event: 'frame', listener: (frame: FlyoverFrame | null) => void): () => void;
    setCursor(target: CursorTarget | null): void;
}

/** The two functions that schedule work for the next animation frame: the browser's, or a test's. */
export interface FrameClock {
    request(callback: () => void): number;
    cancel(handle: number): void;
}

/** The browser's animation frames. */
export const animationFrames: FrameClock = {
    request: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle),
};

/** A function that keeps the latest value it is given and passes it on at most once per animation frame. */
export function perFrame<T>(apply: (value: T) => void, clock: FrameClock = animationFrames) {
    let latest: { value: T } | null = null;
    let handle = 0;
    return {
        /** Keeps `value`, and asks for a frame if none is waiting. */
        push(value: T) {
            latest = { value };
            if (handle === 0) {
                handle = clock.request(() => {
                    handle = 0;
                    const next = latest!;
                    latest = null;
                    apply(next.value);
                });
            }
        },
        /** Drops what is waiting, as a page does when it goes away. */
        cancel() {
            if (handle !== 0) clock.cancel(handle);
            handle = 0;
            latest = null;
        },
    };
}

/**
 * Where on our track a frame is, in metres, or null for a frame that says nothing about the
 * playhead: none at all (the marker is hidden), or one at the very start of a flyover that is not
 * playing (before the first play and after stop, which must not drag the cursor to the start).
 */
export function frameDistance(frame: FlyoverFrame | null, lengthM: number, scale = 1): number | null {
    if (!frame || (!frame.playing && frame.progress_m <= 0)) return null;
    // `progress_m` is in kart3d's metres: `scale` of them for each of ours (see `linkCursor`).
    const fraction = Number.isFinite(frame.fraction)
        ? frame.fraction
        : lengthM > 0
          ? frame.progress_m / scale / lengthM
          : 0;
    return Math.min(1, Math.max(0, fraction)) * lengthM;
}

/**
 * Ties `viewer` and `cursor` together for a track `lengthM` metres long, and returns the function
 * that undoes it. `lengthM` may be a function, for a track that an edit makes longer or shorter: it is
 * asked for at each frame.
 *
 * `scale` is how many of kart3d's metres make one of ours: 1 when kart3d has the whole track, less
 * when it was given a thinned copy, whose corners are cut and which is a little shorter. kart3d counts
 * a cursor's `distance` along the route it was given, so our metres are multiplied by `scale` on the
 * way to it; a fraction (what a frame reports) needs no scaling. Like `lengthM` it may be a function.
 */
export function linkCursor(
    viewer: LinkedViewer,
    cursor: TripCursor,
    lengthM: number | (() => number),
    scale: number | (() => number) = 1,
): () => void {
    const scaleNow = () => (typeof scale === 'function' ? scale() : scale);
    let linked = true;
    // Whether the map has the graph's marker.
    let marked = false;
    const mark = (metres: number | null) => {
        marked = metres !== null;
        viewer.setCursor(metres === null ? null : { distance: metres * scaleNow() });
    };
    const stopFrames = viewer.on('frame', (frame) => {
        if (!frame) {
            // In a microtask: `viewer.stop()` clears the host's marker after it has sent this.
            queueMicrotask(() => {
                if (linked && cursor.distance.value !== null) mark(cursor.distance.value);
            });
            return;
        }
        if (frame.playing && marked) mark(null);
        const metres = frameDistance(frame, typeof lengthM === 'function' ? lengthM() : lengthM, scaleNow());
        if (metres !== null) cursor.fromMap(metres, frame.playing);
    });
    const stopGraph = cursor.onGraphMove(mark);
    return () => {
        linked = false;
        stopFrames();
        stopGraph();
    };
}
