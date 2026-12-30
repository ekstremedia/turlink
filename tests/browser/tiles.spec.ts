// The map's own files through the real release binary and a real browser: the style loads, and so
// does everything it names, with every request going to the page's own origin. This fetches what
// MapLibre would fetch: the style, the sprite, the glyphs for each font, and byte ranges of the
// PMTiles archives. The server's rules for the files (caching, path safety) are in `tests/tiles.rs`;
// here the point is that the whole set is reachable from a browser with nothing from another host.
//
// LIMIT: the URLs are built by hand here, from the style's own fields, with no MapLibre. That the
// real map asks for nothing else is `map.spec.ts` ("what the map asks for"), which logs every request
// the page makes while the real library shows a trip in 2D and 3D (docs/map-tiles.md).
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type BrowserContext } from '@playwright/test';
import { liveMapReady } from './support';
import { START } from './trips-support';

/** One part of a line of what was asked: the address, or the range. */
type Part = (line: string) => string;
type Style = {
    sources: Record<string, { url: string }>;
    sprite: string;
    glyphs: string;
    layers: { layout?: { 'text-font'?: string[] } }[];
};

test('the style, sprite, glyphs and tiles all load from this origin', async ({ page, baseURL }) => {
    const requested: string[] = [];
    page.on('request', (request) => requested.push(request.url()));
    // The origin's own document, so `fetch` below is a same-origin request like the map's.
    await page.goto('/up');

    const loaded = await page.evaluate(async () => {
        const results: { url: string; status: number; type: string; bytes: number; range?: string }[] = [];
        const get = async (url: string, headers: Record<string, string> = {}) => {
            const response = await fetch(url, { headers });
            const body = await response.arrayBuffer();
            results.push({
                url,
                status: response.status,
                type: response.headers.get('content-type') ?? '',
                bytes: body.byteLength,
                range: response.headers.get('content-range') ?? undefined,
            });
            return new TextDecoder().decode(body);
        };

        const style = JSON.parse(await get('/map/outdoor.json')) as Style;
        for (const source of Object.values(style.sources)) {
            // pmtiles:///tiles/x.pmtiles is the PMTiles protocol over /tiles/x.pmtiles: the header, as a reader asks for it.
            await get(source.url.replace(/^pmtiles:\/\//, ''), { range: 'bytes=0-126' });
        }
        for (const suffix of ['.json', '.png', '@2x.json', '@2x.png']) {
            await get(`${style.sprite}${suffix}`);
        }
        const fonts = new Set(style.layers.flatMap((layer) => layer.layout?.['text-font'] ?? []));
        for (const font of fonts) {
            // MapLibre builds this URL from the template, with the font name encoded.
            await get(style.glyphs.replace('{fontstack}', encodeURIComponent(font)).replace('{range}', '0-255'));
        }

        return { style, results };
    });

    // The style, 2 archives, 4 sprite files and one glyph file for each of the 3 fonts.
    expect(loaded.results).toHaveLength(10);
    for (const result of loaded.results) {
        const expected = result.url.startsWith('/tiles/') ? 206 : 200;
        expect(result.status, result.url).toBe(expected);
        expect(result.bytes, result.url).toBeGreaterThan(0);
    }

    // The archives answer a range with a range, not the whole file.
    const tiles = loaded.results.filter((result) => result.url.startsWith('/tiles/'));
    expect(tiles).toHaveLength(2);
    for (const result of tiles) {
        expect(result.bytes, result.url).toBe(127);
        expect(result.range, result.url).toMatch(/^bytes 0-126\/\d+$/);
    }
    expect(loaded.results.find((result) => result.url.endsWith('.pbf'))?.type).toMatch(/protobuf|octet-stream/);
    expect(loaded.results.find((result) => result.url.endsWith('.png'))?.type).toBe('image/png');

    // Every request the browser made went to this origin.
    expect(requested.length).toBeGreaterThan(10);
    for (const url of requested) {
        expect(new URL(url).origin, url).toBe(new URL(baseURL!).origin);
    }
});

// Chrome keeps no range of an address while another range of it is on its way (`LaneSource`, `map/protocols.ts`). That does not show on
// localhost, where the answers come one by one, so the site is seen here through a server that takes its time.
test('a second visit to the map fetches no tile again, and another browser has other addresses', async ({
    browser,
    baseURL,
}) => {
    const tiles: string[] = [];
    let tileHadCookie = false;
    const slow = createServer((asked, answer) => {
        if (asked.url!.startsWith('/tiles/')) {
            tiles.push(`${asked.url} ${asked.headers.range}`);
            tileHadCookie ||= !!asked.headers.cookie;
        }
        setTimeout(() => {
            const { hostname, port } = new URL(baseURL!);
            const onward = request({ hostname, port, path: asked.url, method: asked.method, headers: asked.headers });
            onward.on('response', (got) => {
                answer.writeHead(got.statusCode!, got.headers);
                got.pipe(answer);
            });
            onward.on('error', () => answer.destroy());
            asked.pipe(onward);
        }, 100);
    });
    await new Promise<void>((ready) => slow.listen(0, '127.0.0.1', ready));
    const visit = async (context: BrowserContext) => {
        tiles.length = 0;
        const page = await context.newPage();
        await page.goto(`http://localhost:${(slow.address() as AddressInfo).port}/kart#13/${START.lat}/${START.lon}`);
        await liveMapReady(page);
        // The hillshade and the contours come after the base map: until nothing new has been asked for a while.
        let seen = -1;
        while (seen !== tiles.length) {
            seen = tiles.length;
            await page.waitForTimeout(2_000);
        }
        await page.close();
        return [...tiles].sort();
    };
    const [one, other] = [await browser.newContext(), await browser.newContext()];
    try {
        await one.addCookies([{ name: 'test-browser', value: 'synthetic', url: 'http://localhost' }]);
        const first = await visit(one);
        expect(first.length).toBeGreaterThan(5);
        expect(tileHadCookie).toBe(false);
        const [lane, range] = [0, 1].map((part) => (line: string) => line.split(' ')[part]!) as [Part, Part];
        // Two ranges that were given the same lane by chance may still cost each other their place.
        const alone = first.filter((line) => first.every((each) => each === line || lane(each) !== lane(line)));
        expect(alone.length).toBeGreaterThan(first.length / 2);
        expect((await visit(one)).filter((line) => alone.includes(line))).toEqual([]);
        const elsewhere = await visit(other);
        // When the hillshade and the contours want one tile while it is on its way, Chrome can ask for a piece of it by
        // itself. What the map asks for is the whole tile, once however many use it.
        const tilesOf = (lines: string[]) => {
            const ends = (line: string) => range(line).replace('bytes=', '').split('-').map(Number) as [number, number];
            const within = (line: string, other: string) => {
                const [[from, to], [start, end]] = [ends(line), ends(other)];
                return lane(line) === lane(other) && start <= from && to <= end && to - from < end - start;
            };
            const whole = lines.filter((line) => !lines.some((other) => within(line, other)));
            return [...new Set(whole.map(range))].sort();
        };
        expect(tilesOf(elsewhere)).toEqual(tilesOf(first));
        expect(elsewhere.filter((line) => first.includes(line)).length).toBeLessThan(first.length / 2);
    } finally {
        await Promise.all([one.close(), other.close()]);
        slow.closeAllConnections();
        slow.close();
    }
});
