// What the browser knows of the radar's pictures (R54, `resources/js/radar/`): where a place is in one, what one says of what the
// map shows, how what no radar sees is taken out of it, what is asked of our server and when, and which picture is on show. Nothing asks MET. The pure rules'
// cases are `radar-cases.json`, which the Android app is held to as well.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { AGAIN_MS, createRadar, MOST_MS, type Shown } from '../../resources/js/radar/client';
import { createFilm, MOST } from '../../resources/js/radar/film';
import {
    bare,
    grid,
    outIn,
    parseList,
    read,
    sizeOf,
    stateOf,
    withNear,
    type List,
    type Out,
    type Part,
    type Picture,
    type Seen,
    type State,
} from '../../resources/js/radar/model';
import { createPlayer, REST_MS, STEP_MS, type Playing } from '../../resources/js/radar/player';
import type { Box } from '../../resources/js/trips/geometry';
import { readCases } from './cases';
import { answer, chunksOf, NOW, picturesAt, png, stubPictures, urlAt } from './radar-support';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

interface Cases {
    parseList: Array<{ name: string; answer: unknown; expect: unknown }>;
    stateOf: Array<{ name: string; state: State; newest: string | null; now: string; expect: State }>;
    at: Array<{ place: [number, number]; expect: { x: number; y: number } }>;
    part: Array<{ name: string; box: Box; more: number; expect: Part | null }>;
    corners: Array<{ part: Part; expect: Array<[number, number]> }>;
    leaves: Array<{ box: Box; expect: boolean }>;
    withNear: Array<{ name: string; box: Box; middle: [number, number]; expect: Box }>;
    outIn: Array<{ name: string; out: Out[]; box: Box; expect: string[] }>;
    read: Array<{
        name: string;
        all: Kind;
        spots: Array<Part & { is: Kind }>;
        view: Part | null;
        middle: { x: number; y: number };
        leaves: boolean;
        expect: Seen;
    }>;
}
/** What a pixel is, by its opacity. */
const OPACITY = { dry: 0, light: 191, moderate: 209, heavy: 240, unseen: 46, unknown: 1 };
type Kind = keyof typeof OPACITY;

