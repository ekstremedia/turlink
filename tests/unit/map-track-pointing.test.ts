// Pointing at one of My tracks on the live map (`map/track-pointing.ts`), on the fake map: a row or the pointer brings one trip
// forward, the others and their footprints step back, and at rest nothing of it is left. A degree is 1000 px (`fake-map.ts`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { AERIAL_DIM, DIM, FADE_MS, LEAVE_MS, pointLabel, WIDE } from '../../resources/js/map/pointing';
import { trackPointing } from '../../resources/js/map/track-pointing';
import { fakeMap } from './fake-map';

type Line = Array<[number, number]>;

/** Two trips side by side, 100 px apart: `a` through the middle of the map, `b` above it. */
const A: Line = [
    [9.9, 60],
    [10.1, 60],
];
const B: Line = [
    [9.9, 60.1],
    [10.1, 60.1],
];
/** A trip that is not on the map: only its row has a line for it. */
const C: Line = [
    [9.9, 59.9],
    [10.1, 59.9],
];
const FRONTS = ['my-tracks-front-0', 'my-tracks-front-1'];

let frames: Array<() => void>;
beforeEach(() => {
    vi.useFakeTimers();
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (job: () => void) => frames.push(job));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

function start() {
    const fake = fakeMap();
    const host = document.createElement('div');
    fake.container.append(host);
    document.body.append(fake.container);
    Object.assign(fake.map, {
        getCanvasContainer: () => host,
        unproject: ([x, y]: [number, number]) => ({
            lng: fake.camera.lng + (x - 400) / 1000,
            lat: fake.camera.lat - (y - 300) / 1000,
        }),
    });
    // As `live-map.ts` has them: My tracks' two layers, and the review's over them.
    for (const layer of ['my-tracks-casing', 'my-tracks', 'review-line-casing'])
        fake.map.addLayer({ id: layer, paint: {} });
    const tracks = { lines: [A, B] as Line[], owners: ['a', 'b'] };
    const markers = new Map(['a', 'b'].map((uuid) => [uuid, document.createElement('button')]));
    for (const marker of markers.values()) {
        marker.className = 'map-marker';
        host.append(marker);
    }
    const told: Array<string | null> = [];
    const state = { aerial: false };
    const pointing = trackPointing(fake.map as never, {
        tracks: () => tracks,
        marker: (uuid) => markers.get(uuid),
        words: (uuid) => ({ name: `Tur ${uuid}`, detail: '1. des. 2026 · 2 km' }),
        told: (uuid) => told.push(uuid),
        aerial: () => state.aerial,
        colours: { track: '#064', casing: '#fff' },
        before: 'review-line-casing',
    });
    pointing.install();
    for (const [uuid, marker] of markers) pointing.watch(marker, uuid, [10, 60]);

    /** The lines the set that is up shows, or none. */
    const front = () => {
        const up = FRONTS.filter((set) => fake.layers.get(set)!['line-layer-opacity'] === 1);
        expect(up.length).toBeLessThan(2);
        return up.length
            ? (fake.sources.get(up[0]!)!.data as { geometry: { coordinates: Line[] } }).geometry.coordinates
            : [];
    };
    const strength = () =>
        ['my-tracks-casing', 'my-tracks'].map((id) => fake.layers.get(id)!['line-layer-opacity'] ?? 1);
    const move = (x: number, y: number, on: Element = host, pointerType = 'mouse') => {
        on.dispatchEvent(
            Object.assign(new MouseEvent('pointermove', { clientX: x, clientY: y, bubbles: true }), { pointerType }),
        );
        for (const frame of frames.splice(0)) frame();
    };
    const label = () => fake.container.querySelector('.route-label.shown')?.textContent ?? null;
    return { fake, host, tracks, markers, told, state, pointing, front, strength, move, label };
}

describe('My tracks coming and going', () => {
    it('fade out before their lines are taken, and in again with them there first', () => {
        const { pointing, strength } = start();
        const put = vi.fn();
        pointing.present(false, put);
        expect([strength(), put.mock.calls.length]).toEqual([[0, 0], 0]);
        vi.advanceTimersByTime(FADE_MS);
        expect(put).toHaveBeenCalledOnce();

        pointing.present(true, put);
        expect([strength(), put.mock.calls.length]).toEqual([[1, 1], 2]);
    });

    it('keep the lines they get when they are wanted again halfway out', () => {
        const { pointing, strength } = start();
        const none = vi.fn();
        const back = vi.fn();
        pointing.present(false, none);
        vi.advanceTimersByTime(FADE_MS / 2);
        pointing.present(true, back);
        vi.advanceTimersByTime(FADE_MS);
        expect([none.mock.calls.length, back.mock.calls.length, strength()]).toEqual([0, 1, [1, 1]]);
    });

    it('go at once for who wants no motion, and never touch a map that is gone', () => {
        const { pointing } = start();
        const late = vi.fn();
        pointing.present(false, late);
        pointing.dispose();
        vi.advanceTimersByTime(FADE_MS);
        expect(late).not.toHaveBeenCalled();

        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const still = vi.fn();
        start().pointing.present(false, still);
        expect(still).toHaveBeenCalledOnce();
    });
});

describe('the selected walk', () => {
    it('keeps its line under a moving pointer and measures all walks under a press, once each', () => {
        const { pointing, tracks, move, front, strength } = start();
        tracks.lines.push(A, A);
        tracks.owners.push('a', 'c');
        pointing.select('b', true);
        move(420, 300);
        expect(front()).toEqual([B]);
        expect(strength()).toEqual([0.32, 0.32]);
        expect(pointing.walksAt({ x: 420, y: 310 }, 9)).toEqual([]);
        expect(pointing.walksAt({ x: 420, y: 310 }, 18).map(({ id, px, name }) => [id, px, name])).toEqual([
            ['a', 10, 'Tur a'],
            ['c', 10, 'Tur c'],
        ]);
        pointing.allow(false);
        expect(pointing.walksAt({ x: 420, y: 310 }, 18)).toEqual([]);
        pointing.select(undefined, false);
        expect(front()).toEqual([]);
        expect(strength()).toEqual([1, 1]);
    });
});

describe('the row of a trip', () => {
    it('brings its line forward and the other lines and footprints step back, with no data to the tracks’ own source', () => {
        const { fake, pointing, front, strength, markers } = start();
        expect([front(), strength()]).toEqual([[], [1, 1]]);

        pointing.row({ uuid: 'b', lines: null });
        expect(front()).toEqual([B]);
        expect(strength()).toEqual([DIM, DIM]);
        expect(fake.container.classList.contains('tracks-back')).toBe(true);
        expect(fake.container.style.getPropertyValue('--tracks-back')).toBe(String(DIM));
        expect([...markers.values()].map((marker) => marker.classList.contains('front'))).toEqual([false, true]);
        expect(fake.sources.has('my-tracks')).toBe(false);
        // Stronger and wider than the track, over it and under the review, the stipple as long as a track's.
        const casing = fake.layers.get('my-tracks-front-1-casing')!;
        const line = fake.layers.get('my-tracks-front-1')!;
        expect([casing['line-width'], line['line-width']]).toEqual(WIDE);
        expect(line['line-dasharray']).toEqual([1.8, 1.5]);
        expect(fake.order.indexOf('my-tracks-front-1')).toBeLessThan(fake.order.indexOf('review-line-casing'));
        expect(line['line-layer-opacity-transition']).toEqual({ duration: FADE_MS, delay: 0 });

        pointing.row(null);
        expect([front(), strength()]).toEqual([[], [1, 1]]);
        expect(fake.container.classList.contains('tracks-back')).toBe(false);
        expect([...markers.values()].some((marker) => marker.classList.contains('front'))).toBe(false);
        // Nothing is left in either source once it has faded out.
        vi.advanceTimersByTime(FADE_MS);
        for (const set of FRONTS)
            expect((fake.sources.get(set)!.data as { geometry: { coordinates: Line[] } }).geometry.coordinates).toEqual(
                [],
            );
    });

    it('fades one out while the next fades in, in two sets that take turns', () => {
        const { fake, pointing, front } = start();
        pointing.row({ uuid: 'a', lines: null });
        pointing.row({ uuid: 'b', lines: null });
        expect(front()).toEqual([B]);
        // The one that goes keeps its line while it fades.
        expect((fake.sources.get('my-tracks-front-1')!.data as { geometry: { coordinates: Line[] } }).geometry).toEqual(
            {
                type: 'MultiLineString',
                coordinates: [A],
            },
        );
        // Back again at once: its set is not emptied under it.
        pointing.row({ uuid: 'a', lines: null });
        vi.advanceTimersByTime(FADE_MS);
        expect(front()).toEqual([A]);
    });

    it('draws a trip that is not on the map from the row’s lines, and one with no line changes nothing', () => {
        const { tracks, pointing, front, strength, fake } = start();
        pointing.row({ uuid: 'c', lines: [C] });
        expect([front(), strength()]).toEqual([[C], [DIM, DIM]]);
        pointing.row({ uuid: 'd', lines: null });
        expect([front(), strength()]).toEqual([[], [1, 1]]);
        expect(fake.container.classList.contains('tracks-back')).toBe(false);

        // With My tracks off there is nothing to step back, and the row's trip is drawn still.
        tracks.lines = [];
        tracks.owners = [];
        pointing.redrawn();
        pointing.row({ uuid: 'c', lines: [C] });
        expect(front()).toEqual([C]);
    });

    it('steps the others further back over the photograph, and stands after a style made again', () => {
        const { fake, state, pointing, front, strength } = start();
        pointing.row({ uuid: 'a', lines: null });
        state.aerial = true;
        pointing.restyled();
        expect(strength()).toEqual([AERIAL_DIM, AERIAL_DIM]);

        for (const set of FRONTS) {
            fake.map.removeLayer(`${set}-casing`);
            fake.map.removeLayer(set);
            fake.map.removeSource(set);
        }
        for (const id of ['my-tracks-casing', 'my-tracks']) delete fake.layers.get(id)!['line-layer-opacity'];
        pointing.install();
        expect([front(), strength()]).toEqual([[A], [AERIAL_DIM, AERIAL_DIM]]);
    });

    // MapLibre brings a style back as it was when the graphics context went, our sources and paint with it, and what was
    // asked of it meanwhile is lost.
    it.each([
        ['let go', 'a', null, [], [1, 1]],
        ['begun', null, 'b', [B], [DIM, DIM]],
        ['moved on', 'a', 'b', [B], [DIM, DIM]],
    ] as const)('shows what is pointed at now on a style brought back: %s while away', (_, then, now, lines, level) => {
        const { fake, pointing, front, strength } = start();
        if (then) pointing.row({ uuid: then, lines: null });
        vi.advanceTimersByTime(FADE_MS);
        const kept = {
            layers: new Map([...fake.layers].map(([id, paint]) => [id, { ...paint }])),
            sources: new Map([...fake.sources].map(([id, source]) => [id, source.data])),
        };
        pointing.row(now ? { uuid: now, lines: null } : null);
        vi.advanceTimersByTime(FADE_MS);
        for (const [id, paint] of kept.layers) fake.layers.set(id, paint);
        for (const [id, data] of kept.sources) fake.sources.get(id)!.data = data;

        pointing.install();
        expect([front(), strength()]).toEqual([lines, level]);
    });

    it('switches at once with reduced motion', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const { fake, pointing } = start();
        pointing.row({ uuid: 'a', lines: null });
        expect(fake.layers.get('my-tracks')!['line-layer-opacity-transition']).toEqual({ duration: 0, delay: 0 });
        expect(fake.layers.get('my-tracks-front-1')!['line-layer-opacity-transition']).toEqual({
            duration: 0,
            delay: 0,
        });
    });
});

