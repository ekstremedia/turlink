// What the trip map does for a phone's page (R49 of docs/map-screen.md, `map/trip-phone.ts`), with a stand-in for kart3d's
// viewer and for the browser's media queries: what the play row is told and what its presses do, and when the route is
// fitted anew. The browser proof with the real map is tests/browser/trip-phone.spec.ts.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPlayback } from '../../resources/js/gpx/playback';
import { linkPhone, type PhoneViewer } from '../../resources/js/map/trip-phone';
import { kartStrings } from '../../resources/js/map/strings';

const NARROW = '(max-width: 919px)';
const UPRIGHT = '(orientation: portrait)';

/** Media queries a test can change: each is an event target that says whether it matches. */
function media() {
    const queries = new Map<string, EventTarget & { matches: boolean }>();
    const of = (query: string) => {
        if (!queries.has(query)) queries.set(query, Object.assign(new EventTarget(), { matches: false }));
        return queries.get(query)!;
    };
    vi.stubGlobal('matchMedia', of);
    return (query: string, matches: boolean) => {
        of(query).matches = matches;
        of(query).dispatchEvent(new Event('change'));
    };
}

function fakeViewer() {
    let listener: (() => void) | undefined;
    const map = { resize: vi.fn() };
    const fake = {
        state: {
            flyover: { hasRoute: true, playing: false, following: true, speed: 1 } as
                | Record<string, unknown>
                | undefined,
            error: null as { code: string } | null,
        },
        bounds: [8, 61, 9, 62] as number[] | null,
        map,
        getState: () => fake.state,
        on: vi.fn((_: string, next: () => void) => {
            listener = next;
            return () => void (listener = undefined);
        }),
        /** The viewer says that something changed. */
        change(flyover: Record<string, unknown>) {
            fake.state = { ...fake.state, flyover: { ...fake.state.flyover, ...flyover } };
            listener?.();
        },
        play: vi.fn(),
        pause: vi.fn(),
        stop: vi.fn(),
        follow: vi.fn(),
        setSpeed: vi.fn(),
        getBounds: () => fake.bounds,
        getMap: () => map,
        fit: vi.fn(),
    };
    return fake;
}

function link(viewer = fakeViewer(), editing = false) {
    const playback = createPlayback();
    const set = media();
    const unlink = linkPhone(viewer as unknown as PhoneViewer, {
        words: kartStrings('nb'),
        playback,
        editing: () => editing,
    });
    return { viewer, playback, set, unlink };
}

afterEach(() => vi.unstubAllGlobals());

describe('the play row’s state', () => {
    it('follows the flyover, and goes with the map', () => {
        const { viewer, playback, unlink } = link();
        expect(playback.state.value).toMatchObject({ ready: true, playing: false, detached: false, speed: 1 });
        expect(playback.state.value!.words.play).toBe('Spill av');

        viewer.change({ playing: true, speed: 4 });
        expect(playback.state.value).toMatchObject({ playing: true, detached: false, speed: 4 });
        viewer.change({ following: false });
        expect(playback.state.value!.detached).toBe(true);
        // Paused with the map moved away: "Follow" is not offered, as in kart3d's own panel (play comes back to the marker).
        viewer.change({ playing: false });
        expect(playback.state.value!.detached).toBe(false);

        unlink();
        expect(playback.state.value).toBeNull();
    });

    it('presses the viewer’s own functions, play or pause by what it is doing', () => {
        const { viewer, playback } = link();
        const press = () => playback.state.value!;
        press().toggle();
        expect(viewer.play).toHaveBeenCalledOnce();
        viewer.change({ playing: true });
        press().toggle();
        expect(viewer.pause).toHaveBeenCalledOnce();
        press().stop();
        press().follow();
        press().setSpeed(8);
        expect(viewer.stop).toHaveBeenCalledOnce();
        expect(viewer.follow).toHaveBeenCalledOnce();
        expect(viewer.setSpeed).toHaveBeenCalledWith(8);
    });

    it.each([
        ['no route', { hasRoute: false }, null],
        ['no WebGL', {}, 'webgl_missing'],
        ['a lost graphics context', {}, 'webgl_lost'],
    ])('has nothing to press with %s', (_, flyover, code) => {
        const viewer = fakeViewer();
        viewer.state = { flyover: { ...viewer.state.flyover, ...flyover }, error: code ? { code } : null };
        expect(link(viewer).playback.state.value!.ready).toBe(false);
    });

    it('is not ready where the viewer has no flyover at all', () => {
        const viewer = fakeViewer();
        viewer.state = { flyover: undefined, error: null };
        expect(link(viewer).playback.state.value).toMatchObject({ ready: false, playing: false, speed: 1 });
    });
});

describe('fitting the route when the page is laid out anew', () => {
    it('fits when the window crosses 920 px, and when a narrow one is turned', () => {
        const { viewer, set } = link();
        set(NARROW, true);
        expect(viewer.map.resize).toHaveBeenCalledOnce();
        expect(viewer.fit).toHaveBeenLastCalledWith([8, 61, 9, 62], { animate: false });
        set(UPRIGHT, true);
        expect(viewer.fit).toHaveBeenCalledTimes(2);
        set(NARROW, false);
        expect(viewer.fit).toHaveBeenCalledTimes(3);
    });

    it('leaves a wide window’s camera alone when it is only turned', () => {
        const { viewer, set } = link();
        set(UPRIGHT, true);
        expect(viewer.fit).not.toHaveBeenCalled();
    });

    it.each([
        ['the file is edited', (viewer: ReturnType<typeof fakeViewer>) => viewer, true],
        [
            'the flyover has the camera',
            (viewer: ReturnType<typeof fakeViewer>) => (viewer.change({ playing: true }), viewer),
            false,
        ],
        ['there is no route', (viewer: ReturnType<typeof fakeViewer>) => ((viewer.bounds = null), viewer), false],
    ])('leaves the camera alone while %s', (_, make, editing) => {
        const { viewer, set } = link(make(fakeViewer()), editing);
        set(NARROW, true);
        expect(viewer.fit).not.toHaveBeenCalled();
    });

    it('stops listening with the map', () => {
        const { viewer, set, unlink } = link();
        unlink();
        set(NARROW, true);
        expect(viewer.fit).not.toHaveBeenCalled();
    });
});
