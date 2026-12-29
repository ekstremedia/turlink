// Where the marked routes' tiles are (`GET /api/routes/map`), and another try for what did not arrive. `route-paths.ts` draws
// them and says at the top when the address is asked for and when a tile is.
import { DEADLINE_MS } from '../routes/client';

type Map_ = Awaited<ReturnType<typeof import('./live').startLiveMap>>['map'];

export const ABOUT = '/api/routes/map';
/** The longest a per-minute limit asks for. MapLibre's tile errors carry no headers, so this stands in for `Retry-After`. */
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
    /** Tiles of ours that did not arrive, and of them those a 429 keeps waiting for the server's minute. */
    const lost = new Map<string, At>();
    const limited = new Map<string, At>();
    /** When each had its try after a 429: one that fails again within the minute was that try, and gets no other. */
    const tried = new Map<string, number>();
    let waiting: ReturnType<typeof setTimeout> | undefined;
    let again: ReturnType<typeof setTimeout> | undefined;

    /** Nothing that failed is wanted any more. */
    function forgetLost() {
        clearTimeout(waiting);
        clearTimeout(again);
        lost.clear();
        limited.clear();
        tried.clear();
    }

    function refresh(tiles: At[]) {
        if (wanted() && tiles.length && map.getSource(source)) map.refreshTiles(source, tiles);
    }

    /** The server's minute is over. */
    function waited() {
        for (const key of limited.keys()) {
            tried.set(key, Date.now());
            lost.delete(key);
        }
        const tiles = [...limited.values()];
        limited.clear();
        refresh(tiles);
    }

    function failed(event: unknown) {
        const { sourceId, tile, error } = event as {
            sourceId?: string;
            tile?: { tileID: { canonical: At } };
            error?: { status?: number };
        };
        if (sourceId !== source || !tile) return;
        const { z, x, y } = tile.tileID.canonical;
        const key = `${z}/${x}/${y}`;
        lost.set(key, { z, x, y });
        if (error?.status !== 429 || Date.now() - (tried.get(key) ?? -LIMIT_MS) < LIMIT_MS) return;
        limited.set(key, { z, x, y });
        clearTimeout(waiting);
        waiting = setTimeout(waited, LIMIT_MS);
    }

    /** The connection is back: what failed without it is asked for once more. */
    function online() {
        if (!wanted()) return;
        if (!about) return void askAfresh();
        const tiles = [...lost].filter(([key]) => !limited.has(key));
        for (const [key] of tiles) lost.delete(key);
        refresh(tiles.map(([, at]) => at));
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
            const answer = response.ok ? ((await response.json()) as Partial<About>) : null;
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
            window.removeEventListener('online', online);
            forgetLost();
        },
    };
}
