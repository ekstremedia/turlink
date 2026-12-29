// Made-up answers of our own server for the warnings (`docs/app-api.md`, "Warnings"): two square avalanche regions, two days,
// and flood and landslide warnings with square areas.
import type { Shown, ShownAvalanche, ShownHazard, ShownWeather } from '../../resources/js/warnings/client';
import type { AreaWarning, Outlines, Region, Shapes, WeatherWarning } from '../../resources/js/warnings/model';

/** Noon UTC on a winter's day; the first day of `answerList` ends eleven hours later. */
export const NOW = '2026-12-24T12:00:00.000Z';

const day = (date: string, before: string, levels: Record<string, number>) => ({
    date,
    from: `${before}T23:00:00.000Z`,
    to: `${date}T22:59:59.000Z`,
    levels,
});

/** A flood or landslide warning of the day of `NOW`, 07:00 to 06:59 in Norway. */
export const areaWarning = (id: number, level = 2, area = 'Deler av Østlandet'): AreaWarning => ({
    id,
    level,
    from: '2026-12-24T06:00:00.000Z',
    to: '2026-12-25T05:59:00.000Z',
    area,
});

/** One of MET's warnings in brief: a yellow forest fire one that holds through the day of `NOW`. */
export const weatherWarning = (id: string, more: Partial<WeatherWarning> = {}): WeatherWarning => ({
    id,
    event: 'forestFire',
    level: 2,
    from: '2026-12-24T06:00:00.000Z',
    to: '2026-12-24T18:00:00.000Z',
    area: 'Deler av Østlandet',
    area_en: 'Parts of Østlandet',
    ...more,
});

/** The list: avalanche with its shapes' hash, and each hazard `ok` with its warnings and, with any, `<source>Hash`. */
export const answerList = (hash = 'aaa', flood: AreaWarning[] = [], landslide: AreaWarning[] = []) => ({
    sources: {
        avalanche: { state: 'ok', fetched: NOW, shapes: hash },
        flood: { state: 'ok', fetched: NOW, ...(flood.length && { shapes: 'f10d' }) },
        landslide: { state: 'ok', fetched: NOW, ...(landslide.length && { shapes: '511de' }) },
    },
    flood,
    landslide,
    avalanche: [
        day('2026-12-24', '2026-12-23', { '3003': 3, '3028': 2 }),
        day('2026-12-25', '2026-12-24', { '3003': 2 }),
    ],
});

/** A square region of `side` degrees with its south-west corner at `[lon, lat]`. */
export function square(
    id: number,
    name: string,
    lon: number,
    lat: number,
    holes: Array<Array<[number, number]>> = [],
    side = 1,
): Region {
    const ring: Array<[number, number]> = [
        [lon, lat],
        [lon + side, lat],
        [lon + side, lat + side],
        [lon, lat + side],
        [lon, lat],
    ];
    return {
        type: 'Feature',
        id,
        properties: { name, type: 'A' },
        geometry: { type: 'MultiPolygon', coordinates: [[ring, ...holes]] },
    };
}

export const shapes = (): Shapes => ({
    type: 'FeatureCollection',
    features: [square(3003, 'Nordenskiöld Land', 10, 60), square(3028, 'Jotunheimen', 12, 60)],
});

/** The areas of hazard warnings: squares of one degree at `[id, lon, lat]`. */
export const outlines = (...at: Array<[number | string, number, number]>): Outlines => ({
    type: 'FeatureCollection',
    features: at.map(([id, lon, lat]) => {
        const { type, geometry } = square(0, '', lon, lat);
        return { type, id, geometry };
    }),
});

export const shownAvalanche = (more: Partial<ShownAvalanche> = {}): ShownAvalanche => ({
    state: 'ok',
    fetched: NOW,
    days: answerList().avalanche,
    shapes: shapes(),
    areas: true,
    pending: false,
    ...more,
});
export const shownHazard = (more: Partial<ShownHazard> = {}): ShownHazard => ({
    state: 'ok',
    fetched: NOW,
    warnings: [],
    shapes: null,
    areas: true,
    pending: false,
    ...more,
});
export const shownWeather = (more: Partial<ShownWeather> = {}): ShownWeather => ({
    state: 'ok',
    fetched: NOW,
    warnings: [],
    shapes: null,
    areas: true,
    pending: false,
    ...more,
});
export const shownAll = (more: Partial<Shown> = {}): Shown => ({
    avalanche: shownAvalanche(),
    flood: shownHazard(),
    landslide: shownHazard(),
    weather: null,
    ...more,
});
