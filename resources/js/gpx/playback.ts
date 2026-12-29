// The play row's side of the map's flyover (R49 of docs/map-screen.md). On a phone kart3d's own panel gives way to a row
// under the map (`TripPlayRow.vue`). The row is in the trip view's chunk and kart3d only in the map's, so the two meet
// here: the map writes what its flyover is doing and how to press it (`map/trip-phone.ts`), and the row reads it. No
// MapLibre or kart3d code is imported.
import type { FlyoverSpeed, Strings } from 'kart3d/route';
import { shallowRef, type ShallowRef } from 'vue';

/** The row's words: kart3d's own, in the page's language (`map/strings.ts`), so there are no text keys of ours. */
export type PlayWords = Pick<
    Strings,
    'flyoverLabel' | 'play' | 'pause' | 'stop' | 'follow' | 'speedLabel' | 'decimalSeparator'
>;

/** The flyover as it is now, and the presses that change it. */
export interface PlayState {
    words: PlayWords;
    /** There is a route to fly and a map to fly it on. */
    ready: boolean;
    playing: boolean;
    /** Playing, and the visitor has moved the map away from the marker: "Follow" brings the camera back. */
    detached: boolean;
    speed: FlyoverSpeed;
    toggle(): void;
    stop(): void;
    follow(): void;
    setSpeed(speed: FlyoverSpeed): void;
}

/** Where the map and the row meet: null until a map has made its viewer, and again once that map is gone. */
export interface Playback {
    state: ShallowRef<PlayState | null>;
}

/** A new one, with no map yet: one per trip view. */
export const createPlayback = (): Playback => ({ state: shallowRef(null) });
