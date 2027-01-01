// Where the marked routes' tiles are (`GET /api/routes/map`), and another try for what did not arrive. `route-paths.ts` draws
// them and says at the top when the address is asked for and when a tile is.
import { DEADLINE_MS } from '../routes/client';
import { createRetry } from './retry';

type Map_ = Awaited<ReturnType<typeof import('./live').startLiveMap>>['map'];

export const ABOUT = '/api/routes/map';
/** The longest a per-minute limit asks for, where the answer does not say. */
const LIMIT_MS = 60_000;

interface About {
    tiles: string;
    minzoom: number;
    maxzoom: number;
}

/** A tile's place: `map.refreshTiles` takes it. */
interface At {
    z: number;
    x: number;
    y: number;
}

/** What `route-paths.ts` lends it. */
interface Host {
    map: Map_;
    /** The id of the source the tiles are of. */
    source: string;
    /** Whether the gate lets the address be asked for now. */
    may: () => Promise<boolean>;
    /** There are to be paths on the map. */
    wanted: () => boolean;
    /** An address came, a new one or the same. */
    found: () => void;
    /** Nothing is published any more. */
    lost: () => void;
}

export function routeTiles(host: Host) {
    const { map, source, may, wanted } = host;
    let gone = false;
    let about: About | null = null;
    /** The request for the address that is on its way. */
    let asking: AbortController | null = null;
    /** Tiles of ours that did not arrive. The first is the next to be tried. */
    const lost = new Map<string, At>();
    /** Those that could be had and that the map loads now: they may still fail there. */
    const given = new Set<string>();
    const retry = createRetry(() => void askForLost());
    let again: ReturnType<typeof setTimeout> | undefined;

    /** Nothing that failed is wanted any more. */
    function forgetLost() {
        retry.done();
        clearTimeout(again);
        lost.clear();
        given.clear();
    }

    /** The status that a tile is answered with now, 0 for no answer. Read to its end, so that the browser keeps it. */
    async function read({ z, x, y }: At) {
        try {
            const url = about!.tiles.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
            const response = await fetch(url, {
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                redirect: 'error',
                signal: AbortSignal.timeout(DEADLINE_MS),
            });
            await response.arrayBuffer();
            return response.status;
        } catch {
            return 0;
        }
    }

    /**
     * Asks for what failed, once the first of it can be had: a tile that the map loads again takes away the coarser lines that
     * stand in for it.
     */
    async function askForLost() {
        const [first] = lost;
        if (!first || !about) return;
        const [key, at] = first;
        const status = (await may()) && wanted() ? await read(at) : 0;
        if (!lost.size || !wanted()) return;
        if (!status || status === 429 || status >= 500) {
            // Last in the next round: one that never can be had must not stand in the way of the others.
            if (lost.delete(key)) lost.set(key, at);
            return retry.failed(status === 429);
        }
        const tiles = [...lost.values()];
        given.clear();
        for (const each of lost.keys()) given.add(each);
        lost.clear();
        if (map.getSource(source)) map.refreshTiles(source, tiles);
    }

    const keyOf = ({ z, x, y }: At) => `${z}/${x}/${y}`;

    function failed(event: unknown) {
        const { sourceId, tile, error } = event as {
            sourceId?: string;
            tile?: { tileID: { canonical: At } };
            error?: { status?: number };
        };
        if (sourceId !== source || !tile) return;
        if (error?.status === 404) return settled(event);
        const { z, x, y } = tile.tileID.canonical;
        given.delete(keyOf({ z, x, y }));
        lost.set(keyOf({ z, x, y }), { z, x, y });
        retry.failed(error?.status === 429);
    }

    /** One of ours came, does not exist or has left the view. With none missing, the next that is lost is asked for soon. */
    function settled(event: unknown) {
        const { sourceId, tile } = event as { sourceId?: string; tile?: { tileID?: { canonical: At } } };
        if (sourceId !== source || !tile) return;
        if (tile.tileID) for (const kept of [lost, given]) kept.delete(keyOf(tile.tileID.canonical));
        if (!lost.size && !given.size) retry.done();
    }

    /** The connection is back: the address is asked for if it did not come. The tiles are `retry`'s. */
    function online() {
        if (wanted() && !about) void askAfresh();
    }

    /**
     * Where the tiles are. Nothing published, or no answer: no paths, and it is asked again the next time. After a 429 it is
     * also asked once by itself, when the server said it may be. With an address already, this looks for another: the same
     * one, or no answer, leaves the paths as they are, and `404` takes them off.
     */
    async function ask(once = false) {
        if (asking) return;
        const request = (asking = new AbortController());
        // One that stalls, as when the coverage is lost with the connection open, must not stand in the way of the next.
        const deadline = setTimeout(() => request.abort(), DEADLINE_MS);
        try {
            const response = await fetch(ABOUT, {
                headers: { Accept: 'application/json' },
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: request.signal,
            });
            // What comes after it was stopped is nobody's.
            if (request.signal.aborted) return;
            if (response.status === 429 && !once && !about) {
                clearTimeout(again);
                const after = Number(response.headers.get('Retry-After')) * 1000 || LIMIT_MS;
                again = setTimeout(() => wanted() && void askAfresh(true), after);
            }
            if (response.status === 404 && about && !gone) {
                about = null;
                host.lost();
            }
            // A catalogue with no tiles returns a 404. Release its body too, so the request can finish.
            if (!response.ok) {
                await response.body?.cancel();
                return;
            }
            const answer = (await response.json()) as Partial<About>;
            if (request.signal.aborted) return;
            const { tiles, minzoom, maxzoom } = answer ?? {};
            if (typeof tiles === 'string' && tiles.startsWith(ABOUT + '/') && Number.isInteger(minzoom)) {
                about = { tiles: location.origin + tiles, minzoom: minzoom!, maxzoom: Number(maxzoom) };
                if (!gone) host.found();
            }
        } catch {
            // The list and the dots are there without them.
        } finally {
            clearTimeout(deadline);
            if (asking === request) asking = null;
        }
    }

    /** `ask` where no search has just passed the gate: it is asked first. */
    async function askAfresh(once = false) {
        if ((await may()) && wanted()) await ask(once);
    }

    /** What is on its way is not wanted any more. */
    function stopAsking() {
        asking?.abort();
        asking = null;
    }

    map.on('error', failed);
    map.on('data', settled);
    map.on('dataabort', settled);
    window.addEventListener('online', online);

    return {
        /** The address, or none yet. */
        about: () => about,
        ask: () => void ask(),
        askAfresh: () => void askAfresh(),
        stopAsking,
        forgetLost,
        dispose() {
            gone = true;
            stopAsking();
            map.off('error', failed);
            map.off('data', settled);
            map.off('dataabort', settled);
            window.removeEventListener('online', online);
            forgetLost();
            retry.dispose();
        },
    };
}