/** The rules that the Android app is held to as well: a new case goes in the file. */
describe('the shared cases', () => {
    const cases = readCases<Cases>('tests/unit/radar-cases.json');
    // The bounds and size of the server's own.
    const norway = grid([4.1, 57.498099, 31.516582, 71.6], 1526, 1874);
    const iso = (at: number) => new Date(at).toISOString();

    it.each(cases.parseList)('reads the answer: $name', ({ answer: body, expect: expected }) => {
        const list = parseList(body);
        expect(
            list && {
                ...list,
                next: iso(list.next),
                pictures: list.pictures.map(({ at, url }) => ({ time: iso(at), url })),
            },
        ).toEqual(expected);
    });

    it.each(cases.stateOf)('tells how new it is: $name', ({ state, newest, now, expect: expected }) => {
        const pictures = newest ? [{ at: Date.parse(newest), url: 'made up' }] : [];
        const list = { state, pictures, bounds: [0, 0, 1, 1], next: 0, out: [] } satisfies List;
        expect(stateOf(list, Date.parse(now))).toBe(expected);
    });

    it('has each place where the server drew it', () => {
        for (const { place, expect: expected } of cases.at)
            expect(norway.at({ lon: place[0], lat: place[1] })).toEqual(expected);
    });

    it.each(cases.part)('cuts $name', ({ box, more, expect: expected }) => {
        expect(norway.part(box, more)).toEqual(expected);
    });

    it('lays the corners of a part where they are, and knows a view that leaves the pictures', () => {
        for (const { part, expect: expected } of cases.corners)
            for (const [i, corner] of norway.corners(part).entries())
                for (const [j, degrees] of corner.entries()) expect(degrees).toBeCloseTo(expected[i]![j]!, 6);
        for (const { box, expect: expected } of cases.leaves) expect(norway.leaves(box)).toBe(expected);
    });

    it.each(cases.withNear)('looks 60 km round the middle: $name', ({ box, middle, expect: expected }) => {
        const near = withNear(box, { lon: middle[0], lat: middle[1] });
        for (const edge of ['west', 'south', 'east', 'north'] as const)
            expect(near[edge]).toBeCloseTo(expected[edge], 6);
    });

    it.each(cases.outIn)('names a radar that is out: $name', ({ out, box, expect: expected }) => {
        expect(outIn(out, box).map(({ name }) => name)).toEqual(expected);
    });

    it.each(cases.read)('reads a picture: $name', ({ all, spots, view, middle, leaves, expect: expected }) => {
        const part = { x: 100, y: 200, width: 40, height: 40 };
        const data = new Uint8ClampedArray(part.width * part.height * 4);
        const paint = (kind: Kind, { x, y, width, height }: Part) => {
            for (let row = y; row < y + height; row++)
                for (let column = x; column < x + width; column++)
                    data[((row - part.y) * part.width + column - part.x) * 4 + 3] = OPACITY[kind];
        };
        paint(all, part);
        for (const spot of spots) paint(spot.is, spot);
        // The app's copy of the cases does not tell what is known not to be seen from what nobody has asked about: the next test does.
        // Nor does it say how heavy it is.
        const { unseen: _, heaviest, ...rest } = read(data, part, view, middle, leaves);
        expect(rest).toEqual(expected);
        expect(heaviest > 0).toBe(expected.wet);
    });

    it('tells how heavy the heaviest in view is, and nothing of what is outside it', () => {
        const part = { x: 0, y: 0, width: 20, height: 20 };
        const heaviest = (...kinds: Kind[]) => {
            const data = new Uint8ClampedArray(part.width * part.height * 4);
            kinds.forEach((kind, at) => (data[(9 * part.width + 9 - at) * 4 + 3] = OPACITY[kind]));
            data[(9 * part.width + 15) * 4 + 3] = OPACITY.heavy;
            return read(data, part, { ...part, width: 10 }, { x: 3, y: 10 }, false).heaviest;
        };
        expect(heaviest()).toBe(0);
        expect(heaviest('light', 'unseen')).toBe(1);
        expect(heaviest('moderate', 'light')).toBe(2);
        expect(heaviest('light', 'heavy', 'moderate')).toBe(3);
    });

    it('tells what is known not to be seen from what nobody has asked about', () => {
        const part = { x: 0, y: 0, width: 20, height: 20 };
        const seen = (kind: Kind, column: number) => {
            const data = new Uint8ClampedArray(part.width * part.height * 4);
            for (let row = 0; row < part.height; row++) data[(row * part.width + column) * 4 + 3] = OPACITY[kind];
            const { blind, unseen, middle } = read(data, part, { ...part, width: 10 }, { x: 3, y: 10 }, false);
            return { blind, unseen, middle };
        };
        expect(seen('unseen', 9)).toEqual({ blind: true, unseen: true, middle: false });
        expect(seen('unknown', 9)).toEqual({ blind: true, unseen: false, middle: false });
        // Outside the view it is nobody's business.
        expect(seen('unseen', 10)).toEqual({ blind: false, unseen: false, middle: false });
    });
});

describe('the picture as a file', () => {
    const file = png(6, 4, (x) => x % 5);

    it('says its own size', () => expect(sizeOf(file)).toEqual([6, 4]));

    it('loses what no radar sees by its palette alone, with numbers a decoder accepts', () => {
        const other = chunksOf(bare(file));
        const before = chunksOf(file);
        expect(other.every(({ sound }) => sound)).toBe(true);
        for (const [i, { name, data }] of other.entries())
            expect([...data], name).toEqual(name === 'tRNS' ? [0, 191, 209, 240, 0, 1] : [...before[i]!.data]);
        // What is read of the picture, to say it in words, is still the one that came.
        expect(chunksOf(file).find(({ name }) => name === 'tRNS')!.data[4]).toBe(46);
    });

    it('is left as it is where it has no such palette', () => {
        const text = new TextEncoder().encode('not a picture at all, and long enough').buffer as ArrayBuffer;
        expect(new Uint8Array(bare(text))).toEqual(new Uint8Array(text));
    });
});

