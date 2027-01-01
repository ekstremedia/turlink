// A server trip can supply extra inspector content without importing account code into the GPX tool.
import type { Component, InjectionKey, Ref, ShallowRef } from 'vue';
import type { TripCursor } from '../gpx/cursor';
import type { TripMap } from '../map/trip-map';
import type { TripAnswer } from './server-trip';

/** Fields shared by the server's owner and reader projections. */
export interface WalkPlace {
    uuid: string;
    kind: string;
    lat: number;
    lon: number;
    along_m: number;
    name: string | null;
    note: string | null;
    edge_m?: number;
    only_for_me?: boolean;
    show_near_ends?: boolean;
}

/** A map, inspector and graph use the exact same authorized copy. */
export interface Story {
    trip: ShallowRef<TripAnswer | null>;
    map: ShallowRef<TripMap | null>;
    cursor: TripCursor;
    panel: ShallowRef<Component | null>;
    /** The panel could not be fetched: until it is there the inspector says so, and lists the stops as it does for any file. */
    panelFailed: Ref<boolean>;
    /** Fetches the panel, if it is not here or on its way. */
    loadPanel(): Promise<void>;
    actions?: Component;
    manage: ShallowRef<((place: WalkPlace) => void) | null>;
}

/** Only mounted server stages supply this context. */
export const storyKey: InjectionKey<Story> = Symbol('walk');
