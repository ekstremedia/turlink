// Before and after: the five figures, each as it was, as it is and what changed, written in the visitor's
// language, with a figure the file cannot give written as unknown and a change too small to show as unchanged.
import { describe, expect, it } from 'vite-plus/test';
import EditCompare from '../../resources/js/components/EditCompare.vue';
import type { Totals } from '../../resources/js/gpx/track';
import en from '../../lang/en.json';
import { fixtureText, openForEditing } from '../unit/support';
import { mountVapor } from './mount';

const totals = (overrides: Partial<Totals> = {}): Totals => ({
    distanceM: 5000,
    ascentM: 300,
    descentM: 280,
    highestM: 1400,
    lowestM: 1100,
    durationS: 4000,
    elapsedS: 4000,
    movingTimeS: 3600,
    pauseTimeS: 400,
    averageMovingSpeedMs: 1.4,
    ...overrides,
});

const cell = (host: HTMLElement, row: string, which: 'original' | 'edited' | 'change') =>
    host.querySelector(`[data-compare="${row}"] [data-compare-cell="${which}"]`)!.textContent!.trim();

describe('EditCompare', () => {
    it('is a table of the figures the visitor decides by, with a header for its columns and a name for each row', () => {
        const host = mountVapor(EditCompare, { original: totals(), edited: totals() });

        expect([...host.querySelectorAll('[data-compare]')].map((row) => row.getAttribute('data-compare'))).toEqual([
            'distance',
            'ascent',
            'descent',
            'duration',
            'moving',
        ]);
        expect([...host.querySelectorAll('thead th')].map((th) => th.textContent!.trim())).toEqual([
            'Tall',
            'Original',
            'Redigert',
            'Endring',
        ]);
        expect([...host.querySelectorAll('tbody th[scope="row"]')].map((th) => th.textContent!.trim())).toEqual([
            'Distanse',
            'Stigning',
            'Nedstigning',
            'Varighet',
            'Tid i bevegelse',
        ]);
        expect(host.querySelector('section')!.getAttribute('aria-labelledby')).toBe('gpx-compare-heading');
    });

    it('writes each figure as it was and as it is, and the change with its sign', () => {
        const host = mountVapor(EditCompare, {
            original: totals(),
            edited: totals({ distanceM: 4200, ascentM: 340, descentM: 280, elapsedS: 3000, movingTimeS: 3000 }),
        });

        expect([
            cell(host, 'distance', 'original'),
            cell(host, 'distance', 'edited'),
            cell(host, 'distance', 'change'),
        ]).toEqual(['5 km', '4,2 km', '−800 m']);
        expect(cell(host, 'ascent', 'change')).toBe('+40 m');
        expect(cell(host, 'duration', 'change')).toBe('−17 min');
        expect(cell(host, 'moving', 'edited')).toBe('50 min');
    });

    it('says unchanged for a figure that did not change, and for one whose change is too small to be written', () => {
        const host = mountVapor(EditCompare, {
            original: totals({ distanceM: 5000 }),
            edited: totals({ distanceM: 5000.2, descentM: 280.3 }),
        });

        expect(cell(host, 'distance', 'change')).toBe('uendret');
        expect(cell(host, 'descent', 'change')).toBe('uendret');
        expect(cell(host, 'ascent', 'change')).toBe('uendret');
    });

    it('says unknown, never zero, for a figure the file cannot give, before or after', () => {
        const host = mountVapor(EditCompare, {
            original: totals({ ascentM: null, descentM: null, elapsedS: null, movingTimeS: null }),
            edited: totals({ ascentM: null, descentM: 0, elapsedS: null, movingTimeS: 100 }),
        });

        expect([
            cell(host, 'ascent', 'original'),
            cell(host, 'ascent', 'edited'),
            cell(host, 'ascent', 'change'),
        ]).toEqual(['ukjent', 'ukjent', 'ukjent']);
        expect([
            cell(host, 'descent', 'original'),
            cell(host, 'descent', 'edited'),
            cell(host, 'descent', 'change'),
        ]).toEqual(['ukjent', '0 m', 'ukjent']);
        expect(cell(host, 'moving', 'change')).toBe('ukjent');
    });

    it('speaks English when the page does', () => {
        const host = mountVapor(
            EditCompare,
            { original: totals(), edited: totals({ distanceM: 4000 }) },
            { locale: 'en', messages: en },
        );

        expect(host.querySelector('h2')!.textContent).toBe('Before and after editing');
        expect(cell(host, 'distance', 'change')).toBe('−1 km');
        expect(host.querySelector('[data-compare="ascent"] [data-compare-cell="change"]')!.textContent).toBe(
            'unchanged',
        );
    });

    it('compares the file as it was opened with the trip after real edits, both measured by the core', async () => {
        const { editing, track } = await openForEditing(fixtureText('loop'));
        editing.toggle();
        editing.select(200);
        await editing.trimEndHere();
        const edited = track();

        const host = mountVapor(EditCompare, { original: edited.edit.original!, edited: edited.totals! });

        expect(cell(host, 'distance', 'change').startsWith('−')).toBe(true);
        expect(cell(host, 'distance', 'original')).not.toBe(cell(host, 'distance', 'edited'));
    });
});
