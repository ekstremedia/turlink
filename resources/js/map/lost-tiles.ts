// Another try for what a map did not get in poor signal. MapLibre leaves a tile whose request failed as it is for as long as it
// is in view, and a source whose archive could not be read for good: the hole stays when the signal is back. Every map of ours
// is watched from here, and asks again when `retry.ts` says, for what is still in view.
//
// What was lost is read first, and handed to the map only when it came: a tile that MapLibre loads again takes away the coarser
// picture that stands in for it, so tries that fail would make the map blink.
import type { Map as MapLibreMap, Source } from 'maplibre-gl';
import { CONTOUR_SOURCE } from './contours';
import { statusOf, tileAt, tryArchive, tryImage, type At } from './protocols';
import { createRetry } from './retry';
import { SPRITE, TERRAIN_MAXZOOM } from './style';

/** A source with an address: `tiles` is there once its archive's header has been read. */
type Fetched = Source & { tiles?: string[]; url?: string; setUrl(url: string): void };

/** A tile that did not arrive or, with no place, a whole source. */
interface Part {
    source: Fetched;
    at?: At;
}

/** The fields of MapLibre's tile and source events that its types leave out. */
interface TileEvent {
    sourceId?: string;
    tile?: { tileID?: { canonical: At } };
    error?: unknown;
    sourceDataType?: string;
}

interface Options {
    /** Where the terrain tiles are, which the contour lines are made of. */
    terrain: string;
    /** Whether the imagery's host may be asked now. Without it, never. */
    satelliteAllowed?: () => boolean;
    /** Something is still missing after another try, or all that was missing has come. */
    onMissing?: (missing: boolean) => void;
}

/** What the map's own part of the page can ask of the watch. */
interface LostTiles {
    /** Asks for what is missing now, and says whether anything is ("Try again"). */
    again(): boolean;
    /** Whether the view lacks nothing, not even a tile whose archive is gone from the server. */
    whole(): boolean;
}

const keyOf = (sourceId: string, at?: At) => (at ? `${sourceId}/${at.z}/${at.x}/${at.y}` : sourceId);

/** Whether a source is one of ours to ask for again: an archive, the contours made of one, or the imagery. */
function isFetched(source: Source | undefined): source is Fetched {
    // An image source such as the radar keeps Tile objects in `tiles`. Only tile sources keep addresses there.
    if (!source || (source.type !== 'vector' && source.type !== 'raster-dem' && source.type !== 'raster')) return false;
    const { type, tiles, url } = source as Fetched;
    const address = tiles?.[0] ?? url ?? '';
    return (
        address.startsWith('pmtiles:') ||
        source.id === CONTOUR_SOURCE ||
        (type === 'raster' && address.startsWith('https:'))
    );
}

/** Whether a status says that the server works, so that it can be asked for more. */
const works = (status: number) => status > 0 && status < 500 && status !== 429;

/**
 * MapLibre reports a loaded style even if it lost the sprite. A network error may name neither source nor URL. Once the
 * map has finished loading, the peak symbol tells us whether both the index and the picture came.
 */
function watchSprite(map: MapLibreMap) {
    const url = location.origin + SPRITE;
    const missing = () => map.getSprite()[0]?.url === url && !map.hasImage('peak');
    let loading = false;
    const retry = createRetry(() => {
        // The person may have switched layers during the wait. Let the new style finish its own load first.
        if (loading || !map.isStyleLoaded() || !missing()) return;
        loading = true;
        map.setSprite(url);
    });
    map.on('error', ({ error }) => {
        const address = (error as { url?: string })?.url;
        if (!address?.startsWith(url)) return;
        if (statusOf(error) === 404) retry.dispose();
        if (statusOf(error) === 429) retry.failed(true);
    });
    map.on('idle', () => {
        loading = false;
        if (missing()) retry.failed();
        else retry.done();
    });
    map.once('remove', () => retry.dispose());
}

