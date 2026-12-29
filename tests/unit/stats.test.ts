// The ridge and its calendar use the walk's local dates, including when the browser is a day behind.
import { describe, expect, it } from 'vite-plus/test';
import {
    adjacent,
    changePeriod,
    comparison,
    habits,
    initial,
    norway,
    peaks,
    period,
    today,
    totals,
    type Day,
    type Detail,
} from '../../resources/js/stats/calendar';

function walk(date: string, metres = 500, starts = 1): Day {
    return [date, [metres, 300, 600, 12], starts, [starts, starts, starts]];
}

describe('statistics navigation', () => {
    const days = [walk('2023-12-30'), walk('2024-02-29'), walk('2024-05-01'), walk('2024-05-21')];
    const now = '2024-06-01';

    it('reads today on either side of midnight in the viewer’s time zone', () => {
        const local = (instant: string, offset: number) =>
            Object.assign(new Date(instant), { getTimezoneOffset: () => offset });
        expect(today(local('2024-12-31T23:30:00Z', -60))).toBe('2025-01-01');
        expect(today(local('2024-03-01T00:30:00Z', 120))).toBe('2024-02-29');
    });

    it('accepts valid fragments and falls back to the newest occupied month', () => {
        expect(['2024-02-29', '2024-02', '2024', 'all'].map(period)).toEqual(['day', 'month', 'year', 'all']);
        for (const key of ['2024-02-29', '2024-03', '2023', 'all']) expect(initial('#' + key, days, now)).toBe(key);
        for (const hash of ['', '#2024-02-30', '#2024-13', '#2022', '#2024-06-02', '#2024-5', '#other'])
            expect(initial(hash, days, now)).toBe('2024-05');
        expect(initial('', [], now)).toBe('2024-06');
    });

    it('skips empty days but visits intervening months and stops at both ends', () => {
        expect(adjacent('2023-12-30', 1, days, now)).toBe('2024-02-29');
        expect(adjacent('2024-05-01', -1, days, now)).toBe('2024-02-29');
        expect(adjacent('2024-05-21', 1, days, now)).toBeUndefined();
        expect(adjacent('2023-12', 1, days, now)).toBe('2024-01');
        expect(adjacent('2023-12', -1, days, now)).toBeUndefined();
        expect(adjacent('2024-06', 1, days, now)).toBeUndefined();
        expect(adjacent('2024', -1, days, now)).toBe('2023');
        expect(adjacent('all', -1, days, now)).toBeUndefined();
        expect(adjacent('2024', 1, [], now)).toBeUndefined();
    });

    it('keeps a selected walk going up and down, otherwise finds the latest actual walk', () => {
        const selected = '2024-02-29';
        expect(changePeriod('year', selected, selected, days)).toBe('2024');
        expect(changePeriod('month', '2024', selected, days)).toBe('2024-02');
        expect(changePeriod('day', 'all', selected, days)).toBe(selected);
        expect(changePeriod('day', '2024-05', selected, days)).toBe('2024-05-21');
        expect(changePeriod('month', '2024', '2024-03-01', days)).toBe('2024-05');
        expect(changePeriod('day', '2023', '', days)).toBe('2023-12-30');
    });

    it('keeps a walk across the date line reachable in all time and with the arrows', () => {
        const walks = [walk('2024-12-31'), walk('2025-01-01')];
        const here = '2024-12-31';
        expect(initial('#2025-01-01', walks, here)).toBe('2025-01-01');
        expect(adjacent('2024-12', 1, walks, here)).toBe('2025-01');
        expect(adjacent('2024', 1, walks, here)).toBe('2025');
        expect(peaks('all', walks, null, here).map((p) => p.target)).toEqual(['2024-12-31', '2025-01-01']);
    });
});

describe('statistics peaks and totals', () => {
    it('keeps unknown sensors distinct from zero and sums optional energy in the same bucket', () => {
        const missing: Day = ['2024-02-02', [250, 200, null, null], 1, [1, 0, 0]];
        const flat: Day = ['2024-02-03', [500, 350, 0, 0, 45], 1, [1, 1, 1]];
        const last: Day = ['2024-02-04', [300, 250, 40, 8, 32], 1, [1, 1, 1]];
        expect(totals([missing])).toEqual([250, 200, null, null]);
        expect(totals([missing, flat])).toEqual([750, 550, 0, 0, 45]);
        expect(peaks('2024', [missing, flat, last], null, '2024-06-01').find((p) => p.target)?.values).toEqual([
            1050, 800, 40, 8, 77,
        ]);
    });

    it('leaves gaps in the 24 hours and has no deeper link from a single hour', () => {
        const key = '2024-02-29';
        const detail: Detail = {
            month: '2024-02',
            days: { [key]: { hours: [[23, [800, 720, null, 0, 64]]], walks: [] } },
        };
        const graph = peaks(key, [], detail, key);
        expect(graph).toHaveLength(24);
        expect(graph[0].values).toBeNull();
        expect(graph[23]).toEqual({ date: '23', end: '', values: [800, 720, null, 0, 64], target: '' });
    });

    it('keeps empty leap-month days and empty months between the first walk and today', () => {
        const days = [walk('2024-02-29')];
        const month = peaks('2024-02', days, null, '2024-04-01');
        expect(month).toHaveLength(29);
        expect(month[0].values).toBeNull();
        expect(month[28].target).toBe('2024-02-29');
        const all = peaks('all', days, null, '2024-04-01');
        expect(all.map((p) => p.date)).toEqual(['2024-02-01', '2024-03-01', '2024-04-01']);
        expect(all.map((p) => p.target)).toEqual(['2024-02-29', '', '']);
    });

    it('clips Monday weeks at year boundaries and targets the last walk in a cross-month week', () => {
        const sparse = [walk('2020-01-31'), walk('2020-12-31')];
        const year = peaks('2020', sparse, null, '2021-01-01');
        expect(year).toHaveLength(53);
        expect(year[0]).toMatchObject({ date: '2020-01-01', end: '2020-01-05' });
        expect(year[4]).toMatchObject({ date: '2020-01-27', end: '2020-02-02', target: '2020-01-31' });
        expect(year[52]).toMatchObject({ date: '2020-12-28', end: '2020-12-31' });
        const both = peaks('2020', [sparse[0], walk('2020-02-01')], null, '2021-01-01');
        expect(both[4].target).toBe('2020-02-01');
        expect(both[4].values?.[0]).toBe(1000);
    });
});

