// How a part comes and goes (`resources/js/motion.ts`): it keeps its last content until its own animations are over, turns
// round when it is wanted again, and goes at once when nothing is animated. What it looks like is CSS (`motion.css`) and is
// tested in a browser (tests/browser/motion.spec.ts).
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { effectScope, nextTick, ref, shallowRef, watchEffect, type EffectScope } from 'vue';
import { useLeaving } from '../../resources/js/motion';
import { glide, useLeavingRows } from '../../resources/js/motion-places';

let scope: EffectScope | undefined;
afterEach(() => {
    scope?.stop();
    document.body.replaceChildren();
});

/** An element whose animations end when the test says so, as a browser's do. */
function animated() {
    const waiting: (() => void)[] = [];
    const element = document.createElement('section');
    element.innerHTML = '<button>inside</button>';
    element.getAnimations = () =>
        [{ finished: new Promise<void>((resolve) => waiting.push(resolve)) }] as unknown as Animation[];
    document.body.append(element);
    return { element, end: (which = waiting.length - 1) => waiting[which]!() };
}

/** Long enough for the promises between the end of an animation and the part being gone. */
const settle = async () => {
    for (let turn = 0; turn < 5; turn++) await nextTick();
};

function leaving<T>(initial: T | null, element: HTMLElement | null, back?: () => HTMLElement | null) {
    const source = shallowRef<T | null>(initial);
    scope = effectScope();
    const part = scope.run(() => useLeaving(() => source.value, ref(element), back))!;
    return { source, ...part };
}

describe('useLeaving', () => {
    it('keeps the last content while the part is on its way out, and lets go of it when the animation is over', async () => {
        const { element, end } = animated();
        const { source, shown, leaving: out } = leaving('Besseggen', element);
        expect([shown.value, out.value]).toEqual(['Besseggen', false]);

        source.value = null;
        await settle();
        expect([shown.value, out.value]).toEqual(['Besseggen', true]);

        end();
        await settle();
        expect([shown.value, out.value]).toEqual([null, false]);
    });

    it('turns round when the part is wanted again, with the new content', async () => {
        const { element, end } = animated();
        const { source, shown, leaving: out } = leaving('Besseggen', element);
        source.value = null;
        await settle();
        source.value = 'Galdhøpiggen';
        await settle();
        expect([shown.value, out.value]).toEqual(['Galdhøpiggen', false]);

        // The first way out ends late: the part has been wanted since.
        end();
        await settle();
        expect(shown.value).toBe('Galdhøpiggen');
    });

    it('is not taken away by an earlier way out when it leaves twice', async () => {
        const { element, end } = animated();
        const { source, shown } = leaving('Besseggen', element);
        source.value = null;
        await settle();
        source.value = 'Besseggen';
        await settle();
        source.value = null;
        await settle();

        end(0);
        await settle();
        expect(shown.value).toBe('Besseggen');
        end(1);
        await settle();
        expect(shown.value).toBeNull();
    });

    it('goes at once when nothing is animated: reduced motion, or a browser without animations', async () => {
        const still = document.createElement('section');
        still.getAnimations = () => [];
        const { source, shown } = leaving('Besseggen', still);
        source.value = null;
        await settle();
        expect(shown.value).toBeNull();

        const old = leaving('Besseggen', document.createElement('section'));
        old.source.value = null;
        await settle();
        expect(old.shown.value).toBeNull();
    });

    it('gives the focus back before the part is out of reach, and only when the part had it', async () => {
        const { element } = animated();
        const opener = document.createElement('button');
        const other = document.createElement('button');
        document.body.append(opener, other);

        element.querySelector('button')!.focus();
        const first = leaving('open', element, () => opener);
        first.source.value = null;
        await settle();
        expect(document.activeElement).toBe(opener);

        other.focus();
        const second = leaving('open', element, () => opener);
        second.source.value = null;
        await settle();
        expect(document.activeElement).toBe(other);
    });
});

/** An element that stands where the test says, and remembers how it was moved. */
function placed(at: { left: number; top: number; width?: number }) {
    const element = document.createElement('div');
    const place = { width: 40, ...at };
    element.getBoundingClientRect = () => ({ ...place }) as DOMRect;
    const running: Animation[] = [];
    element.getAnimations = () => running;
    const cancelled = vi.fn();
    const animate = vi.fn((_frames: unknown, options?: number | KeyframeAnimationOptions) => {
        const animation = { id: (options as KeyframeAnimationOptions).id, cancel: cancelled } as unknown as Animation;
        running.push(animation);
        return animation;
    });
    element.animate = animate;
    document.body.append(element);
    return { element, place, animate, cancelled };
}

