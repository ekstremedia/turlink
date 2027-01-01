// The trimmer with the REAL core: where its handles stand on the slider (time, or distance without times), what the keys, the
// buttons, a drag and the offer after a walk give back (`null` for an end that is not cut), and what it says is kept and lost. The track
// is made up. What only a browser has (the thumbs under a finger) is not looked at here.
import { defineComponent, h, reactive, ref, shallowRef } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import TrimStrip from '../../resources/js/components/TrimStrip.vue';
import { distanceKmText } from '../../resources/js/record/format';
import { createTrimmer, openTrimmer, type TrimFix, type TrimMeasure } from '../../resources/js/record/trim';
import { nearestFix, trimAxis, trimProfile } from '../../resources/js/record/trim-axis';
import { createI18n } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { core } from '../unit/support';
import { mountPage, nextTick } from './mount';

vi.mock('../../resources/js/record/trim', async (original) => {
    const actual = await original<typeof import('../../resources/js/record/trim')>();
    return { ...actual, openTrimmer: vi.fn() };
});

beforeEach(async () => {
    const { core: compiled } = await import('../unit/support');
    vi.mocked(openTrimmer).mockReset();
    vi.mocked(openTrimmer).mockImplementation((fixes) => createTrimmer(compiled, fixes));
});

/** Metres of latitude, for a track that goes north. */
const north = (metres: number) => 60 + metres / 111_195;

/**
 * Two minutes of walking (12 m in 10 s), then a minute by car (150 m in 10 s): fixes 0 to 18, the drive beginning after
 * fix 12.
 */
function walkThenDrive(): TrimFix[] {
    return Array.from({ length: 19 }, (_, i) => ({
        lat: north(i <= 12 ? i * 12 : 144 + (i - 12) * 150),
        lon: 10,
        ele: 100 + i,
        t: 1_000_000 + i * 10_000,
    }));
}

/** The trimmer under a parent that holds the two ends, as `v-model` does. */
function trimmer(
    fixes: TrimFix[] = walkThenDrive(),
    messages: Record<string, string> = nb,
    locale = 'nb',
    suggest = false,
) {
    const ends = reactive({ from: null as number | null, to: null as number | null });
    const track = shallowRef(fixes);
    const given: Array<['from' | 'to', number | null]> = [];
    const exposed = ref<{ measured: TrimMeasure | null }>();
    const parent = defineComponent({
        setup: () => () =>
            h(TrimStrip as never, {
                ref: exposed,
                fixes: track.value,
                suggest,
                from: ends.from,
                to: ends.to,
                'onUpdate:from': (value: number | null) => given.push(['from', (ends.from = value)]),
                'onUpdate:to': (value: number | null) => given.push(['to', (ends.to = value)]),
            }),
    });
    const host = mountPage(parent, {}, { messages, locale });
    const find = <E extends Element = HTMLElement>(id: string) =>
        host.querySelector<E & Element>(`[data-testid="${id}"]`)!;
    const text = (id: string) => find(id).textContent!.replaceAll('\u00a0', ' ').trim();
    const handle = (which: 'from' | 'to') => find<HTMLInputElement>(`trim-handle-${which}`);
    const press = async (id: string) => {
        find<HTMLElement>(id).click();
        await nextTick();
    };
    const key = async (which: 'from' | 'to', name: string) => {
        const event = new KeyboardEvent('keydown', { key: name, cancelable: true });
        handle(which).dispatchEvent(event);
        await nextTick();
        return event;
    };
    /** The range says it has moved to `value`, with a pointer on it or not. */
    const slide = async (which: 'from' | 'to', value: number, held = true) => {
        const input = handle(which);
        if (held) input.dispatchEvent(new Event('pointerdown'));
        input.value = String(value);
        input.dispatchEvent(new Event('input'));
        await nextTick();
        await nextTick();
    };
    const ready = () => vi.waitFor(() => expect(text('trim-kept-distance')).not.toBe('–'));
    return { host, ends, track, given, exposed, find, text, handle, press, key, slide, ready };
}

const index = (input: HTMLInputElement) => Number(input.dataset.index);