describe('fair comparisons', () => {
    it('clamps March to February and a leap day to the preceding year’s February', () => {
        const days = [
            walk('2023-02-28', 900, 2),
            walk('2023-03-01', 9000),
            walk('2024-02-29', 600, 2),
            walk('2024-03-31', 800, 2),
        ];
        expect(comparison('2024-03', days, 0, '2024-03-31')).toEqual({
            previous: '2024-02',
            until: '2024-02-29',
            partial: true,
            delta: 200,
        });
        expect(comparison('2024', days.slice(0, 3), 0, '2024-02-29')).toEqual({
            previous: '2023',
            until: '2023-02-28',
            partial: true,
            delta: -300,
        });
    });

    it('uses equivalent elapsed dates only while a month is in progress', () => {
        const days = [walk('2024-01-05', 200, 2), walk('2024-01-31', 400), walk('2024-02-09', 500, 2)];
        expect(comparison('2024-02', days, 0, '2024-02-10')).toMatchObject({
            until: '2024-01-10',
            partial: true,
            delta: 300,
        });
        expect(comparison('2024-02', days, 0, '2024-03-01')).toMatchObject({
            until: '2024-01-31',
            partial: false,
            delta: -100,
        });
        expect(comparison('2024-02', days, 1, '2024-02-10')?.delta).toBe(0);
    });

    it('needs two walk starts on each side and never compares days or all time', () => {
        const now = '2024-03-31';
        const days = [walk('2024-01-01', 500, 2), walk('2024-02-01'), walk('2024-03-01', 500, 2)];
        for (const key of ['2024-01', '2024-02', '2024-03', '2024-03-01', 'all'])
            expect(comparison(key, days, 0, now)).toBeUndefined();
    });

    it('withholds only the affected measure when coverage is partial or an estimate is missing', () => {
        const days: Day[] = [
            ['2024-01-01', [800, 600, 300, 10, 50], 2, [2, 1, 2]],
            ['2024-02-01', [900, 800, 800, 12, 80], 2, [2, 2, 1]],
        ];
        const compare = (measure: 0 | 2 | 3 | 4) => comparison('2024-02', days, measure, '2024-03-01');
        expect(compare(0)?.delta).toBe(100);
        expect(compare(2)).toBeUndefined();
        expect(compare(3)).toBeUndefined();
        expect(compare(4)?.delta).toBe(30);
        days[0][1].pop();
        expect(compare(4)).toBeUndefined();
    });
});

describe('habits and distance milestones', () => {
    it('requires five starts, chooses the earliest tied day and ignores hours outside the period', () => {
        const days = [walk('2024-01-01', 600, 3), walk('2024-01-07', 600, 2)];
        const clock = Array<number>(24).fill(0);
        clock[17] = 600;
        clock[18] = 600;
        const months = { '2024-01': clock, '2024-02': [2000] };
        expect(habits('2024-01', days.slice(0, 1), months, null)).toBeUndefined();
        expect(habits('2024-01', days, months, null)).toEqual({ hour: 17, weekday: 0 });
        expect(habits('all', days, months, null)).toEqual({ hour: 0, weekday: 0 });
    });

    it('uses the day’s own hours, including a window over midnight', () => {
        const key = '2024-01-07';
        const detail: Detail = {
            month: '2024-01',
            days: {
                [key]: {
                    hours: [
                        [0, [400, 300, null, null]],
                        [23, [600, 400, null, null]],
                    ],
                    walks: [],
                },
            },
        };
        const days = [walk(key, 1000, 5)];
        expect(habits(key, days, {}, null)).toBeUndefined();
        expect(habits(key, days, {}, detail)).toEqual({ hour: 23, weekday: 6 });
    });

    it('restarts the line exactly at Nordkapp and keeps every completed crossing', () => {
        expect(norway(2_517_999)).toEqual({ count: 0, length: 2_518_000, distance: 2_517_999 });
        expect(norway(2_518_000)).toEqual({ count: 1, length: 2_518_000, distance: 0 });
        expect(norway(5_036_250)).toEqual({ count: 2, length: 2_518_000, distance: 250 });
    });
});
