// The link between the map's playback and the graph's cursor, driven by a fake viewer and a fake
// animation-frame clock: what is applied, how often, in which direction, and what is never echoed.
import type { CursorTarget, FlyoverFrame } from 'kart3d/route';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { frameDistance, linkCursor, perFrame, type FrameClock, type LinkedViewer } from '../../resources/js/map/link';

/** Animation frames the test fires by hand. */
function fakeClock() {
    const waiting = new Map<number, () => void>();
    let next = 1;
    const clock: FrameClock = {
        request: (callback) => {
            waiting.set(next, callback);
            return next++;
        },
        cancel: (handle) => void waiting.delete(handle),
    };
    return {
        clock,
        /** How many frames are asked for and not yet drawn. */
        get pending() {
            return waiting.size;
        },
        /** Draws the waiting frame, if any. */
        tick() {
            const callbacks = [...waiting.values()];
            waiting.clear();
            callbacks.forEach((callback) => callback());
        },
    };
}

/** A viewer that records what it is told and lets the test emit frames. */
function fakeViewer() {
    const frameListeners = new Set<(frame: FlyoverFrame | null) => void>();
    const cursors: Array<CursorTarget | null> = [];
    const viewer: LinkedViewer = {
        on: (_event, listener) => {
            frameListeners.add(listener);
            return () => void frameListeners.delete(listener);
        },
        setCursor: (target) => void cursors.push(target),
    };
    return {
        viewer,
        cursors,
        listeners: frameListeners,
        emit: (frame: FlyoverFrame | null) => frameListeners.forEach((listener) => listener(frame)),
    };
}

const frame = (fraction: number, over: Partial<FlyoverFrame> = {}): FlyoverFrame => ({
    progress_m: fraction * 5000,
    fraction,
    position: [8.8, 61.5],
    heading: 0,
    course: 0,
    speed_mps: 70,
    playing: true,
    ...over,
});

describe('perFrame', () => {
    it('applies only the latest of many values, once per animation frame', () => {
        const time = fakeClock();
        const apply = vi.fn();
        const sink = perFrame(apply, time.clock);

        for (let i = 1; i <= 50; i++) sink.push(i);
        expect(apply).not.toHaveBeenCalled();
        expect(time.pending).toBe(1);

        time.tick();
        expect(apply.mock.calls).toEqual([[50]]);

        sink.push(51);
        sink.push(52);
        time.tick();
        expect(apply.mock.calls).toEqual([[50], [52]]);
    });

    it('applies nothing when it is cancelled before the frame', () => {
        const time = fakeClock();
        const apply = vi.fn();
        const sink = perFrame(apply, time.clock);

        sink.push(1);
        sink.cancel();
        time.tick();

        expect(apply).not.toHaveBeenCalled();
        expect(time.pending).toBe(0);
    });
});

describe('frameDistance', () => {
    it('is the fraction of OUR length, not kart3d’s metres', () => {
        // kart3d says 4,990 m of 4,990; our track is 5,000 m long: the end is the end of both.
        expect(frameDistance(frame(1, { progress_m: 4990 }), 5000)).toBe(5000);
        expect(frameDistance(frame(0.5), 5000)).toBe(2500);
    });

    it('says nothing for a hidden marker, or for a frame parked at the start', () => {
        expect(frameDistance(null, 5000)).toBeNull();
        expect(frameDistance(frame(0, { playing: false, progress_m: 0 }), 5000)).toBeNull();
        // ...but a playing frame at the start, and a paused one part way, are places.
        expect(frameDistance(frame(0, { playing: true, progress_m: 0 }), 5000)).toBe(0);
        expect(frameDistance(frame(0.25, { playing: false }), 5000)).toBe(1250);
    });

    it('keeps a fraction outside 0..1 on the track, and falls back to metres without a fraction', () => {
        expect(frameDistance(frame(1.2), 5000)).toBe(5000);
        expect(frameDistance(frame(-0.1, { progress_m: 10 }), 5000)).toBe(0);
        expect(frameDistance(frame(NaN, { progress_m: 1000 }), 5000)).toBe(1000);
    });

    it('counts a playhead given only in metres in kart3d’s metres: `scale` of them are one of ours', () => {
        expect(frameDistance(frame(NaN, { progress_m: 1000 }), 5000, 0.8)).toBeCloseTo(1250, 9);
        // A fraction is the same in both and is not scaled.
        expect(frameDistance(frame(0.5), 5000, 0.8)).toBe(2500);
    });
});

