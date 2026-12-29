// MET's weather warnings below the screen (R52): what is asked of our server, and what is kept and shown of them as time
// and the network go. The answers are made up, in the shape of `docs/app-api.md`, "Warnings". The pure rules (reading
// them, what a day, a place and a route hold) are `warnings-cases.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { warnedAlong, warnedAt } from '../../resources/js/warnings/applies';
import { createWarnings, type Shown } from '../../resources/js/warnings/client';
import { forgetWarnings, KEPT_CACHE } from '../../resources/js/warnings/forget';
import { answerList, NOW, outlines, shapes, weatherWarning } from './warnings-support';

const now = Date.parse(NOW);
const withWeather = (warnings: unknown[], source: object = { state: 'ok', fetched: NOW, shapes: 'e7' }) => {
    const answer = answerList();
    return { ...answer, sources: { ...answer.sources, weather: source }, weather: warnings };
};

describe('asking for and keeping MET’s warnings', () => {
    let kept: Map<string, string>;
    let list: unknown;
    let online: boolean;
    let asked: string[];
    let shown: Shown[];
    let metShapes: () => Promise<Response>;
    const fire = () => weatherWarning('a', { from: '2026-12-24T06:00:00Z', to: '2026-12-25T18:00:00Z' });

    beforeEach(() => {
        vi.useFakeTimers({ now, toFake: ['Date', 'setInterval', 'clearInterval'] });
        kept = new Map();
        asked = [];
        shown = [];
        online = true;
        list = withWeather([fire()]);
        metShapes = async () => Response.json(outlines(['a', 10, 60]));
        vi.stubGlobal('caches', {
            open: async (name: string) => ({
                match: async () => (kept.has(name) ? new Response(kept.get(name)) : undefined),
                put: async (_: string, response: Response) => void kept.set(name, await response.text()),
            }),
            delete: async (name: string) => kept.delete(name),
        });
        vi.stubGlobal('fetch', async (url: string) => {
            asked.push(url);
            if (!online) throw new TypeError('offline');
            if (url === '/api/warnings') return Response.json(list);
            if (url.endsWith('/shapes/e7')) return metShapes();
            if (url.endsWith('/shapes/aaa')) return Response.json(shapes());
            if (url.includes('/weather/'))
                return Response.json({
                    state: 'ok',
                    fetched: NOW,
                    // Its text names no end: it holds, as the list's would.
                    warnings: [{ id: 'a', level: 2, description: 'Stor fare.' }],
                });
            return new Response(null, { status: 503 });
        });
    });
    afterEach(async () => {
        await forgetWarnings();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    async function page(walking: boolean, weatherOn = true) {
        const client = createWarnings((next) => shown.push(next), 'nb', weatherOn);
        client.keep(walking);
        client.start();
        for (let turn = 0; turn < 4; turn++) await settle();
        return client;
    }
    const last = () => shown.at(-1)!.weather;

    it('asks for its shapes and texts by the same names for every place, and keeps them through a walk', async () => {
        const client = await page(true);
        expect(asked).toContain('/api/warnings/shapes/e7');
        expect(asked).toContain('/api/warnings/texts/weather/nb');
        expect(last()).toMatchObject({ state: 'ok', areas: true });
        client.stop();
        expect(kept.has(KEPT_CACHE)).toBe(true);

        online = false;
        shown = [];
        const reloaded = await page(false);
        expect(last()).toMatchObject({ state: 'old', warnings: [{ id: 'a' }], areas: true });
        await expect(reloaded.texts('weather')).resolves.toMatchObject({
            state: 'old',
            warnings: [{ description: 'Stor fare.' }],
        });
        reloaded.stop();
    });

    it('shows a kept warning with no end up to the third date from its reading, and then nothing of it', async () => {
        const open = { id: 'a', event: 'ice', level: 2, area: 'Finnmark' };
        list = withWeather([open]);
        (await page(true)).stop();
        online = false;

        // The third date from the 24th, in Norway.
        vi.setSystemTime(Date.parse('2026-12-26T20:00:00Z'));
        shown = [];
        (await page(false)).stop();
        expect(last()).toMatchObject({ state: 'old', warnings: [{ id: 'a', lapses: '2026-12-26' }] });

        vi.setSystemTime(Date.parse('2026-12-27T00:00:00Z'));
        shown = [];
        (await page(false)).stop();
        expect(last()).toMatchObject({ state: 'unavailable', warnings: [] });
        expect(kept.has(KEPT_CACHE)).toBe(false);
    });

    it('names those that only lapsed, while another warning keeps the old list up', async () => {
        const open = { id: 'a', event: 'ice', level: 2, area: 'Finnmark' };
        const lasting = weatherWarning('b', { to: '2026-12-30T18:00:00Z' });
        list = withWeather([open, lasting]);
        (await page(true)).stop();
        expect(last()).toMatchObject({ state: 'ok', lapsed: [] });
        online = false;

        vi.setSystemTime(Date.parse('2026-12-27T00:00:00Z'));
        shown = [];
        (await page(false)).stop();
        expect(last()).toMatchObject({ state: 'old', warnings: [{ id: 'b' }], lapsed: ['a'] });
    });

    it('keeps its warnings while their areas are on their way, and when they cannot be had', async () => {
        const line = [[[9.5, 60.5] as [number, number], [11.5, 60.5] as [number, number]]];
        metShapes = () => new Promise<Response>(() => {});
        const waiting = await page(false);
        expect(last()).toMatchObject({ state: 'ok', warnings: [{ id: 'a' }], areas: false, pending: true });
        // Whether the place or the line is in it cannot be told yet.
        expect(warnedAt(shown.at(-1)!, 10.5, 60.5, now).weather).toBeNull();
        expect(warnedAlong(shown.at(-1)!, line, now).weather.untold).toContain('2026-12-24');
        waiting.stop();

        metShapes = async () => new Response(null, { status: 503 });
        shown = [];
        (await page(false)).stop();
        expect(last()).toMatchObject({ state: 'ok', areas: false, pending: false, shapes: null });
        expect(warnedAt(shown.at(-1)!, 8, 59, now).weather).toMatchObject([{ id: 'a', everywhere: true }]);
    });

    it('is not available where the site has it and nothing says, and is nothing where the site has not', async () => {
        list = answerList();
        const on = await page(false);
        expect(last()).toMatchObject({ state: 'unavailable', warnings: [] });
        on.stop();
        shown = [];
        const off = await page(false, false);
        expect(last()).toBeNull();
        off.stop();
        // Without a network and without a copy.
        online = false;
        shown = [];
        (await page(false)).stop();
        expect(last()).toMatchObject({ state: 'unavailable' });
        shown = [];
        (await page(false, false)).stop();
        expect(last()).toBeNull();
    });
});
