// "Still recording?" (R14): a recording left running while the person has stopped moving gets ONE question
// after 30 minutes within 50 m, and never stops by itself. This file is the rule alone, a pure step over fixes; the
// recorder asks it at each fix and shows the prompt.
//
// The anchor is the last fix of the movement: each fix farther than 50 m from it becomes the anchor, and the fixes that
// then stay within 50 m are the stretch. If the person says stop, the trip ends at the anchor's time and the stretch's
// fixes go (R14); if they say continue, the stretch is not asked about again, and a new question waits for them to move on
// and stand still again.
import type { GeoFix, LatLon, Metres } from './types';

/** Standing still this long brings the question. */
export const STILL_AFTER_MS = 30 * 60_000;
/** Within this many metres of the anchor is standing still. */
export const STILL_RADIUS_M = 50;

/** The anchor and whether its stretch has been asked about. */
export interface Still {
    anchor: LatLon & { n: number; t: number };
    prompted: boolean;
}

/** What one more fix does to the rule. */
export interface StillStep {
    state: Still;
    /** Ask now. */
    prompt: boolean;
}

/** Folds one fix (`n` is its number in the walk) into the rule. `state` is `null` before the first fix. */
export function stillStep(state: Still | null, fix: GeoFix & { n: number }, distance: Metres): StillStep {
    const here = { lat: fix.lat, lon: fix.lon, n: fix.n, t: fix.t };
    if (!state || distance(state.anchor, fix) > STILL_RADIUS_M) {
        return { state: { anchor: here, prompted: false }, prompt: false };
    }
    const prompt = !state.prompted && fix.t - state.anchor.t >= STILL_AFTER_MS;
    return { state: { anchor: state.anchor, prompted: state.prompted || prompt }, prompt };
}