describe('what is asked of our server', () => {
    let asked: Array<{ url: string; options: RequestInit }>;
    let reply: (url: string) => Response | Promise<Response>;
    let hidden: boolean;
    let shown: Shown[];
    beforeEach(() => {
        vi.useFakeTimers({ now: NOW });
        asked = [];
        shown = [];
        hidden = false;
        reply = () => Response.json(answer());
        vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
        vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
            asked.push({ url, options });
            return reply(url);
        });
    });
    const client = () => createRadar((next) => shown.push(next));
    const lists = () => asked.filter(({ url }) => url === '/api/radar').length;
    const state = () => {
        const { list, failed } = shown.at(-1)!;
        return list ? stateOf(list, Date.now()) : failed ? 'unavailable' : null;
    };
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const see = (now: boolean) => {
        hidden = !now;
        document.dispatchEvent(new Event('visibilitychange'));
    };

    it('is nothing until somebody looks, and then says nothing of who or where', async () => {
        const radar = client();
        await pass(60_000);
        expect(asked).toEqual([]);
        radar.want(true);
        await pass(0);
        // The list is no answer without its newest picture.
        expect(asked.map(({ url }) => url)).toEqual(['/api/radar', urlAt(7)]);
        for (const { options } of asked)
            expect(options).toMatchObject({
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                mode: 'same-origin',
            });
        expect(state()).toBe('ok');
        radar.dispose();
    });

    it('reuses the same list and picture across toggles until the server’s next update', async () => {
        const radar = client();
        radar.want(true);
        await pass(0);
        const first = await radar.picture(urlAt(7));
        for (let i = 0; i < 3; i++) {
            radar.want(false);
            await pass(30_000);
            radar.want(true);
            await pass(0);
            expect(await radar.picture(urlAt(7))).toBe(first);
        }
        expect(asked.map(({ url }) => url)).toEqual(['/api/radar', urlAt(7)]);
        await pass(150_000);
        expect(lists()).toBe(2);
        expect(asked).toHaveLength(3);
        radar.dispose();
    });

    it('does not start fetching a picture when the list arrives after hiding the radar', async () => {
        const radar = client();
        let finish: (response: Response) => void = () => {};
        reply = () => new Promise((done) => (finish = done));
        radar.want(true);
        await pass(0);
        radar.want(false);
        finish(Response.json(answer()));
        await pass(60_000);
        expect(asked.map(({ url }) => url)).toEqual(['/api/radar']);
        reply = () => Response.json(answer());
        radar.want(true);
        await pass(0);
        expect(state()).toBe('ok');
        radar.dispose();
    });

    it('is asked again when the answer says so, never while the page is hidden or nobody looks', async () => {
        const radar = client();
        radar.want(true);
        await pass(4 * 60_000 - 1);
        expect(lists()).toBe(1);
        await pass(1);
        // `next` of the made-up answer has passed: no more often than every two seconds.
        expect(lists()).toBe(2);
        await pass(1_999);
        expect(lists()).toBe(2);
        await pass(1);
        expect(lists()).toBe(3);
        see(false);
        await pass(600_000);
        expect(lists()).toBe(3);
        see(true);
        await pass(0);
        expect(lists()).toBe(4);
        radar.want(false);
        await pass(600_000);
        expect(lists()).toBe(4);
        radar.dispose();
    });

    it('leaves a failure alone for a minute, or until the network is back', async () => {
        reply = () => new Response('', { status: 500 });
        const radar = client();
        radar.want(true);
        await pass(0);
        expect(shown.at(-1)).toEqual({ list: null, failed: true });
        await pass(AGAIN_MS - 1);
        expect(lists()).toBe(1);
        await pass(1);
        expect(lists()).toBe(2);
        reply = () => Response.json(answer());
        window.dispatchEvent(new Event('online'));
        await pass(0);
        expect(state()).toBe('ok');
        radar.dispose();
    });

    it('keeps the last list when a newer cannot be had, and tells its age by the clock', async () => {
        const radar = client();
        radar.want(true);
        await pass(0);
        reply = () => Promise.reject(new TypeError('offline'));
        // The newest was 7 minutes old: 12 at the first failure, past 20 and then past 40.
        await pass(5 * 60_000);
        expect(state()).toBe('ok');
        await pass(9 * 60_000);
        expect(state()).toBe('old');
        await pass(20 * 60_000);
        expect(state()).toBe('unavailable');
        radar.dispose();
    });

    it('is not had without its newest picture: the last one stays, and both are tried again in a minute', async () => {
        const radar = client();
        radar.want(true);
        await pass(0);
        const newer = answer({ pictures: picturesAt(7, 2), next: new Date(NOW + 9 * 60_000).toISOString() });
        reply = (url) => (url === urlAt(2) ? new Response('', { status: 502 }) : Response.json(newer));
        await pass(4 * 60_000);
        expect(shown.at(-1)!.list!.pictures.at(-1)!.url).toBe(urlAt(7));
        expect([shown.at(-1)!.failed, state()]).toEqual([true, 'ok']);
        reply = () => Response.json(newer);
        await pass(AGAIN_MS);
        expect(shown.at(-1)!.list!.pictures.at(-1)!.url).toBe(urlAt(2));
        expect(shown.at(-1)!.failed).toBe(false);
        radar.dispose();
    });

    it('lets go of a list that is too old to say anything when somebody looks again', async () => {
        const radar = client();
        for (const [away, back] of [
            [() => radar.want(false), () => radar.want(true)],
            [() => see(false), () => see(true)],
        ] as const) {
            radar.want(true);
            await pass(3_000);
            expect(shown.at(-1)!.list).not.toBeNull();
            away();
            await pass(60 * 60_000);
            reply = () => new Promise(() => {});
            back();
            // On its way, and not a failure.
            expect(shown.at(-1)).toEqual({ list: null, failed: false });
            reply = () => Response.json(answer());
            await pass(AGAIN_MS + 30_000);
        }
        radar.dispose();
    });

    it('is asked again within minutes also with a clock that is far behind', async () => {
        reply = () => Response.json(answer({ next: new Date(NOW + 35 * 60_000).toISOString() }));
        const radar = client();
        radar.want(true);
        await pass(MOST_MS);
        expect(lists()).toBe(2);
        radar.dispose();
    });

    it('fetches a picture once, and lets it go with the list that named it', async () => {
        reply = (url) => (url.endsWith('.png') ? new Response(png(2, 2, () => 0)) : Response.json(answer()));
        const radar = client();
        radar.want(true);
        await pass(0);
        const of = (url: string) => asked.filter((one) => one.url === url).length;
        await Promise.all([radar.picture(urlAt(7)), radar.picture(urlAt(12)), radar.picture(urlAt(12))]);
        expect([of(urlAt(7)), of(urlAt(12))]).toEqual([1, 1]);
        reply = (url) =>
            url === urlAt(12) ? new Response('', { status: 404 }) : Response.json(answer({ pictures: picturesAt(2) }));
        await pass(4 * 60_000);
        // It is fetched again, and one that is not to be had is not asked for again at once.
        expect(await radar.picture(urlAt(12))).toBeNull();
        expect(await radar.picture(urlAt(12))).toBeNull();
        expect(of(urlAt(12))).toBe(2);
        radar.dispose();
    });
});

