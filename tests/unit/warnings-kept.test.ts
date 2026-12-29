// The copy of the warnings kept through a walk (R52, `warnings/kept.ts`): what is written and asked while a walk is on,
// what a page without a network then shows, as old and only while it holds, and what takes it away. Cache Storage is a map.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createWarnings, EVERY_MS, type Shown } from '../../resources/js/warnings/client';
import { forgetWarnings, KEPT_CACHE } from '../../resources/js/warnings/forget';
import { answerList, areaWarning, NOW, outlines, shapes } from './warnings-support';

/** Cache Storage with one string per cache and address. */
function storage() {
    const names = new Map<string, Map<string, string>>();
    return {
        names,
        /** The one entry, read. */
        kept: () => {
            const [body] = [...(names.get(KEPT_CACHE)?.values() ?? [])];
            return body === undefined ? null : JSON.parse(body);
        },
        open: async (name: string) => {
            const cache = names.get(name) ?? names.set(name, new Map()).get(name)!;
            return {
                match: async (address: string) => (cache.has(address) ? new Response(cache.get(address)) : undefined),
                put: async (address: string, response: Response) => void cache.set(address, await response.text()),
            };
        },
        delete: async (name: string) => names.delete(name),
    };
}

const DAY = { RegionId: 3003, RegionName: 'Nordenskiöld Land', DangerLevel: '3', MainText: 'Vær varsom.' };
const wholes = (fetched: string) => ({
    state: 'ok',
    fetched,
    warnings: [{ ...DAY, ValidFrom: '2026-12-23T23:00:00.000Z', ValidTo: '2026-12-24T22:59:59.000Z' }],
});
const floodWholes = (fetched: string) => ({
    state: 'ok',
    fetched,
    warnings: [{ Id: '1', ActivityLevel: '3', ValidFrom: areaWarning(1).from, ValidTo: areaWarning(1).to }],
});

let cache: ReturnType<typeof storage>;
let asked: Array<{ url: string; init: RequestInit }>;
let online: boolean;
/** The list our server answers. */
let list: ReturnType<typeof answerList>;
/** The `fetched` of the texts our server answers, or `null` where they do not come. */
let textsAt: string | null;
let shown: Shown[];

beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(NOW), toFake: ['Date', 'setInterval', 'clearInterval'] });
    cache = storage();
    asked = [];
    shown = [];
    online = true;
    textsAt = NOW;
    list = answerList('aaa', [areaWarning(1, 3)]);
    vi.stubGlobal('caches', cache);
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        asked.push({ url, init });
        if (!online) throw new TypeError('offline');
        if (url === '/api/warnings') return Response.json(list);
        if (url.endsWith('/shapes/aaa')) return Response.json(shapes());
        if (url.endsWith('/shapes/f10d')) return Response.json(outlines([1, 10, 60]));
        if (textsAt === null) return new Response(null, { status: 503 });
        return Response.json(url.includes('/flood/') ? floodWholes(textsAt) : wholes(textsAt));
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const addresses = () => asked.map((one) => one.url);
/** Lets the answers and the writes on their way arrive. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const last = () => shown.at(-1)!;

/** A page's client, started, with a walk on or not, once it has said what there is. */
async function page(walking: boolean, language: 'nb' | 'en' = 'nb') {
    const client = createWarnings((next) => shown.push(next), language);
    client.keep(walking);
    client.start();
    await settle();
    await settle();
    return client;
}

/** A walk with the network, then the page as it is after a reload without one, `later` ms on. */
async function reloadedOffline(later = 60_000, language: 'nb' | 'en' = 'nb') {
    (await page(true)).stop();
    online = false;
    shown = [];
    vi.setSystemTime(Date.parse(NOW) + later);
    return page(false, language);
}

describe('while a walk is on', () => {
    it('switches the language of the saved warnings without refetching the list or shapes', async () => {
        const client = await page(true);
        asked = [];
        client.setLanguage('en');
        await settle();
        expect(addresses()).toEqual(['/api/warnings/texts/avalanche/en', '/api/warnings/texts/flood/en']);
        expect(cache.kept().language).toBe('en');
        client.setLanguage('en');
        await settle();
        expect(asked).toHaveLength(2);
        client.stop();
    });

    it('keeps the list, its shapes and the whole warnings, asked for as anywhere', async () => {
        const client = await page(true);
        expect(addresses()).toEqual([
            '/api/warnings',
            '/api/warnings/shapes/aaa',
            '/api/warnings/shapes/f10d',
            // Every source that has something; landslide has nothing.
            '/api/warnings/texts/avalanche/nb',
            '/api/warnings/texts/flood/nb',
        ]);
        for (const { url, init } of asked) {
            expect(init, url).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
            if (url.includes('/texts/')) expect(init.cache).toBe('no-cache');
        }
        const kept = cache.kept();
        expect(Object.keys(kept).sort()).toEqual(['language', 'list', 'received', 'shapes', 'texts']);
        expect(kept.list).toEqual(list);
        expect(Object.keys(kept.shapes)).toEqual(['avalanche', 'flood']);
        expect(Object.keys(kept.texts)).toEqual(['avalanche', 'flood']);

        // The same list again asks for no texts; a newer one asks for them anew.
        asked = [];
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        expect(addresses()).toEqual(['/api/warnings']);
        list.sources.avalanche.fetched = textsAt = '2026-12-24T12:10:00.000Z';
        asked = [];
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        expect(addresses()).toEqual(['/api/warnings', '/api/warnings/texts/avalanche/nb']);
        client.stop();
    });

    it('keeps nothing and asks for no texts without one, until one starts', async () => {
        const client = await page(false);
        expect(cache.kept()).toBeNull();
        expect(addresses().some((url) => url.includes('/texts/'))).toBe(false);

        client.keep(true);
        await settle();
        await settle();
        expect(Object.keys(cache.kept().texts)).toEqual(['avalanche', 'flood']);
        client.stop();
    });

    it('replaces the copy with a newer answer, and drops what a source no longer warns of', async () => {
        const client = await page(true);
        list = answerList('aaa');
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        const kept = cache.kept();
        expect(kept.list.flood).toEqual([]);
        expect(Object.keys(kept.shapes)).toEqual(['avalanche']);
        expect(Object.keys(kept.texts)).toEqual(['avalanche']);

        // The walk is over: the next answer takes the copy away.
        client.keep(false);
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        expect(cache.kept()).toBeNull();
        client.stop();
    });
});

