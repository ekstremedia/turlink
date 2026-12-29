// Playing a trip in review (R41): the handle on the profile and the dot on the line, which one `progress` moves.
import type { Sample, TripsState } from './types';

/** The whole trip plays in this many milliseconds, whatever its length (R41). */
export const PLAY_MS = 30_000;
/** How often the playing dot moves. */
const PLAY_BEAT_MS = 100;

/**
 * Where the handle is at `progress` (0 to 1 along the samples, the profile's horizontal axis): between two samples the place and
 * the distance are in proportion. `null` for a trip with no samples.
 */
export function pointAt(samples: readonly Sample[], progress: number): { at: [number, number]; alongM: number } | null {
    if (samples.length === 0) return null;
    const position = Math.min(1, Math.max(0, progress)) * (samples.length - 1);
    const before = Math.floor(position);
    const [from, to] = [samples[before]!, samples[Math.min(before + 1, samples.length - 1)]!];
    const share = position - before;
    return {
        at: [from.at[0] + (to.at[0] - from.at[0]) * share, from.at[1] + (to.at[1] - from.at[1]) * share],
        alongM: from.alongM + (to.alongM - from.alongM) * share,
    };
}

/** The review's handle: `state.review` is the one place it is kept, and a press on the handle always stops the play. */
export function createPlay(state: TripsState) {
    let playTimer: ReturnType<typeof setInterval> | undefined;

    function stopPlay() {
        clearInterval(playTimer);
        playTimer = undefined;
        if (state.review?.playing) state.review = { ...state.review, playing: false };
    }

    function setProgress(progress: number) {
        if (state.review?.status !== 'ready') return;
        stopPlay();
        state.review = { ...state.review, progress: Math.min(1, Math.max(0, progress)) };
    }

    function togglePlay() {
        const review = state.review;
        if (review?.status !== 'ready') return;
        if (review.playing) return stopPlay();
        // A second press at the end starts over.
        const from = review.progress >= 1 ? 0 : review.progress;
        const began = Date.now();
        state.review = { ...review, progress: from, playing: true };
        clearInterval(playTimer);
        playTimer = setInterval(() => {
            const now = state.review;
            if (!now?.playing) return stopPlay();
            const progress = Math.min(1, from + (Date.now() - began) / PLAY_MS);
            state.review = { ...now, progress };
            if (progress >= 1) stopPlay();
        }, PLAY_BEAT_MS);
    }

    return { stopPlay, setProgress, togglePlay };
}