describe('the pictures on the map', () => {
    const part = (x: number, size = 20) => ({ x, y: 0, width: size, height: size });
    let pictures: ReturnType<typeof stubPictures>;
    let on: Array<{ x: number; of: string }>;
    let film: ReturnType<typeof createFilm>;
    beforeEach(() => {
        pictures = stubPictures();
        on = [];
        const file = png(100, 100, () => 1);
        film = createFilm(
            async (url) => (url === 'gone' ? null : file),
            (_, { x }, { url }) => on.push({ x, of: url }),
        );
    });
    const at = (url: string): Picture => ({ at: 0, url });
    const still = (url: string) => film.show({ from: at(url), to: at(url), share: 0 });
    // The stub reads the bitmap asynchronously. Wait for the draw before changing what is on show.
    const shown = (x: number, of: string) => vi.waitFor(() => expect(on.at(-1)).toEqual({ x, of }));

    it('are cut to what the map shows, once each, and laid over one another by their shares', async () => {
        film.aim(part(10, 10), part(5));
        still('a');
        await shown(5, 'a');
        expect(pictures.cuts.map((cut) => cut.part)).toEqual([[5, 0, 20, 20]]);
        expect(on).toHaveLength(1);
        await film.ahead(['a', 'b']);
        film.show({ from: at('a'), to: at('b'), share: 0.25 });
        expect(on.at(-1)!.of).toBe('a');
        expect(pictures.drawn.slice(-2).map(({ alpha, how }) => [alpha, how])).toEqual([
            [0.75, 'copy'],
            [0.25, 'lighter'],
        ]);
        still('b');
        await shown(5, 'b');
        expect(pictures.cuts).toHaveLength(2);
        film.keep(['b']);
        expect(pictures.cuts.map((cut) => cut.closed)).toEqual([true, false]);
    });

    it('stay on the map until a new part of them is cut, and need no new one for a small move', async () => {
        film.aim(part(10, 10), part(5));
        still('a');
        await shown(5, 'a');
        film.aim(part(12, 10), part(7));
        await film.ahead(['a']);
        expect(pictures.cuts).toHaveLength(1);
        film.keep(['a']);
        film.aim(part(40, 10), part(35));
        expect(on.at(-1)!.x).toBe(5);
        expect(pictures.cuts[0]!.closed).toBe(false);
        await shown(35, 'a');
        expect(pictures.cuts.map((cut) => cut.closed)).toEqual([true, false]);
    });

    it('go on through a move while they play: the new part comes when all that is soon to be shown is cut', async () => {
        film.aim(part(10, 10), part(5));
        still('a');
        await film.ahead(['a', 'b', 'c']);
        film.aim(part(40, 10), part(35));
        film.show({ from: at('a'), to: at('b'), share: 0.5 });
        expect(on.at(-1)).toEqual({ x: 5, of: 'b' });
        await shown(35, 'b');
        expect(pictures.cuts.filter((cut) => cut.part[0] === 35)).toHaveLength(3);
    });

    it('are drawn without what no radar sees, and with no more pixels than a screen has use for', async () => {
        film.aim(part(10, 10), part(5));
        still('a');
        await shown(5, 'a');
        const drawn = chunksOf(pictures.cuts[0]!.file).find(({ name }) => name === 'tRNS')!.data;
        expect([...drawn]).toEqual([0, 191, 209, 240, 0, 1]);
        film.aim(part(0, 3000), part(0, 3000));
        await shown(0, 'a');
        const { resizeWidth, resizeHeight } = pictures.cuts.at(-1)!.options as Record<string, number>;
        expect(resizeWidth! * resizeHeight!).toBeLessThanOrEqual(MOST * 1.01);
        expect(resizeWidth! * resizeHeight!).toBeGreaterThan(MOST * 0.98);
    });

    it('leave what is there when one cannot be had', async () => {
        film.aim(part(10, 10), part(5));
        still('a');
        await shown(5, 'a');
        still('gone');
        expect(await film.ahead(['a', 'gone', 'b'])).toEqual(['a', 'b']);
        // And it is still said to be the one it is.
        expect(on.map(({ of }) => of)).toEqual(['a']);
        expect(pictures.cuts[0]!.closed).toBe(false);
        film.clear();
        expect(pictures.cuts[0]!.closed).toBe(true);
    });
});

