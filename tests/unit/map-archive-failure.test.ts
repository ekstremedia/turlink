// A read of an archive's header or of one of its directories that failed must not be remembered: the next tile, "Try again"
// and a returned signal ask the server again. The archive is the repository's own fixture and the PMTiles reader is the real
// one; only `fetch` is ours.
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fixture, HELD, rangeAnswer, rangeOf } from './archive-support';

type Loader = (params: { url: string; type?: string }, abort: AbortController) => Promise<{ data: unknown }>;
const maplibre = vi.hoisted(() => ({ protocols: new Map<string, unknown>() }));
vi.mock('maplibre-gl', () => ({
    addProtocol: (name: string, load: unknown) => void maplibre.protocols.set(name, load),
    setWorkerUrl: () => {},
    prewarm: () => {},
    getGlobalDispatcher: () => ({}),
    importScriptInWorkers: async () => {},
}));

const ARCHIVE = 'pmtiles://https://t.example/tiles/basemap-2026-12.pmtiles';
const TILE = `${ARCHIVE}/${HELD.z}/${HELD.x}/${HELD.y}`;
/** What the server has under the archive's name. */
let bytes = fixture;

/** The fixture with its directory one step down, in a leaf, as every large archive has them, and the byte the leaf begins at. */
function withLeaf() {
    const at = (field: number) => Number(fixture.readBigUInt64LE(field));
    const [rootFrom, rootLength, metaFrom, tilesFrom] = [at(8), at(16), at(24), at(56)];
    const leaf = fixture.subarray(rootFrom, rootFrom + rootLength);
    // One entry: from tile 0, a run length of 0 for a leaf, the leaf's length as a varint, and its offset plus one.
    const root = gzipSync(Uint8Array.from([1, 0, 0, (leaf.length & 127) | 128, leaf.length >> 7, 1]));
    const header = Buffer.from(fixture.subarray(0, rootFrom));
    const meta = fixture.subarray(metaFrom, tilesFrom);
    const leafFrom = rootFrom + root.length + meta.length;
    const places = {
        16: root.length,
        24: rootFrom + root.length,
        40: leafFrom,
        48: leaf.length,
        56: leafFrom + leaf.length,
    };
    for (const [field, value] of Object.entries(places)) header.writeBigUInt64LE(BigInt(value), Number(field));
    return { bytes: Buffer.concat([header, root, meta, leaf, fixture.subarray(tilesFrom)]), leafFrom };
}

/** The server's answer to a `Range` request on the archive (`GET /tiles/{file}`), and what the network does instead of it. */
let instead: ((from: number) => Response | Promise<Response> | undefined) | undefined;
/** The first byte of every range that was asked for. */
let asked: number[] = [];

/** The bytes of a tile. An archive without the tile answers with none. */
const aTile = expect.toSatisfy((data: Uint8Array) => data.length > 0);

/** The network is gone. */
const gone = () => {
    throw new TypeError('Failed to fetch');
};

beforeEach(() => {
    instead = undefined;
    asked = [];
    bytes = fixture;
    vi.resetModules();
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const [from] = rangeOf(init);
        asked.push(from);
        return instead?.(from) ?? rangeAnswer(init, bytes);
    });
});
afterEach(() => vi.unstubAllGlobals());

async function pmtiles() {
    const { registerProtocols } = await import('../../resources/js/map/protocols');
    registerProtocols();
    const load = maplibre.protocols.get('pmtiles') as Loader;
    return (url: string, type?: string) => load({ url, type }, new AbortController());
}

