// The totals: each figure as text in the page's language, and a figure the file cannot give shown
// as unknown (a height as a dash, a time with its reason), never as a zero. A planned route has the four it can have.
import { describe, expect, it } from 'vite-plus/test';
import TrackTotals from '../../resources/js/components/TrackTotals.vue';
import type { Totals } from '../../resources/js/gpx/track';
import type { SpeedStyle } from '../../resources/js/units';
import en from '../../lang/en.json';
import { fixtureTrack } from '../unit/support';
import { mountVapor } from './mount';

const full: Totals = {
    distanceM: 13009.3,
    ascentM: 664.2,
    descentM: 630,
    highestM: 1650.6,
    lowestM: 984.4,
    durationS: 9056,
    elapsedS: 9056,
    movingTimeS: 8400,
    pauseTimeS: 360,
    averageMovingSpeedMs: 1.4,
};

interface Options {
    locale?: string;
    messages?: Record<string, string>;
    planned?: boolean;
    speedStyle?: SpeedStyle;
}

/** The text of each total, by its key. */
function shown(totals: Totals, { locale = 'nb', messages, planned = false, speedStyle = 'speed' }: Options = {}) {
    const host = mountVapor(TrackTotals, { totals, planned, speedStyle }, { locale, messages });
    return Object.fromEntries(
        [...host.querySelectorAll('[data-total]')].map((item) => [
            item.getAttribute('data-total'),
            item.querySelector('dd')!.textContent!.trim(),
        ]),
    );
}