describe('the whole track, before anything is cut', () => {
    it('has a handle at each end over the time of the track, each named and reading its distance', async () => {
        const { handle, text, given, ready } = trimmer();
        await ready();

        const [from, to] = [handle('from'), handle('to')];
        expect([from.min, from.max, from.value]).toEqual(['0', '180000', '0']);
        expect([to.min, to.max, to.value]).toEqual(['0', '180000', '180000']);
        expect([from.getAttribute('aria-label'), to.getAttribute('aria-label')]).toEqual(['Ny start', 'Ny slutt']);
        expect(from.getAttribute('aria-valuetext')!.replaceAll('\u00a0', ' ')).toBe('0,00 km fra start');
        expect(to.getAttribute('aria-valuetext')!.replaceAll('\u00a0', ' ')).toBe('1,04 km fra start');
        expect(text('trim-kept-distance')).toBe('1,04 km');
        expect(text('trim-kept-time')).toBe('00:03:00');
        expect(text('trim-kept-ascent')).toMatch(/^\d+ m$/);
        expect(text('trim-lost-from')).toBe('Ingenting kuttes');
        expect(text('trim-lost-to')).toBe('Ingenting kuttes');
        expect(given).toEqual([]);
    });

    it('is nothing for a track of one fix, and asks the core for none', () => {
        const { host } = trimmer([{ lat: 60, lon: 10 }]);

        expect(host.querySelector('[data-testid="trim"]')).toBeNull();
        expect(openTrimmer).not.toHaveBeenCalled();
    });
});

describe('the keys', () => {
    it('step one fix, and give null again when a handle is back at its end', async () => {
        const { key, handle, given } = trimmer();

        expect((await key('to', 'ArrowLeft')).defaultPrevented).toBe(true);
        expect(handle('to').value).toBe('170000');
        await key('to', 'ArrowDown');
        await key('to', 'ArrowRight');
        await key('to', 'ArrowUp');
        await key('from', 'ArrowRight');
        await key('from', 'ArrowLeft');

        expect(given).toEqual([
            ['to', 17],
            ['to', 16],
            ['to', 17],
            ['to', null],
            ['from', 1],
            ['from', null],
        ]);
    });

    it('jump a twentieth of the track, at least a fix, and go to the limits', async () => {
        const { key, handle, ends } = trimmer();

        // A twentieth of 180 s is 9 s: the fix 10 s on is the nearest.
        await key('from', 'PageUp');
        expect(ends.from).toBe(1);
        await key('from', 'PageDown');
        expect(ends.from).toBeNull();
        await key('from', 'End');
        expect(index(handle('from'))).toBe(17);
        await key('to', 'Home');
        expect(index(handle('to'))).toBe(18);
    });

    it('leave other keys alone', async () => {
        const { key, given } = trimmer();

        expect((await key('from', 'Tab')).defaultPrevented).toBe(false);
        expect(given).toEqual([]);
    });

    it('never let the two cross: a fix stays between them', async () => {
        const { key, ends, handle } = trimmer();

        for (let i = 0; i < 8; i++) await key('to', 'PageDown');
        await key('to', 'Home');
        expect(ends.to).toBe(1);
        await key('from', 'End');
        expect(ends.from).toBeNull();
        expect(index(handle('from'))).toBe(0);
    });
});

describe('the buttons', () => {
    it('step each end back and on, and say when there is no further to go', async () => {
        const { press, find, given } = trimmer();
        const disabled = (id: string) => find(id).getAttribute('aria-disabled');

        expect(disabled('trim-from-back')).toBe('true');
        expect(disabled('trim-to-on')).toBe('true');
        // Nothing to do: an end that was not moved stays untouched.
        await press('trim-from-back');
        await press('trim-to-on');
        expect(given).toEqual([]);

        await press('trim-from-on');
        await press('trim-to-back');
        expect(disabled('trim-from-back')).toBe('false');
        await press('trim-from-back');
        await press('trim-to-on');
        expect(given).toEqual([
            ['from', 1],
            ['to', 17],
            ['from', null],
            ['to', null],
        ]);
    });

    it('say what the press came to, and a drag and the keys are not read out twice', async () => {
        const { press, key, slide, text, find, ready } = trimmer();
        await ready();
        expect(find('trim-said').getAttribute('role')).toBe('status');
        expect(text('trim-said')).toBe('');
        await key('from', 'ArrowRight');
        await slide('from', 30_000);
        expect(text('trim-said')).toBe('');

        await press('trim-to-back');
        await nextTick();
        expect(text('trim-said')).toBe(`Slutt. ${text('trim-lost-to')}`);
        const before = text('trim-said');
        await press('trim-to-back');
        await nextTick();
        expect(text('trim-said')).not.toBe(before);
    });

    it('are named', () => {
        const { find } = trimmer();

        expect(find('trim-from-back').getAttribute('aria-label')).toBe('Flytt starten ett punkt tilbake');
        expect(find('trim-to-on').getAttribute('aria-label')).toBe('Flytt slutten ett punkt frem');
        expect(find('trim-end-from').getAttribute('aria-label')).toBe('Start');
    });
});

