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
import { TERRAIN_MAXZOOM } from './style';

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
    /** Something is still missing after another try, or nothing is any more. */
    onMissing?: (missing: boolean) => void;
}

const keyOf = (sourceId: string, at?: At) => (at ? `${sourceId}/${at.z}/${at.x}/${at.y}` : sourceId);

/** Whether a source is one of ours to ask for again: an archive, the contours made of one, or the imagery. */
function isFetched(source: Source | undefined): source is Fetched {
    const { type, tiles, url } = (source ?? {}) as Partial<Fetched>;
    const address = tiles?.[0] ?? url ?? '';
    return (
        address.startsWith('pmtiles:') ||
        source?.id === CONTOUR_SOURCE ||
        (type === 'raster' && address.startsWith('https:'))
    );
}

/** Watches `map` until it is removed. The function it returns asks for what is missing now; it says whether anything is. */
export function watchLostTiles(map: MapLibreMap, options: Options): () => boolean {
    const { terrain, satelliteAllowed = () => false, onMissing = () => {} } = options;
    const lost = new Map<string, Part>();
    const retry = createRetry(() => void ask());
    let asking = false;
    let missing = false;
    let gone = false;

    function tell(now: boolean) {
        if (now === missing) return;
        missing = now;
        onMissing(now);
    }

    /** It is here, it is nowhere, or nobody looks at it any more. */
    function drop(key: string) {
        if (lost.delete(key) && !lost.size) tell(false);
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
        if (!may(source)) {
            for (const [key] of parts) drop(key);
            return false;
        }
        // The first alone: with no network the others need not try.
        const answers = [await read(parts[0]![1])];
        if (answers[0] && answers[0] !== 429 && may(source))
            answers.push(...(await Promise.all(parts.slice(1).map(([, part]) => read(part)))));
        if (!may(source)) return false;
        for (const [i, [key]] of parts.entries()) if (answers[i] === 404) drop(key);
        const here = parts.filter(([key], i) => answers[i] === 200 && lost.has(key));
        // The imagery is read again with what is on the screen (`hand`), so only when all of it can be had.
        const enough = source.type === 'raster' ? parts.length : 1;
        if (here.length >= enough) hand(source, here);
        return answers.includes(429);
    }

    /** Has the map load what can be had again. */
    function hand(source: Fetched, parts: Array<[string, Part]>) {
        for (const [key] of parts) drop(key);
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
        for (const source of new Set([...lost.values()].map((part) => part.source)))
            limited = (await askFor(source)) || limited;
        asking = false;
        if (gone || !lost.size) return;
        // kart3d has words of its own for its terrain.
        tell([...lost.values()].some(({ source }) => !source.id.startsWith('kart3d-')));
        retry.failed(limited);
    }

    map.on('error', (event) => {
        const { sourceId = '', tile, error } = event as unknown as TileEvent;
        const source = map.getSource(sourceId);
        const status = statusOf(error);
        // A 404 is an answer: there is no such tile, or no such archive any more.
        if (gone || !isFetched(source) || status === 404) return;
        const at = tile?.tileID?.canonical;
        if (!at && (tile || source.tiles)) return;
        lost.set(keyOf(sourceId, at), { source, at: at && { z: at.z, x: at.x, y: at.y } });
        retry.failed(status === 429);
    });
    map.on('data', (event) => {
        const { sourceId = '', tile, sourceDataType } = event as unknown as TileEvent;
        if (!lost.size && !tile) return;
        if ((!tile && sourceDataType !== 'metadata') || !isFetched(map.getSource(sourceId))) return;
        drop(keyOf(sourceId, tile?.tileID?.canonical));
        // One that came says that the network works, for the others too.
        if (lost.size) retry.soon();
        else retry.done();
    });
    // It has left the view.
    map.on('dataabort', (event) => {
        const { sourceId = '', tile } = event as unknown as TileEvent;
        if (tile?.tileID) drop(keyOf(sourceId, tile.tileID.canonical));
    });
    map.once('remove', () => {
        gone = true;
        retry.dispose();
    });

    return () => {
        if (!lost.size) return false;
        tell(false);
        void ask();
        return true;
    };
}