describe('an archive whose header could not be read', () => {
    it('is asked for again by the next source, as "Try again" makes one', async () => {
        const load = await pmtiles();
        instead = gone;
        await expect(load(ARCHIVE, 'json')).rejects.toThrow('Failed to fetch');
        expect(asked).toEqual([0]);

        instead = undefined;
        await expect(load(ARCHIVE, 'json')).resolves.toMatchObject({ data: { maxzoom: 14 } });
        expect(asked, 'the server is asked again').toEqual([0, 0]);
    });

    it('drops a hung header, including a body that ignores cancellation, before the next request', async () => {
        const load = await pmtiles();
        const result = vi.fn();
        const fetch = vi.spyOn(globalThis, 'fetch');
        instead = () => new Response(new ReadableStream(), { status: 206 });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            void load(ARCHIVE, 'json').then(
                () => result('loaded'),
                () => result('failed'),
            );
            await vi.waitFor(() => expect(asked).toEqual([0]));
            const signal = fetch.mock.calls[0]![1]!.signal!;
            await vi.advanceTimersByTimeAsync(15_000);
            expect(result).toHaveBeenCalledWith('failed');
            expect(signal.aborted).toBe(true);
            instead = undefined;
            await expect(load(ARCHIVE, 'json')).resolves.toMatchObject({ data: { maxzoom: 14 } });
            expect(asked).toEqual([0, 0]);
        } finally {
            fetch.mockRestore();
            vi.useRealTimers();
        }
    });

    it('answers a tile again once the network is back', async () => {
        const load = await pmtiles();
        instead = gone;
        await expect(load(TILE)).rejects.toThrow('Failed to fetch');

        instead = undefined;
        await expect(load(TILE)).resolves.toMatchObject({ data: aTile });
    });

    it.each([
        ['a server that is restarting', () => new Response('', { status: 503 }), 'Bad response code: 503'],
        ['a limit', () => new Response('', { status: 429 }), 'Bad response code: 429'],
        [
            'the sign-in page of a train’s network',
            () => new Response('<html></html>', { headers: { 'content-length': '13' } }),
            '',
        ],
    ])('is asked for again after %s', async (_who, answer, why) => {
        const load = await pmtiles();
        instead = answer;
        await expect(load(TILE)).rejects.toThrow(why);

        instead = undefined;
        await expect(load(TILE)).resolves.toMatchObject({ data: aTile });
    });

    it('is asked for once by all the tiles of a view that wait for it, and once more by the next view', async () => {
        const load = await pmtiles();
        instead = gone;
        const view = [TILE, `${ARCHIVE}/13/4295/2310`, `${ARCHIVE}/13/4294/2309`];
        const lost = await Promise.allSettled(view.map((url) => load(url)));
        expect(lost.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected']);
        expect(asked).toEqual([0]);

        instead = undefined;
        await Promise.all(view.map((url) => load(url)));
        expect(asked.filter((from) => from === 0)).toHaveLength(2);
    });

    it('does not take with it a read that began after the one that failed', async () => {
        const load = await pmtiles();
        let drop!: (error: Error) => void;
        instead = () => new Promise<Response>((_, reject) => (drop = reject));
        const first = load(ARCHIVE, 'json');
        const second = load(ARCHIVE, 'json');
        await vi.waitFor(() => expect(asked).toHaveLength(1));
        instead = undefined;
        // The first to hear of the failure asks again before the second has heard of it.
        const again = first.catch(() => load(ARCHIVE, 'json'));
        drop(new TypeError('Failed to fetch'));

        await expect(second).rejects.toThrow('Failed to fetch');
        await expect(again).resolves.toMatchObject({ data: { maxzoom: 14 } });
        await load(ARCHIVE, 'json');
        expect(asked).toEqual([0, 0]);
    });
});

describe('an archive one of whose directories could not be read', () => {
    it('is read there again, and its header is not', async () => {
        const large = withLeaf();
        bytes = large.bytes;
        const load = await pmtiles();
        await load(ARCHIVE, 'json');
        instead = (from) => (from === large.leafFrom ? gone() : undefined);
        await expect(load(TILE)).rejects.toThrow('Failed to fetch');

        instead = undefined;
        await expect(load(TILE)).resolves.toMatchObject({ data: aTile });
        await load(TILE);
        expect(asked.filter((from) => from === large.leafFrom)).toHaveLength(2);
        expect(asked.filter((from) => from === 0)).toHaveLength(1);
    });
});

describe('an archive that could be read', () => {
    it('still cancels a tile immediately when the map no longer needs it', async () => {
        const load = await pmtiles();
        await load(ARCHIVE, 'json');
        const read = maplibre.protocols.get('pmtiles') as Loader;
        const abort = new AbortController();
        const waiting = vi.fn();
        vi.stubGlobal(
            'fetch',
            (_url: string, { signal }: RequestInit) =>
                new Promise<Response>((_, reject) => {
                    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
                    waiting();
                }),
        );
        const tile = read({ url: TILE }, abort);
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
        abort.abort();
        await expect(tile).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('has its header and its directories asked for once', async () => {
        const load = await pmtiles();
        await load(ARCHIVE, 'json');
        await load(TILE);
        const before = asked.length;

        await load(TILE);

        // The tile itself is the browser's to keep.
        expect(asked).toHaveLength(before + 1);
    });
});

describe('a try at a tile or at an archive', () => {
    async function tries() {
        const { registerProtocols, tryArchive, tryImage } = await import('../../resources/js/map/protocols');
        registerProtocols();
        return { tryArchive, tryImage };
    }

    it('says 200 for what can be had, also for a tile that the archive does not hold', async () => {
        const { tryArchive } = await tries();
        expect(await tryArchive(ARCHIVE)).toBe(200);
        expect(asked, 'its header is enough').toEqual([0]);
        expect(await tryArchive(TILE)).toBe(200);
        expect(await tryArchive(`${ARCHIVE}/14/0/0`)).toBe(200);
    });

    it.each([404, 429, 503])('says %i when that is the answer', async (status) => {
        const { tryArchive, tryImage } = await tries();
        instead = () => new Response('', { status });
        expect([await tryArchive(ARCHIVE), await tryArchive(TILE)]).toEqual([status, status]);
        vi.stubGlobal('fetch', async () => new Response('', { status }));
        expect(await tryImage('https://imagery.example/1/2/3')).toBe(status);
    });

    it('says 0 when there is no network, and when nothing has answered in time', async () => {
        const { tryArchive, tryImage } = await tries();
        instead = gone;
        expect([await tryArchive(ARCHIVE), await tryArchive(TILE)]).toEqual([0, 0]);
        expect(await tryImage('https://imagery.example/1/2/3')).toBe(0);

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            instead = () => new Promise(() => {});
            const answered = vi.fn();
            void tryArchive(TILE).then(answered);
            await vi.advanceTimersByTimeAsync(14_999);
            expect(answered).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(answered).toHaveBeenCalledWith(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