describe('the pointer on the map', () => {
    it('leaves a selected route’s place button in front of a track at the same position', () => {
        const { host, move, pointing, label, front } = start();
        const button = document.createElement('button');
        button.className = 'route-place-pin';
        host.append(button);
        move(400, 300);
        expect(pointing.over()).toBe(true);
        move(400, 300, button);
        expect(pointing.over()).toBe(false);
        vi.advanceTimersByTime(LEAVE_MS);
        expect(label()).toBeNull();
        expect(front()).toEqual([]);
        move(400, 300);
        expect(pointing.over()).toBe(true);
    });

    it('brings a line forward with a hand and a label, tells the page, and lets go a moment after it has left', () => {
        const { fake, told, front, move, label, pointing } = start();
        move(400, 305);
        expect([front(), told, pointing.over()]).toEqual([[A], ['a'], true]);
        expect(label()).toBe('Tur a1. des. 2026 · 2 km');
        expect(fake.container.classList.contains('over-track')).toBe(true);

        move(400, 250);
        expect(pointing.over()).toBe(false);
        expect(front()).toEqual([A]);
        vi.advanceTimersByTime(LEAVE_MS);
        expect([front(), told, label()]).toEqual([[], ['a', null], null]);
        expect(fake.container.classList.contains('over-track')).toBe(false);
    });

    it('does the same over the footprints, and goes from one trip straight to the next', () => {
        const { markers, told, front, move, host } = start();
        move(10, 10, markers.get('b')!);
        expect([front(), told]).toEqual([[B], ['b']]);
        move(400, 300);
        expect([front(), told]).toEqual([[A], ['b', 'a']]);
        host.dispatchEvent(new Event('pointerleave'));
        vi.advanceTimersByTime(LEAVE_MS);
        expect(told).toEqual(['b', 'a', null]);
    });

    it('reaches as far on the screen of a tilted map as of a flat one', () => {
        const { fake, told, move } = start();
        // Every px up or down is eight times the ground of a px across, as far up a tilted map.
        const { camera } = fake;
        Object.assign(fake.map, {
            getPitch: () => 60,
            project: ([lon, lat]: [number, number]) => ({
                x: 400 + (lon - camera.lng) * 1000,
                y: 300 - ((lat - camera.lat) * 1000) / 8,
            }),
            unproject: ([x, y]: [number, number]) => ({
                lng: camera.lng + (x - 400) / 1000,
                lat: camera.lat - ((y - 300) * 8) / 1000,
            }),
        });
        // 12 px below `a`, within a press's 14.
        move(400, 312);
        expect(told).toEqual(['a']);
    });

    it('keeps the bends of a line where a corner of the reach lands far behind a ridge', () => {
        const { fake, tracks, told, move } = start();
        const { camera, map } = fake;
        // The zoom whose own scale is what the fake draws with.
        camera.zoom = Math.log2(360 / (512 * 0.001));
        const ground = (map as unknown as { unproject(this: void, at: [number, number]): { lng: number; lat: number } })
            .unproject;
        // In 3D the lower right corner goes over the ridge's edge, to ground far behind the slope the others are on.
        Object.assign(map, {
            unproject: (at: [number, number]) => {
                const here = ground(at);
                return at[0] > 400 && at[1] > 300 ? { lng: here.lng + 5, lat: here.lat + 5 } : here;
            },
        });
        tracks.lines = [
            [
                [9.9, 60.05],
                [10, 60],
                [10.1, 60.05],
            ],
            B,
        ];
        // 5 px below the bend of `a`; the straight line between its ends is 55 px above.
        move(400, 305);
        expect(told).toEqual(['a']);
    });

    it('drops its label the moment a marked route’s is shown', () => {
        const { fake, move, label } = start();
        move(400, 300);
        move(400, 250);
        // `a` has its label still, for the moment it stays in front; a route's path takes the pointer meanwhile.
        const route = pointLabel(() => fake.container);
        route.show('Rundløypa', '3 km', { x: 400, y: 250 });
        expect([...fake.container.querySelectorAll('.route-label.shown')].map((one) => one.textContent)).toEqual([
            'Rundløypa3 km',
        ]);
        // And back again.
        move(400, 300);
        expect(label()).toBe('Tur a1. des. 2026 · 2 km');
        expect(fake.container.querySelectorAll('.route-label.shown')).toHaveLength(1);
    });

    it('looks once a frame, never while the map moves, and never for a finger', () => {
        const { fake, host, told, move } = start();
        for (const x of [400, 401, 402])
            host.dispatchEvent(
                Object.assign(new MouseEvent('pointermove', { clientX: x, clientY: 300 }), { pointerType: 'mouse' }),
            );
        expect(frames).toHaveLength(1);
        fake.state.moving = true;
        for (const frame of frames.splice(0)) frame();
        expect(told).toEqual([]);
        fake.state.moving = false;
        move(400, 300, host, 'touch');
        expect(told).toEqual([]);
        // A finger that comes down takes away what the mouse left in front.
        move(400, 300);
        host.dispatchEvent(Object.assign(new MouseEvent('pointerdown'), { pointerType: 'touch' }));
        expect(told).toEqual(['a', null]);
    });

    it('is not listened to while it may not be, and what was in front goes', () => {
        const { pointing, told, front, move } = start();
        move(400, 300);
        pointing.allow(false);
        expect([front(), told]).toEqual([[], ['a', null]]);
        move(400, 200);
        expect(told).toEqual(['a', null]);
        pointing.allow(true);
        move(400, 200);
        expect(front()).toEqual([B]);
    });

    it('lets go of a trip that is drawn no more', () => {
        const { tracks, pointing, told, front, move } = start();
        move(400, 300);
        tracks.lines = [B];
        tracks.owners = ['b'];
        pointing.redrawn();
        expect([front(), told]).toEqual([[], ['a', null]]);
    });

    it('takes the focus on footprints for the pointer, where the focus is shown', () => {
        const { markers, told, front, label } = start();
        const marker = markers.get('b')!;
        const matches = vi.spyOn(marker, 'matches').mockReturnValue(false);
        marker.focus();
        expect(told).toEqual([]);
        matches.mockReturnValue(true);
        marker.blur();
        marker.focus();
        expect([front(), told, label()]).toEqual([[B], ['b'], 'Tur b1. des. 2026 · 2 km']);
        marker.blur();
        expect([front(), told, label()]).toEqual([[], ['b', null], null]);
    });

    it('keeps no listener, timer or label after it is gone', () => {
        const { fake, host, pointing, told, move } = start();
        const before = fake.listening();
        move(400, 300);
        pointing.dispose();
        expect(fake.container.querySelector('.route-label')).toBeNull();
        expect(fake.listening()).toBeLessThan(before);
        move(400, 200);
        host.dispatchEvent(new Event('pointerleave'));
        expect(told).toEqual(['a']);
    });
});
