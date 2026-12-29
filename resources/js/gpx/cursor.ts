// The cursor the graph and the map share: one place along the trip, in metres from its start.
//
// Two things move it. The visitor does, on the graph (a pointer, a finger, the arrow keys), and the
// map should then mark the place; or the map's playback does, once per animation frame, and the
// graph should then follow. The two directions are kept apart so neither echoes into the other: a
// move from the graph is announced to listeners (the map draws its marker), a move from the map is
// not (the graph is just told where it is).
//
// The distance is a single signal. Setting it from the map updates the few things that read it
// (the cursor line, the dot, the readout) and never re-renders a page.
import { shallowRef, type ShallowRef } from 'vue';

/** A place along the trip, as the graph and the map each need to read and move it. */
export interface TripCursor {
    /** Metres along the trip the cursor is at; null until something first points. */
    distance: ShallowRef<number | null>;
    /**
     * The visitor moved the cursor on the graph (null clears it): sets it and tells the listeners. `chosen` is
     * whether the place was picked (a press, a drag or a key) and not just passed over (the pointer moving
     * across the graph, a focus): the readout follows both, but only a pick should select anything.
     */
    fromGraph(metres: number | null, chosen?: boolean): void;
    /**
     * Moved from the map's side: sets it and tells nobody, so the map never hears its own move. `playing` is whether
     * the map's playback is what moves it, not the visitor (a scrub, a point chosen while editing).
     */
    fromMap(metres: number, playing?: boolean): void;
    /** Whether the last move was the playing map's: the graph then tells a screen reader less often. Not reactive. */
    playing: boolean;
    /** Calls `listener` for every move that came from the graph; returns the function that stops it. */
    onGraphMove(listener: (metres: number | null, chosen: boolean) => void): () => void;
}

/** A new cursor, at no place. One per page: the graph and the map are given the same one. */
export function createTripCursor(): TripCursor {
    const distance = shallowRef<number | null>(null);
    const listeners = new Set<(metres: number | null, chosen: boolean) => void>();
    const cursor: TripCursor = {
        distance,
        playing: false,
        fromGraph(metres, chosen = true) {
            cursor.playing = false;
            distance.value = metres;
            for (const listener of listeners) listener(metres, chosen);
        },
        fromMap(metres, playing = false) {
            cursor.playing = playing;
            distance.value = metres;
        },
        onGraphMove(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
    };
    return cursor;
}
