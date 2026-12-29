// What the forecast panel lists out of an answer (`components/map/WeatherBox.vue`): the days from today, today's sun and
// where the wind goes. An answer can be kept over midnight, so all of it is chosen by the clock and by the date in
// Europe/Oslo, where the answer's days are (`docs/app-api.md`, "Weather").
import { OSLO, type Answer, type Day } from './model';

const isoDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: OSLO,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

/** The date in Oslo at `time`, as the answer writes its dates (`YYYY-MM-DD`). */
export const osloDate = (time: number) => isoDate.format(time);

/** The days from today on. */
export function daysFrom(answer: Answer, now: number): Day[] {
    const today = osloDate(now);
    return answer.days.filter((day) => day.date >= today);
}

/** The sun of today, or `null` when the answer's is another day's. */
export function sunToday(answer: Answer, now: number): Answer['sun'] | null {
    return answer.sun?.date === osloDate(now) ? answer.sun : null;
}

const POINTS = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const;

/** The eighth of the compass a wind of `dir` degrees comes FROM. */
export const comesFrom = (dir: number) => POINTS[Math.round(dir / 45) % 8]!;

/** How far an arrow that points north is turned to point where the wind GOES: a north wind points down. */
export const arrowTurn = (dir: number) => (dir + 180) % 360;