describe('a drag', () => {
    it('takes the fix nearest in time and leaves the range where the pointer holds it, until it lets go', async () => {
        const { slide, handle, ends } = trimmer();

        await slide('to', 134_000);
        expect(ends.to).toBe(13);
        await slide('to', 136_000);
        expect(ends.to).toBe(14);

        handle('to').dispatchEvent(new Event('pointerup'));
        expect(handle('to').value).toBe('140000');
    });

    it('cannot take a handle past the other one', async () => {
        const { slide, ends } = trimmer();

        await slide('to', 50_000);
        await slide('from', 180_000);

        expect([ends.from, ends.to]).toEqual([4, 5]);
    });

    it('moves a fix for a step shorter than the way to the next, as a screen reader takes one', async () => {
        const { slide, handle, ends } = trimmer();

        await slide('to', 178_000, false);

        expect(ends.to).toBe(17);
        expect(handle('to').value).toBe('170000');
    });
});

describe('what is kept and lost', () => {
    it('follows the handles, shades what is cut and is the core’s', async () => {
        const fixes = walkThenDrive();
        const { slide, text, find, ready, exposed } = trimmer(fixes);
        await ready();

        await slide('from', 30_000);
        await slide('to', 120_000);

        const measured = (await createTrimmer(core, fixes)).measure(3, 12)!;
        const { number } = createI18n(() => ({ locale: 'nb' }));
        const km = (metres: number) => distanceKmText(metres, number).replaceAll('\u00a0', ' ');
        expect(text('trim-kept-distance')).toBe(km(measured.kept.distanceM));
        expect(text('trim-kept-time')).toBe('00:01:30');
        const { lostStart, lostEnd } = measured;
        expect(text('trim-lost-from')).toBe(`Kuttes: ${km(lostStart.distanceM)} · 00:00:30 · ${lostStart.ascentM} m`);
        expect(text('trim-lost-to')).toBe(`Kuttes: ${km(lostEnd.distanceM)} · 00:01:00 · ${lostEnd.ascentM} m`);
        expect(find('trim-shade-from').style.width).toBe('16.667%');
        expect(find('trim-shade-to').style.width).toBe('33.333%');
        expect(exposed.value!.measured).toEqual(measured);
    });

    it('goes back when the caller puts the ends back', async () => {
        const { press, ends, handle, text, ready } = trimmer();
        await ready();
        await press('trim-to-back');
        expect(text('trim-kept-time')).toBe('00:02:50');

        ends.to = null;
        await nextTick();

        expect(handle('to').value).toBe('180000');
        expect(text('trim-kept-time')).toBe('00:03:00');
    });

    it('is dashes until the core answers, and says so when it cannot be had; the handles still move', async () => {
        vi.mocked(openTrimmer).mockRejectedValue(new Error('offline'));
        const { text, press, ends, find } = trimmer();
        await vi.waitFor(() => expect(find('trim-failed')).not.toBeNull());

        await press('trim-to-back');

        expect(text('trim-failed')).toBe('Tallene kunne ikke regnes ut.');
        expect(text('trim-kept-distance')).toBe('–');
        expect(text('trim-lost-to')).toBe('–');
        expect(ends.to).toBe(17);
    });

    it('opens a new trimmer for a new track', async () => {
        const { track, text, ready, handle } = trimmer();
        await ready();

        track.value = walkThenDrive().slice(0, 7);
        await nextTick();
        await vi.waitFor(() => expect(text('trim-kept-time')).toBe('00:01:00'));

        expect(handle('to').max).toBe('60000');
        expect(openTrimmer).toHaveBeenCalledTimes(2);
    });

    it('speaks the language of the page', async () => {
        const { text, ready, find } = trimmer(walkThenDrive(), en, 'en');
        await ready();

        expect(text('trim-lost-from')).toBe('Nothing is cut');
        expect(find('trim-handle-from').getAttribute('aria-valuetext')!.replaceAll('\u00a0', ' ')).toBe(
            '0.00 km from the start',
        );
    });
});

