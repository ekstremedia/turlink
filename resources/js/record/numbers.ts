// A walk's numbers while it is taken (R36), for the bar, the walk's sheet and the finish dialog.
import type { ControllerState, Numbers } from './controller-types';
import type { RecordCore } from './core';
import { profileState, type ProfileState } from './format';
import { runningMs, type Recorder, type RecorderState } from './recorder';

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    recorder: Recorder;
    now: () => number;
    core: () => RecordCore | null;
    /** The core broke down: another is fetched for the next fix. */
    reloadCore: () => void;
}

/** The numbers at a moment, or `null` while there is no walk. */
export function createNumbers(host: Host) {
    /**
     * The ascent, the latest height and the profile of the walk's heights as of the last fix, smoothed by the fixes' times
     * (R36, R48: what the server stores for the same fixes). Every fix makes a new `heights` array, so its identity says
     * whether anything changed: the numbers are worked out once for each fix and not at every draw.
     */
    let counted: {
        from: RecorderState['heights'];
        ascentM: number | null;
        heightM: number | null;
        profile: ProfileState;
    } | null = null;
    function heightNumbers() {
        const { heights, times } = host.recorder.state;
        if (counted?.from === heights) return counted;
        const core = host.core();
        const shown = core?.smoothHeights(heights, times)?.flat() ?? [];
        counted = {
            from: heights,
            ascentM: core ? core.ascent(heights, times) : null,
            // The last of them is the latest fix's: none there is none to show, whatever the walk had before.
            heightM: shown.at(-1) ?? null,
            profile: profileState(shown.filter((height): height is number => height !== null)),
        };
        // A dash for this fix; the next one has another core.
        if (core?.broken()) host.reloadCore();
        return counted;
    }

    function numbers(now = host.now()): Numbers | null {
        const { phase, trip, distanceM } = host.state.recorder;
        if (phase === 'idle' || !trip) return null;
        const fixes = trip.nextN;
        const heights = heightNumbers();
        return {
            // The question after a long gap holds the clock too, so it reads as paused.
            status: phase === 'recording' ? (fixes === 0 ? 'waiting' : 'recording') : 'paused',
            timeMs: runningMs(trip, now),
            distanceM,
            ascentM: heights.ascentM,
            heightM: heights.heightM,
            profile: heights.profile,
            fixes,
        };
    }

    return numbers;
}