describe('a newer answer with nothing left in it', () => {
    it('takes the copy with it, through a walk too', async () => {
        const client = await page(true);
        // The flood warning is cancelled while the avalanche forecast is not to be had.
        list = { ...answerList('aaa'), avalanche: [] };
        list.sources.avalanche.state = 'unavailable';
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        expect(cache.kept()).toBeNull();
        client.stop();
    });
});

describe('without a network, after a reload', () => {
    it('shows the copy as old, with its time, and reads its texts', async () => {
        const client = await reloadedOffline();
        expect(last().avalanche).toMatchObject({ state: 'old', fetched: NOW, areas: true });
        expect(last().flood).toMatchObject({ state: 'old', fetched: NOW, areas: true });
        expect(last().flood.warnings).toHaveLength(1);
        // Nothing of an old list says that nothing is warned.
        expect(last().landslide.state).toBe('unavailable');
        expect(shown.map((one) => one.avalanche.state)).not.toContain('ok');

        await expect(client.texts('avalanche')).resolves.toMatchObject({ state: 'old', fetched: NOW });
        await expect(client.texts('flood')).resolves.toMatchObject({ state: 'old' });
        await expect(client.texts('landslide')).resolves.toEqual({ state: 'unavailable', warnings: [] });

        // The network is back: what our server says takes over.
        online = true;
        list = answerList('aaa');
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        expect(last().avalanche.state).toBe('ok');
        expect(last().flood).toMatchObject({ state: 'ok', warnings: [] });
        expect(cache.kept()).toBeNull();
        client.stop();
    });

    it('never shows a text from before its list, nor one in another language', async () => {
        const first = await page(true);
        // The list moves on and its texts do not come: the ones held are of the list before.
        list.sources.avalanche.fetched = '2026-12-24T12:10:00.000Z';
        textsAt = null;
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        first.stop();
        online = false;
        const client = await page(false);
        await expect(client.texts('avalanche')).resolves.toEqual({ state: 'unavailable', warnings: [] });
        await expect(client.texts('flood')).resolves.toMatchObject({ state: 'old' });
        client.stop();

        const english = await page(false, 'en');
        await expect(english.texts('flood')).resolves.toEqual({ state: 'unavailable', warnings: [] });
        english.stop();
    });

    it('drops what has run out, and removes a copy in which nothing holds', async () => {
        // Past the 24th: the avalanche's second day holds, the flood warning until 05:59 on the 25th.
        let client = await reloadedOffline(12 * 3_600_000);
        expect(last().avalanche.days.map((day) => day.date)).toEqual(['2026-12-25']);
        expect(last().flood.warnings).toHaveLength(1);
        await expect(client.texts('avalanche')).resolves.toEqual({ state: 'unavailable', warnings: [] });

        // Both have run out while the page stood open.
        vi.setSystemTime(Date.parse('2026-12-26T00:00:00Z'));
        await vi.advanceTimersByTimeAsync(60_000);
        await settle();
        expect(last().avalanche).toMatchObject({ state: 'unavailable', days: [] });
        expect(last().flood).toMatchObject({ state: 'unavailable', warnings: [] });
        expect(cache.kept()).toBeNull();
        client.stop();

        // And one that had run out before the page was loaded.
        online = true;
        vi.setSystemTime(Date.parse(NOW));
        client = await reloadedOffline(48 * 3_600_000);
        expect(last().avalanche).toMatchObject({ state: 'unavailable', days: [] });
        expect(cache.kept()).toBeNull();
        client.stop();
    });

    it('has nothing after “Remove everything from this device”', async () => {
        (await page(true)).stop();
        await forgetWarnings();
        expect(cache.names.has(KEPT_CACHE)).toBe(false);
        online = false;
        shown = [];
        (await page(false)).stop();
        for (const source of ['avalanche', 'flood', 'landslide'] as const)
            expect(last()[source].state).toBe('unavailable');
    });
});

describe('storage that fails', () => {
    it.each([
        ['absent', undefined],
        ['refused', { open: () => Promise.reject(new Error('SecurityError')), delete: () => Promise.reject() }],
    ])('leaves the warnings as they are where it is %s', async (_, broken) => {
        vi.stubGlobal('caches', broken);
        const client = await page(true);
        expect(last().avalanche).toMatchObject({ state: 'ok', areas: true });
        await expect(client.texts('avalanche')).resolves.toMatchObject({ state: 'ok' });
        await expect(forgetWarnings()).resolves.toBeUndefined();
        online = false;
        shown = [];
        (await page(false)).stop();
        expect(last().avalanche.state).toBe('unavailable');
        client.stop();
    });

    it('leaves no older copy standing in when a newer cannot be written', async () => {
        const client = await page(true);
        const open = cache.open;
        cache.open = async (name) => ({
            ...(await open(name)),
            put: () => Promise.reject(new Error('QuotaExceededError')),
        });
        list = answerList('aaa');
        await vi.advanceTimersByTimeAsync(EVERY_MS);
        await settle();
        expect(cache.kept()).toBeNull();
        client.stop();
    });
});