describe('glide', () => {
    it('lets a part that has another place glide to it from where it was, and leaves the others alone', async () => {
        const moves = placed({ left: 10, top: 500 });
        const stays = placed({ left: 10, top: 10 });
        await glide([moves.element, stays.element], () => (moves.place.top = 560), 320);
        expect(moves.animate).toHaveBeenCalledExactlyOnceWith(
            [{ transform: 'translate(0px, -60px)' }, { transform: 'none' }],
            { id: 'glide', duration: 320, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' },
        );
        expect(stays.animate).not.toHaveBeenCalled();
    });

    it('takes over from a glide that is under way', async () => {
        const part = placed({ left: 0, top: 0 });
        await glide([part.element], () => (part.place.left = 50));
        await glide([part.element], () => (part.place.left = 0));
        expect(part.cancelled).toHaveBeenCalledOnce();
        expect(part.animate).toHaveBeenCalledTimes(2);
    });

    it('moves nothing that was not seen before, that has gone, or for a person who wants no motion', async () => {
        const hidden = placed({ left: 0, top: 0, width: 0 });
        const gone = placed({ left: 0, top: 0 });
        await glide([hidden.element, gone.element], () => {
            Object.assign(hidden.place, { left: 90, width: 40 });
            gone.place.left = 90;
            gone.element.remove();
        });
        expect(hidden.animate).not.toHaveBeenCalled();
        expect(gone.animate).not.toHaveBeenCalled();

        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const still = placed({ left: 0, top: 0 });
        await glide([still.element], () => (still.place.left = 90));
        expect(still.place.left, 'the change is made all the same').toBe(90);
        expect(still.animate).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });
});

describe('useLeavingRows', () => {
    /** A list drawn as the notes are, whose rows' animations end when the test says so. */
    async function rows(initial: string[]) {
        const source = ref(initial);
        const list = document.createElement('div');
        document.body.append(list);
        const ends = new Map<string, () => void>();
        scope = effectScope();
        const drawn = scope.run(() => {
            const drawn = useLeavingRows(
                () => source.value,
                (row) => row,
                ref(list),
            );
            watchEffect(
                () => {
                    list.replaceChildren(
                        ...drawn.value.map(({ row }) => {
                            const part = document.createElement('p');
                            part.dataset.row = row;
                            part.getAnimations = () =>
                                [
                                    { finished: new Promise<void>((resolve) => ends.set(row, resolve)) },
                                ] as unknown as Animation[];
                            return part;
                        }),
                    );
                },
                { flush: 'post' },
            );
            return drawn;
        })!;
        await settle();
        const seen = () => drawn.value.map(({ row, leaving }) => (leaving ? `(${row})` : row));
        return { source, seen, end: (row: string) => ends.get(row)!() };
    }

    it('keeps a row in its place, on its way out, until it has gone', async () => {
        const { source, seen, end } = await rows(['a', 'b', 'c']);
        expect(seen()).toEqual(['a', 'b', 'c']);
        source.value = ['a', 'c'];
        await settle();
        expect(seen()).toEqual(['a', '(b)', 'c']);
        end('b');
        await settle();
        expect(seen()).toEqual(['a', 'c']);
    });

    it('keeps the first row first and the rows that go together in their order, and lets a new one in meanwhile', async () => {
        const { source, seen, end } = await rows(['a', 'b', 'c']);
        source.value = ['c'];
        await settle();
        expect(seen()).toEqual(['(a)', '(b)', 'c']);
        source.value = ['c', 'd'];
        await settle();
        expect(seen()).toEqual(['(a)', '(b)', 'c', 'd']);
        end('a');
        end('b');
        await settle();
        expect(seen()).toEqual(['c', 'd']);
    });

    it('lets what stands around the list make room too, and takes no press on its way', async () => {
        const source = ref<string[]>([]);
        const under = placed({ left: 0, top: 100 });
        scope = effectScope();
        scope.run(() => {
            const drawn = useLeavingRows(
                () => source.value,
                (row) => row,
                ref(null),
                () => [under.element],
            );
            watchEffect(() => (under.place.top = 100 + 60 * drawn.value.length), { flush: 'post' });
        });
        source.value = ['a'];
        await settle();
        expect(under.animate).toHaveBeenCalledExactlyOnceWith(
            [
                { transform: 'translate(0px, -60px)', pointerEvents: 'none' },
                { transform: 'none', pointerEvents: 'none' },
            ],
            expect.objectContaining({ duration: 250 }),
        );
    });

    it('turns a row round that is wanted again', async () => {
        const { source, seen, end } = await rows(['a', 'b']);
        source.value = ['b'];
        await settle();
        const first = end;
        source.value = ['a', 'b'];
        await settle();
        expect(seen()).toEqual(['a', 'b']);
        first('a');
        await settle();
        expect(seen()).toEqual(['a', 'b']);
    });
});
