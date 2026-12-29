// What we draw on the live map comes and goes with a fade (`map/layer-fade.ts`), on the fake map.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { layerFade } from '../../resources/js/map/layer-fade';
import { FADE_MS } from '../../resources/js/map/pointing';
import { fakeMap } from './fake-map';

let still = false;
beforeEach(() => {
    still = false;
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: still }));
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function start(options?: Parameters<typeof layerFade>[2]) {
    const fake = fakeMap();
    for (const id of ['casing', 'line']) fake.map.addLayer({ id, paint: {} });
    const fade = layerFade(fake.map as never, ['casing', 'line', 'one that is not there'], options);
    fade.dress();
    const strength = () => ['casing', 'line'].map((id) => fake.layers.get(id)!['line-layer-opacity']);
    return { fade, strength };
}

describe('a layer that comes and goes', () => {
    it('has its data before it comes, and keeps it until it has faded out', () => {
        const { fade, strength } = start();
        const [put, taken] = [vi.fn(), vi.fn()];
        expect(strength()).toEqual([0, 0]);
        fade.show(true, put);
        expect([strength(), put.mock.calls.length, fade.there()]).toEqual([[1, 1], 1, true]);

        fade.show(false, taken);
        expect([strength(), taken.mock.calls.length, fade.there()]).toEqual([[0, 0], 0, false]);
        vi.advanceTimersByTime(FADE_MS);
        // A later sign-out must not send the empty data to the renderer a second time.
        fade.cut();
        expect(taken).toHaveBeenCalledOnce();
    });

    it('takes new data at once while it is there, and keeps it when it is wanted again halfway out', () => {
        const { fade, strength } = start();
        const [first, second, taken, back] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
        fade.show(true, first);
        fade.show(true, second);
        expect(second).toHaveBeenCalledOnce();
        fade.show(false, taken);
        vi.advanceTimersByTime(FADE_MS / 2);
        fade.show(true, back);
        vi.advanceTimersByTime(FADE_MS);
        expect([taken.mock.calls.length, back.mock.calls.length, strength()]).toEqual([0, 1, [1, 1]]);
    });

    it('is gone at once when it may not be seen any more, and once only', () => {
        const { fade } = start();
        const taken = vi.fn();
        fade.show(true, () => {});
        fade.show(false, taken);
        fade.cut();
        expect(taken).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(FADE_MS);
        fade.cut();
        expect(taken).toHaveBeenCalledOnce();
    });

    it('goes at once for who wants no motion, and never touches a map that is gone', () => {
        const { fade } = start();
        const [late, now] = [vi.fn(), vi.fn()];
        fade.show(true, () => {});
        fade.show(false, late);
        fade.stop();
        vi.advanceTimersByTime(FADE_MS);
        expect(late).not.toHaveBeenCalled();

        still = true;
        fade.show(true, () => {});
        fade.show(false, now);
        expect(now).toHaveBeenCalledOnce();
    });

    it('dresses each layer at its own strength, including after the style is restored', () => {
        let level = 0.5;
        const { fade, strength } = start({ there: true, full: (id) => (id === 'line' ? 1 : level) });
        expect(strength()).toEqual([0.5, 1]);
        level = 1;
        fade.dress();
        expect(strength()).toEqual([1, 1]);
    });
});