describe('the hour played', () => {
    let clock: number;
    let frames: Array<(now: number) => void>;
    let reduced: boolean;
    let said: Playing[];
    let shares: Array<[string, string, number]>;
    let kept: string[][];
    let gone: string[];
    let lost: number;
    let player: ReturnType<typeof createPlayer>;
    const hour = parseList(answer())!.pictures;
    const short = hour.slice(-3);

    beforeEach(() => {
        [clock, frames, said, shares, kept, reduced, gone, lost] = [0, [], [], [], [], false, [], 0];
        vi.stubGlobal('requestAnimationFrame', (each: (now: number) => void) => frames.push(each));
        vi.stubGlobal('matchMedia', () => ({ matches: reduced }));
        player = createPlayer(
            {
                show: ({ from, to, share }) => void shares.push([from.url, to.url, share]),
                ahead: async (urls) => urls.filter((url) => !gone.includes(url)),
                keep: (urls) => void kept.push(urls),
            },
            (now) => said.push(now),
            () => lost++,
        );
    });
    /** Lets `ms` pass, in frames of 50. */
    async function pass(ms: number) {
        for (const end = clock + ms; clock < end; clock += 50) {
            for (const each of frames.splice(0)) each(clock);
            for (let i = 0; i < 6; i++) await Promise.resolve();
        }
    }
    const now = () => said.at(-1)!;
    const ago = () => (NOW - now().picture.at) / 60_000;

    it('begins with the newest, and goes over to a newer one when it comes', async () => {
        player.list(short);
        expect([ago(), now().playing, now().from, now().to]).toEqual([7, false, short[0]!.at, short[2]!.at]);
        player.list([...short.slice(1), { at: NOW - 2 * 60_000, url: 'newer' }]);
        await pass(STEP_MS / 2);
        expect(shares.at(-1)!.slice(0, 2)).toEqual([urlAt(7), 'newer']);
        await pass(STEP_MS);
        expect(ago()).toBe(2);
        expect(kept.at(-1)).toEqual(['newer']);
    });

    it('plays once through and rests on the newest', async () => {
        player.list(hour);
        void player.play(true);
        await pass(STEP_MS + 100);
        expect(ago()).toBe(67);
        expect(now().playing).toBe(true);
        await pass(13 * (STEP_MS + 100));
        expect([ago(), now().playing]).toEqual([7, false]);
        const [from, to, share] = shares.at(-1)!;
        expect([from === to, share]).toEqual([true, 0]);
        // Nothing goes on by itself.
        const before = said.length;
        await pass(5_000);
        expect(said.length).toBe(before);
    });

    it('goes round until it is stopped, and what came meanwhile joins at the next round', async () => {
        player.list(short);
        void player.play();
        await pass(600);
        player.list([short[1]!, short[2]!, { at: NOW - 2 * 60_000, url: 'newer' }]);
        await pass(3 * STEP_MS);
        expect(ago()).toBe(7);
        await pass(REST_MS + 4 * STEP_MS);
        expect(now().to).toBe(NOW - 2 * 60_000);
        expect(now().playing).toBe(true);
        player.pause();
        const [at, share] = [ago(), shares.at(-1)![2]];
        await pass(3_000);
        expect([ago(), now().playing, share]).toEqual([at, false, 0]);
    });

    it('goes to the picture of a time, past a hole the way the handle is moved, and stays there', async () => {
        const holed = hour.filter(({ at }) => ![NOW - 17 * 60_000, NOW - 22 * 60_000].includes(at));
        player.list(holed);
        player.pick(NOW - 12 * 60_000);
        expect(ago()).toBe(12);
        player.pick(NOW - 17 * 60_000);
        expect(ago()).toBe(27);
        player.pick(NOW - 22 * 60_000);
        expect(ago()).toBe(12);
        // A newer picture does not take it away; one that is no longer of the hour gives way.
        player.list([...holed.slice(1), { at: NOW - 2 * 60_000, url: 'newer' }]);
        await pass(1_000);
        expect(ago()).toBe(12);
        player.list([
            { at: NOW - 3 * 60_000, url: 'x' },
            { at: NOW - 2 * 60_000, url: 'newer' },
        ]);
        expect(ago()).toBe(3);
        // From where it is, when it is played.
        player.list(short);
        player.pick(NOW - 12 * 60_000);
        void player.play(true);
        await pass(200);
        expect(shares.at(-1)!.slice(0, 2)).toEqual([urlAt(12), urlAt(7)]);
    });

    it('has the handle on its track when what came meanwhile has not the picture it was stopped at', async () => {
        player.list(short);
        void player.play();
        await pass(500);
        expect(ago()).toBe(17);
        player.list([short[2]!, { at: NOW - 2 * 60_000, url: 'newer' }]);
        player.pause();
        expect([ago(), now().at >= now().from]).toEqual([7, true]);
    });

    it('goes past a picture that cannot be fetched as past any hole', async () => {
        gone = [urlAt(12)];
        player.list(short);
        void player.play(true);
        await pass(3_000);
        expect(shares.flatMap(([from, to]) => [from, to])).not.toContain(urlAt(12));
        expect(shares).toContainEqual([urlAt(17), urlAt(7), 0.5]);
        expect([ago(), now().playing, lost]).toEqual([7, false, 0]);
    });

    it('stays at the newest when nothing more can be fetched, and says so to who asked', async () => {
        gone = [urlAt(12), urlAt(17)];
        player.list(short);
        void player.play(true);
        await pass(500);
        expect([ago(), now().playing, lost]).toEqual([7, false, 0]);
        void player.play();
        await pass(500);
        expect([ago(), now().playing, lost]).toEqual([7, false, 1]);
        player.pick(NOW - 12 * 60_000);
        expect([ago(), now().fetching]).toEqual([12, true]);
        await pass(100);
        expect([ago(), now().fetching, lost]).toEqual([7, false, 2]);
    });

    it('has no passages with reduced motion', async () => {
        reduced = true;
        player.list(short);
        void player.play();
        await pass(4_000);
        expect(new Set(shares.map(([, , share]) => share))).toEqual(new Set([0, 1]));
    });

    it('has nothing to play with one picture alone', async () => {
        player.list(short.slice(-1));
        void player.play();
        await pass(1_000);
        expect(now().playing).toBe(false);
    });
});