/** Watches `map` until it is removed. */
export function watchLostTiles(map: MapLibreMap, options: Options): LostTiles {
    watchSprite(map);
    const { terrain, satelliteAllowed = () => false, onMissing = () => {} } = options;
    /** What did not arrive. The first is the next to be tried. */
    const lost = new Map<string, Part>();
    /** What could be had and the map loads now: it may still fail there. */
    const given = new Set<string>();
    /** What a 404 was the answer to. */
    const nowhere = new Set<string>();
    const retry = createRetry(() => void ask());
    let asking = false;
    let missing = false;
    let gone = false;

    function tell(now: boolean) {
        if (now === missing) return;
        missing = now;
        onMissing(now);
    }

    /** It is here, or it has left the view. */
    function drop(key: string) {
        for (const kept of [lost, given, nowhere]) kept.delete(key);
    }

    /**
     * Says that all of it came, if it did, and the next loss waits five seconds again. What was only given to the map does not
     * count, or one that it cannot draw would be loaded over and over between others that come.
     */
    function settle() {
        if (lost.size || given.size) return;
        tell(false);
        retry.done();
    }

    /** Whether `source` is still on the map and may be asked. */
    const may = (source: Fetched) =>
        !gone && map.getSource(source.id) === source && (source.type !== 'raster' || satelliteAllowed());

    /** The status that a part answers with now, 0 where nothing answers. */
    function read({ source, at }: Part): Promise<number> {
        if (!at) return tryArchive(source.url!);
        if (source.type === 'raster') return tryImage(tileAt(source.tiles![0]!, at));
        if (source.id !== CONTOUR_SOURCE) return tryArchive(tileAt(source.tiles![0]!, at));
        // A contour tile is made of the terrain one zoom out (`contourTileUrl`), or of the closest there is.
        const up = at.z - Math.min(at.z - 1, TERRAIN_MAXZOOM);
        return tryArchive(tileAt(terrain, { z: at.z - up, x: at.x >> up, y: at.y >> up }));
    }

    /** Asks for what is missing of one source, and says whether there were too many requests. */
    async function askFor(source: Fetched): Promise<boolean> {
        const parts = [...lost].filter(([, part]) => part.source === source);
        // All of this source's tiles may have arrived while another source was being read.
        const first = parts[0];
        if (!first) return false;
        if (!may(source)) {
            for (const [key] of parts) drop(key);
            return false;
        }
        // The first alone: with no network, or a server that has enough to do, the others are not tried.
        const status = await read(first[1]);
        const answers = [status];
        if (works(status) && may(source)) {
            const rest = parts
                .slice(1)
                .map(([key, part]) => (lost.get(key) === part ? read(part) : Promise.resolve(0)));
            answers.push(...(await Promise.all(rest)));
        }
        if (!may(source)) return false;

        const here: typeof parts = [];
        let failed = 0;
        for (const [i, [key, part]] of parts.entries()) {
            // It may have come, or left the view, while the answer was on its way.
            if (lost.get(key) !== part || answers[i] === undefined) continue;
            if (answers[i] === 200) here.push([key, part]);
            else if (answers[i] === 404) {
                lost.delete(key);
                nowhere.add(key);
            } else {
                failed++;
                // Last in the next round: one that never can be had must not stand in the way of the others.
                lost.delete(key);
                lost.set(key, part);
            }
        }
        // The imagery is read again with what is on the screen (`hand`), so only when all of it can be had.
        if (here.length && !(source.type === 'raster' && failed)) hand(source, here);
        return answers.includes(429);
    }

    /** Has the map load what can be had again. */
    function hand(source: Fetched, parts: Array<[string, Part]>) {
        for (const [key] of parts) {
            lost.delete(key);
            given.add(key);
        }
        const places = parts.flatMap(([, { at }]) => at ?? []);
        if (places.length < parts.length) source.setUrl(source.url!);
        // MapLibre 6.23 cannot draw a raster tile that is refreshed by its place and has no picture yet, and never ends the load
        // of a vector tile that is refreshed without one.
        else if (source.type === 'raster') map.refreshTiles(source.id);
        else map.refreshTiles(source.id, places);
    }

    async function ask() {
        if (asking || gone) return;
        asking = true;
        let limited = false;
        try {
            for (const source of new Set([...lost.values()].map((part) => part.source)))
                limited = (await askFor(source)) || limited;
        } finally {
            asking = false;
        }
        if (gone) return;
        if (!lost.size) return settle();
        // kart3d has words of its own for its terrain.
        tell([...lost.values()].some(({ source }) => !source.id.startsWith('kart3d-')));
        retry.failed(limited);
    }

    map.on('error', (event) => {
        const { sourceId = '', tile, error } = event as unknown as TileEvent;
        const source = map.getSource(sourceId);
        if (gone || !isFetched(source)) return;
        const at = tile?.tileID?.canonical;
        if (!at && (tile || source.tiles)) return;
        const key = keyOf(sourceId, at);
        const status = statusOf(error);
        drop(key);
        // A 404 is an answer: there is no such tile, or no such archive any more.
        if (status === 404) return void nowhere.add(key);
        lost.set(key, { source, at: at && { z: at.z, x: at.x, y: at.y } });
        retry.failed(status === 429);
    });
    map.on('data', (event) => {
        const { sourceId = '', tile, sourceDataType } = event as unknown as TileEvent;
        if ((!tile && sourceDataType !== 'metadata') || !isFetched(map.getSource(sourceId))) return;
        drop(keyOf(sourceId, tile?.tileID?.canonical));
        settle();
        // One that came says that the network works, for the others too.
        if (lost.size) retry.soon();
    });
    // It has left the view. What takes its place may be lost too, so nothing is said before the map is at rest.
    map.on('dataabort', (event) => {
        const { sourceId = '', tile } = event as unknown as TileEvent;
        if (tile?.tileID) drop(keyOf(sourceId, tile.tileID.canonical));
    });
    map.on('idle', () => {
        // The map has no load on its way, so one that it said nothing more of has left the view.
        given.clear();
        settle();
    });
    map.once('remove', () => {
        gone = true;
        retry.dispose();
    });

    return {
        again() {
            nowhere.clear();
            if (!lost.size) return false;
            tell(false);
            void ask();
            return true;
        },
        whole: () => !lost.size && !given.size && !nowhere.size,
    };
}
