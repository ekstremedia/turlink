// What the forecast panel lists and how it reads the answer (`resources/js/weather/box.ts`): the days are Norway's, and an
// answer that was kept over midnight lists nothing that is over.
import { describe, expect, it } from 'vite-plus/test';
import { arrowTurn, comesFrom, daysFrom, osloDate, sunToday } from '../../resources/js/weather/box';
import { answer, NOON } from './weather-support';

const HOUR = 3_600_000;
/** 10 March 2026, 23:30 in Norway. */
const LATE = Date.parse('2026-03-10T22:30:00Z');

describe('the dates', () => {
    it("are Norway's, in winter and summer", () => {
        expect(osloDate(Date.parse('2026-03-10T23:00:00Z'))).toBe('2026-03-11');
        expect(osloDate(Date.parse('2026-03-10T22:59:00Z'))).toBe('2026-03-10');
        expect(osloDate(Date.parse('2026-06-10T22:00:00Z'))).toBe('2026-06-11');
    });
});

describe('the days and the sun', () => {
    const days = ['2026-03-09', '2026-03-10', '2026-03-11'].map((date) => ({ date, partial: false }));

    it('skip the days before today', () => {
        expect(daysFrom(answer({ days }), NOON).map((day) => day.date)).toEqual(['2026-03-10', '2026-03-11']);
        expect(daysFrom(answer({ days }), LATE + HOUR).map((day) => day.date)).toEqual(['2026-03-11']);
    });

    it("show the sun only when it is today's", () => {
        expect(sunToday(answer(), NOON)).toEqual({ date: '2026-03-10', state: 'midnight_sun' });
        expect(sunToday(answer(), LATE + HOUR)).toBeNull();
    });
});

describe('the wind', () => {
    it('is named by where it comes from, to an eighth of the compass', () => {
        expect([0, 22, 23, 90, 180, 270, 337, 338, 359].map(comesFrom)).toEqual([
            'n',
            'n',
            'ne',
            'e',
            's',
            'w',
            'nw',
            'n',
            'n',
        ]);
    });

    it('has an arrow that points where it goes', () => {
        expect(arrowTurn(0)).toBe(180);
        expect(arrowTurn(270)).toBe(90);
        expect(arrowTurn(180)).toBe(0);
    });
});