describe('linkCursor', () => {
    // kart3d reports a frame from inside its own animation frame, so waiting for the next one would show the graph a
    // frame late.
    it('moves the graph cursor with the frame the map reports, and tells the map nothing', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);

        map.emit(frame(0.5));

        expect(cursor.distance.value).toBe(2500);
        // Nothing went back to the map: playback is not a cursor the map should draw a second marker for.
        expect(map.cursors).toEqual([]);
    });

    // kart3d hides its marker at a stop and then clears the host's, while the graph keeps its cursor.
    it('puts the map’s marker back where the graph’s stayed, once the stop is over', async () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000, 0.8);
        map.emit(frame(0.5));

        // As `viewer.stop()` does it: the empty frame first, then the host's cursor cleared.
        map.emit(null);
        map.viewer.setCursor(null);
        await Promise.resolve();

        expect(map.cursors).toEqual([null, { distance: 2000 }]);
    });

    // Left on the map, the graph's marker would stay at its old place while the playhead goes on.
    it('takes away a marker the graph set when playing starts, and puts it back after the stop', async () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);
        cursor.fromGraph(4000);

        map.emit(frame(0.1));
        map.emit(frame(0.2));

        expect(map.cursors).toEqual([{ distance: 4000 }, null]);

        map.emit(null);
        await Promise.resolve();
        expect(map.cursors.at(-1)).toEqual({ distance: 1000 });
    });

    it('leaves a marker alone that a pause or a still map reports', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);
        cursor.fromGraph(4000);

        map.emit(frame(0, { playing: false, progress_m: 0 }));

        expect(map.cursors).toEqual([{ distance: 4000 }]);
    });

    it('puts nothing back before anything was pointed at, or once the link is gone', async () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        const unlink = linkCursor(map.viewer, cursor, 5000);

        map.emit(null);
        await Promise.resolve();
        expect(map.cursors).toEqual([]);

        map.emit(frame(0.5));
        map.emit(null);
        unlink();
        await Promise.resolve();
        expect(map.cursors).toEqual([]);
    });

    it('asks for the length of the trip at each frame when given a function, for an edit changes it', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        let length = 5000;
        linkCursor(map.viewer, cursor, () => length);

        map.emit(frame(0.5));
        expect(cursor.distance.value).toBe(2500);

        length = 2000;
        map.emit(frame(0.5));
        expect(cursor.distance.value).toBe(1000);
    });

    it('draws the map’s cursor where the graph is pointed, by distance, and clears it', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);

        cursor.fromGraph(1234.5);
        cursor.fromGraph(null);

        expect(map.cursors).toEqual([{ distance: 1234.5 }, null]);
    });

    it('does not move the camera or ask for anything else from the viewer', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);

        cursor.fromGraph(10);

        // The fake has no other method: a call to one would have thrown. Only setCursor was used.
        expect(Object.keys(map.viewer).sort()).toEqual(['on', 'setCursor']);
    });

    it('lets go of both ends', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        const unlink = linkCursor(map.viewer, cursor, 5000);

        unlink();
        cursor.fromGraph(7);
        map.emit(frame(0.9));

        expect(map.listeners.size).toBe(0);
        expect(map.cursors).toEqual([]);
        // The write the graph made itself is there; nothing from the map arrived after the unlink.
        expect(cursor.distance.value).toBe(7);
    });

    it('keeps the cursor where it was for a hidden marker', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);
        map.emit(frame(0.4));

        map.emit(null);

        expect(cursor.distance.value).toBe(2000);
    });
});

describe('the shared cursor', () => {
    // The graph tells a screen reader less often while the map plays, so the cursor says whether it does.
    it('knows whether the playing map was the last to move it', () => {
        const map = fakeViewer();
        const cursor = createTripCursor();
        linkCursor(map.viewer, cursor, 5000);
        const moved = (playing: boolean) => {
            map.emit(frame(0.5, { playing }));
            return cursor.playing;
        };

        expect(moved(true)).toBe(true);
        expect(moved(false)).toBe(false);
        moved(true);
        cursor.fromGraph(10);
        expect(cursor.playing).toBe(false);
        moved(true);
        cursor.fromMap(20);
        expect(cursor.playing).toBe(false);
    });

    it('announces only what the graph moved', () => {
        const cursor = createTripCursor();
        const heard: Array<number | null> = [];
        const stop = cursor.onGraphMove((metres) => heard.push(metres));

        cursor.fromGraph(10);
        cursor.fromMap(20);
        cursor.fromGraph(null);
        stop();
        cursor.fromGraph(30);

        expect(heard).toEqual([10, null]);
        expect(cursor.distance.value).toBe(30);
    });
});