describe('TrackTotals', () => {
    it('shows the eight totals of a track in their order, moving and pause time last', () => {
        const host = mountVapor(TrackTotals, { totals: full, planned: false, speedStyle: 'speed' });

        expect([...host.querySelectorAll('dt')].map((term) => term.textContent!.trim())).toEqual([
            'Distanse',
            'Varighet',
            'Stigning',
            'Nedstigning',
            'Høyeste punkt',
            'Snittfart i bevegelse',
            'Tid i bevegelse',
            'Pausetid',
        ]);
        expect(shown(full)).toEqual({
            distance: '13 km',
            ascent: '664 m',
            descent: '630 m',
            highest: '1\u00a0651 m',
            duration: '2 t 31 min',
            moving: '2 t 20 min',
            pause: '6 min',
            speed: '5 km/t',
        });
    });

    it('gives each total an icon, and sets the number large and the unit small', () => {
        const host = mountVapor(TrackTotals, { totals: full, planned: false, speedStyle: 'speed' });

        for (const item of host.querySelectorAll('[data-total]')) {
            expect(item.querySelector('dt svg[aria-hidden="true"]')).not.toBeNull();
        }
        const distance = host.querySelector('[data-total="distance"] dd')!;
        expect(distance.childNodes[0]!.textContent).toBe('13 ');
        expect(distance.querySelector('small')!.textContent).toBe('km');
        const duration = host.querySelector('[data-total="duration"] dd')!;
        expect([...duration.querySelectorAll('small')].map((unit) => unit.textContent)).toEqual(['t', 'min']);
    });

    it('writes the average as a pace when the visitor chose it, and says so in the label', () => {
        const host = mountVapor(TrackTotals, { totals: full, planned: false, speedStyle: 'pace' });

        expect(host.querySelector('[data-total="speed"] dt')!.textContent!.trim()).toBe('Snitt-tempo i bevegelse');
        expect(shown(full, { speedStyle: 'pace' }).speed).toBe('11:54 min/km');
    });

    it('is a labelled section with a heading', () => {
        const host = mountVapor(TrackTotals, { totals: full, planned: false, speedStyle: 'speed' });

        const section = host.querySelector('section')!;
        expect(host.querySelector(`#${section.getAttribute('aria-labelledby')}`)?.textContent!.trim()).toBe(
            'Tall for turen',
        );
    });

    it('shows a dash for each height the file has none for, and leaves the reason to the graph’s note', () => {
        const none = { ...full, ascentM: null, descentM: null, highestM: null, lowestM: null };
        const host = mountVapor(TrackTotals, { totals: none, planned: false, speedStyle: 'speed' });
        const text = shown(none);

        for (const key of ['ascent', 'descent', 'highest']) {
            const figure = host.querySelector(`[data-total="${key}"] dd`)!;
            // The dash is for the eye; a screen reader is told the word.
            expect(figure.querySelector('[aria-hidden="true"]')!.textContent).toBe('–');
            expect(figure.querySelector('.sr-only')!.textContent).toBe('ukjent');
        }
        expect(host.textContent).not.toMatch(/ingen høyder/);
        expect(text.distance).toBe('13 km');
        expect(text.duration).toBe('2 t 31 min');
    });

    it('shows the time from the first point to the last as the duration, and the core’s moving and pause time beside it', () => {
        // A trip with a 40 minute break between two segments: it took 1 h 30, of which 50 minutes were measured.
        const text = shown({ ...full, durationS: 3000, elapsedS: 5400, movingTimeS: 2900, pauseTimeS: 100 });

        expect(text.duration).toBe('1 t 30 min');
        expect(text.moving).toBe('48 min');
        expect(text.pause).toBe('2 min');
    });

    it('says the times are unknown when the file has fewer than two', () => {
        const text = shown({
            ...full,
            durationS: null,
            elapsedS: null,
            movingTimeS: null,
            pauseTimeS: null,
            averageMovingSpeedMs: null,
        });

        for (const key of ['duration', 'moving', 'pause', 'speed']) {
            expect(text[key]).toBe('Ukjent (filen har færre enn to tidspunkt)');
        }
        expect(text.highest).toBe('1\u00a0651 m');
    });

    it('never writes a zero for what it does not know', () => {
        const text = shown({
            distanceM: 500,
            ascentM: null,
            descentM: null,
            highestM: null,
            lowestM: null,
            durationS: null,
            elapsedS: null,
            movingTimeS: null,
            pauseTimeS: null,
            averageMovingSpeedMs: null,
        });

        expect((Object.values(text) as string[]).filter((value) => /^0\b/.test(value))).toEqual([]);
        expect(text.distance).toBe('500 m');
    });

    it('keeps a real zero, which is a figure: a flat walk climbs 0 m, and a walk without a stop paused 0 s', () => {
        const text = shown({ ...full, ascentM: 0, descentM: 0, pauseTimeS: 0 });

        expect(text.ascent).toBe('0 m');
        expect(text.pause).toBe('0 s');
    });

    it('speaks the language of the page', () => {
        expect(shown(full, { locale: 'en', messages: en }).duration).toBe('2 h 31 min');
        expect(shown(full, { locale: 'en', messages: en }).speed).toBe('5 km/h');
        const unknown = mountVapor(
            TrackTotals,
            { totals: { ...full, highestM: null }, planned: false, speedStyle: 'speed' },
            { locale: 'en', messages: en },
        );
        expect(unknown.querySelector('[data-total="highest"] .sr-only')!.textContent).toBe('unknown');
    });
});

describe('a planned route', () => {
    const planned = {
        ...full,
        durationS: null,
        elapsedS: null,
        movingTimeS: null,
        pauseTimeS: null,
        averageMovingSpeedMs: null,
    };

    it('has distance and heights and nothing about time, not even "unknown"', () => {
        const text = shown(planned, { planned: true });

        expect(Object.keys(text)).toEqual(['distance', 'ascent', 'descent', 'highest']);
        expect(text.distance).toBe('13 km');
    });

    it('says in its heading that it is a plan', () => {
        const host = mountVapor(TrackTotals, { totals: planned, planned: true, speedStyle: 'speed' });

        expect(host.querySelector('h2')!.textContent!.trim()).toBe('Tall for den planlagte ruten');
    });
});

describe('with the core’s numbers', () => {
    it('shows the example trip’s moving time, a pause of six minutes and a walking speed', async () => {
        const { totals } = await fixtureTrack('jotunheimen');

        const text = shown(totals!);

        expect(text.pause).toMatch(/^(6|7) min$/);
        expect(text.speed).toMatch(/^[4-6](,\d)? km\/t$/);
        expect(text.moving).toMatch(/ t \d+ min$/);
    });
});
