// The repository's own map archive behind a made-up network: what `GET /tiles/{file}` answers a byte range with, so that a test
// of the map reads it with the real PMTiles reader.
import { readFileSync } from 'node:fs';

/** The archive, and a tile that is in it. */
export const fixture = readFileSync('tests/fixtures/tiles/basemap-2026-12.pmtiles');
export const HELD = { z: 13, x: 4294, y: 2310 };

/** The first and the last byte that a request asks for. */
export function rangeOf(init: RequestInit): [number, number] {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get('range')!)!;
    return [Number(from), Number(to)];
}

/** The server's answer to a `Range` request on an archive of these bytes. */
export function rangeAnswer(init: RequestInit, bytes: Uint8Array = fixture): Response {
    const [from, to] = rangeOf(init);
    const part = Uint8Array.from(bytes.subarray(from, to + 1));
    return new Response(part, {
        status: 206,
        headers: {
            'content-length': String(part.length),
            'content-range': `bytes ${from}-${from + part.length - 1}/${bytes.length}`,
            etag: '"basemap-2026-12"',
        },
    });
}