describe('the core’s suggestion', () => {
    it('is never a button, and cuts nothing by itself', async () => {
        const { host, given, ready } = trimmer();
        await ready();

        expect(host.querySelector('[data-testid^="trim-suggest"]')).toBeNull();
        expect(given).toEqual([]);
    });

    it('is taken at the end when the trimmer is opened from the offer after a walk', async () => {
        const { given, text, ready } = trimmer(walkThenDrive(), nb, 'nb', true);
        await ready();

        await vi.waitFor(() => expect(text('trim-kept-time')).toBe('00:02:00'));
        expect(given).toEqual([['to', 12]]);
    });
});

describe('a track without times', () => {
    /** Three places 10, 30 and 60 m on, with heights. */
    const untimed: TrimFix[] = [0, 10, 40, 100].map((metres, i) => ({ lat: north(metres), lon: 10, ele: 100 + i }));

    it('lays the handles out by distance, draws the heights', async () => {
        const { handle, slide, find, ends, text, host, ready } = trimmer(untimed);
        await ready();

        expect(Number(handle('from').max)).toBeCloseTo(100, 0);
        expect(find('trim-profile').getAttribute('data-of')).toBe('height');
        expect(host.querySelector('[role="img"]')!.getAttribute('aria-label')).toBe('Høydeprofil');
        expect(text('trim-kept-time')).toBe('–');

        await slide('from', 45);
        expect(ends.from).toBe(2);
        expect(text('trim-lost-from')).toBe('Kuttes: 0,04 km · 0 m');
    });
});

describe('the profile and the axis', () => {
    const paths = (fixes: TrimFix[]) => trimProfile(fixes, trimAxis(fixes));

    it('is the speed over time, from positions and times where none was recorded', () => {
        const profile = paths(walkThenDrive());

        expect(profile.of).toBe('speed');
        const heights = [...profile.line.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((match) => Number(match[1]));
        // The walk lies low in the box and the drive high.
        expect(heights[0]).toBeGreaterThan(80);
        expect(heights.at(-1)).toBe(8);
        expect(profile.area).toMatch(/Z$/);
    });

    it('takes a recorded speed before the one of the positions', () => {
        const fixes: TrimFix[] = [
            { lat: 60, lon: 10, t: 0 },
            { lat: 60, lon: 10, t: 10_000, speed: 6 },
            { lat: 60, lon: 10, t: 20_000, speed: 0 },
        ];

        expect(paths(fixes).line).toBe('M150 8L300 94');
    });

    it('stops the line at a break, and lets the time of the break pass on the slider', () => {
        const fixes: TrimFix[] = [0, 1, 2, 3].map((i) => ({ lat: north(i * 12), lon: 10, t: i * 10_000 }));
        fixes.push({ lat: north(500), lon: 10, t: 100_000, gap: true }, { lat: north(512), lon: 10, t: 110_000 });

        expect(paths(fixes).line.match(/M/g)).toHaveLength(2);
        expect([...trimAxis(fixes).at]).toEqual([0, 10_000, 20_000, 30_000, 100_000, 110_000]);
    });

    it('stands still on the slider for a fix without a time and a clock that ran back', () => {
        const fixes: TrimFix[] = [null, 0, null, 20_000, 5_000, 15_000].map((t) => ({ lat: 60, lon: 10, t }));

        expect([...trimAxis(fixes).at]).toEqual([0, 0, 0, 20_000, 20_000, 30_000]);
    });

    it('counts the fixes of a track that neither lasts nor moves, and draws nothing of one with nothing', () => {
        const fixes: TrimFix[] = [
            { lat: 60, lon: 10 },
            { lat: 60, lon: 10 },
            { lat: 60, lon: 10 },
        ];

        expect(trimAxis(fixes)).toMatchObject({ by: 'index', total: 2 });
        expect(paths(fixes)).toEqual({ of: null, line: '', area: '' });
    });

    it('finds the nearest fix, the earlier of two that are as near', () => {
        const axis = trimAxis([0, 10_000, 30_000].map((t) => ({ lat: 60, lon: 10, t })));

        expect([-5, 0, 5_000, 5_001, 20_000, 20_001, 99_000].map((value) => nearestFix(axis, value))).toEqual([
            0, 0, 0, 1, 1, 2, 2,
        ]);
    });

    it('keeps the profile of 20,000 fixes to about a point for each pixel', () => {
        const fixes = Array.from({ length: 20_000 }, (_, i) => ({ lat: north(i), lon: 10, t: i * 1000 }));

        const profile = paths(fixes);

        expect(profile.line.match(/[ML]/g)!.length).toBeLessThanOrEqual(300);
    });
});
