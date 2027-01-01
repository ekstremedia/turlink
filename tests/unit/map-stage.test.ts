// How the map screen moves from one layout to the next (`components/map/stage.ts`): the map gets its new size once, covers the old room
// and the new meanwhile, and is told how far its middle moved, so that the ground stands still. Where the parts stand is the
// stylesheet's, and is tested in a browser (tests/browser/motion.spec.ts); here the test says it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { effectScope, nextTick, ref, shallowRef, watch, type EffectScope } from 'vue';
import { useStage } from '../../resources/js/components/map/stage';
import { createMapView } from '../../resources/js/map/view';

type Room = [top: number, right: number, bottom: number, left: number];
let scope: EffectScope | undefined;
beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => {
    scope?.stop();
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const settle = async () => {
    for (let turn = 0; turn < 6; turn++) await nextTick();
};

/** A phone of 390 x 844 whose terrain is `room()`, with a map in it that follows its `inset` as a browser lays it out. */
function screen(layout: (state: { full: boolean; finding: boolean }) => Room, preview = false) {
    const full = ref(false);
    const finding = ref(false);
    const selected = ref(preview);
    const room = () => layout({ full: full.value, finding: finding.value });
    const root = document.createElement('main');
    root.innerHTML = '<div class="map-terrain"><div class="map-canvas"></div></div>';
    document.body.append(root);
    const terrain = root.querySelector<HTMLElement>('.map-terrain')!;
    const canvas = root.querySelector<HTMLElement>('.map-canvas')!;
    const rect = ([top, right, bottom, left]: Room) => ({ top, right, bottom, left, width: right - left }) as DOMRect;
    // The page has its new layout when it has been drawn anew, and not when the state changes.
    let laid = room();
    terrain.getBoundingClientRect = () => rect(laid);
    canvas.getBoundingClientRect = () => {
        const [top, right, bottom, left] = laid;
        const inset = (canvas.style.inset || '0px').split(' ').map(parseFloat);
        const [t, r = t, b = t, l = r] = inset as [number, number?, number?, number?];
        return rect([top + t, right - r!, bottom - b!, left + l!]);
    };
    canvas.animate = vi.fn();
    const view = createMapView();
    const resize = vi.fn();
    view.resize = resize;
    scope = effectScope();
    scope.run(() => {
        watch([full, finding], () => (laid = room()), { flush: 'post' });
        useStage(
            shallowRef(root),
            view,
            () => full.value,
            () => [finding.value],
            () => selected.value,
        );
    });
    const seen = () => {
        const { top, right, bottom, left } = canvas.getBoundingClientRect();
        return [top, right, bottom, left];
    };
    return { root, canvas, full, finding, selected, resize, seen };
}

const WITH_BARS: Room = [52, 390, 780, 0];
const FULL: Room = [0, 390, 844, 0];

describe('the map screen between two layouts', () => {
    it('gives the map the whole window at once on the way into full screen, and says how far its middle moved', async () => {
        const { full, resize, seen, root } = screen((now) => (now.full ? FULL : WITH_BARS));
        full.value = true;
        await settle();
        expect(seen()).toEqual(FULL);
        // The middle was at 416 and is at 422.
        expect(resize.mock.calls).toEqual([[[0, 6]]]);
        expect(root.style.getPropertyValue('--t-stage')).toBe('var(--t-screen)');
        vi.runAllTimers();
        expect(resize, 'once').toHaveBeenCalledTimes(1);
    });

    it('keeps the map as large until the bars have slid in over it on the way out, and shrinks it then, once', async () => {
        const { full, resize, seen, canvas } = screen((now) => (now.full ? FULL : WITH_BARS));
        full.value = true;
        await settle();
        resize.mockClear();

        full.value = false;
        await settle();
        expect(seen(), 'under the bars').toEqual(FULL);
        expect(resize).not.toHaveBeenCalled();

        vi.advanceTimersByTime(320);
        expect(seen()).toEqual(WITH_BARS);
        expect(canvas.style.inset).toBe('');
        expect(resize.mock.calls).toEqual([[[0, -6]]]);
    });

    it('covers the old room and the new when the finder comes, for a pane’s time', async () => {
        const BESIDE: Room = [56, 1440, 900, 432];
        const { finding, resize, seen, root } = screen((now) => (now.finding ? BESIDE : [56, 1440, 900, 0]));
        finding.value = true;
        await settle();
        expect(seen()).toEqual([56, 1440, 900, 0]);
        expect(root.style.getPropertyValue('--t-stage')).toBe('var(--t-pane)');
        vi.advanceTimersByTime(250);
        expect(seen()).toEqual(BESIDE);
        expect(resize.mock.calls).toEqual([[[216, 0]]]);
    });

    it('keeps a preview centred as its details take and give back the foot of the map', async () => {
        const { finding, resize } = screen((now) => (now.finding ? [52, 390, 321, 0] : WITH_BARS), true);
        finding.value = true;
        await settle();
        vi.advanceTimersByTime(250);
        finding.value = false;
        await settle();
        expect(resize.mock.calls).toEqual([[[0, 0]], [[0, 0]]]);
    });

    it('keeps the camera restored by Back as the list takes the place of an open route', async () => {
        const { finding, resize, selected } = screen(
            (now) => (now.finding ? [56, 1080, 720, 392] : [56, 1080, 720, 0]),
            true,
        );
        selected.value = false;
        finding.value = true;
        await settle();
        vi.advanceTimersByTime(250);
        expect(resize.mock.calls).toEqual([[[0, 0]]]);
        finding.value = false;
        await settle();
        expect(resize.mock.lastCall).toEqual([[-196, 0]]);
    });

    it('ends in the last layout when the person turns round on the way', async () => {
        const { full, seen, canvas } = screen((now) => (now.full ? FULL : WITH_BARS));
        full.value = true;
        await settle();
        full.value = false;
        await settle();
        vi.advanceTimersByTime(100);
        full.value = true;
        await settle();
        vi.runAllTimers();
        expect(seen()).toEqual(FULL);
        expect(canvas.style.inset).toBe('');
    });

    it('takes the new size at once for a person who wants no motion', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const { full, resize, seen } = screen((now) => (now.full ? FULL : WITH_BARS));
        full.value = true;
        await settle();
        full.value = false;
        await settle();
        expect(seen()).toEqual(WITH_BARS);
        expect(resize.mock.calls).toEqual([[[0, 6]], [[0, -6]]]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does nothing when the layout changes and the map’s room does not', async () => {
        const { finding, resize } = screen(() => WITH_BARS);
        finding.value = true;
        await settle();
        vi.runAllTimers();
        expect(resize).not.toHaveBeenCalled();
    });
});
