// What the service worker answers, as an ALLOW-LIST. Every request the worker sees goes through `classify`; whatever
// is not named here is `pass`, and the worker then does not call `respondWith` at all: the browser makes the request
// exactly as it would with no worker. That is the guarantee behind "a future signed-in or shared page is never cached by
// accident": a new kind of address is not cached because nobody wrote a rule for it, and a revoked share cannot be served
// from a copy kept here because the worker never keeps one.
//
// The rules, all of them (a path is matched whole, with NO query string at all, and only on our own origin, only for GET):
//
//   page      the tool's own document, only as a navigation and only at this registration's own address
//             (`/rediger-kart`, or `/gpx` for a registration made there). `?x` and `/share/x` after it are not it, though
//             the registration's scope (a path PREFIX) covers them.
//   manifest  this language's web app manifest, at the one address it has for both.
//   immutable the build's hashed scripts, styles, language flags and WebAssembly module. Their names change with
//             the content, so a copy kept is never out of date.
//   static    the few unhashed files of ours the tool needs to open offline: the example trip, the app's icons, the start
//             screen's two pictures, the site's three fonts, the map's style and sprite, and its label glyphs.
//   tile      a closed byte range of a versioned PMTiles archive under `/tiles/`, plain (no conditional header, not
//             `cache: 'reload'`), and only for the page's own registration: the map reads tiles on the page, never in a worker.
//             The worker assumes the tiles are served from `/tiles/` on this origin (`TILES_URL` unchanged).
//
// Left out on purpose: the satellite layer. Its imagery is Esri's, another origin, and the origin check in `classify`
// (`url.origin !== origin`) passes it on; its style, `/map/satellite.json`, is not in `STATIC`, so it is neither kept
// at install nor answered from a copy. The layer is asked for only while it is chosen and is not kept offline
// (docs/map-tiles.md, "The satellite layer"). `tests/unit/sw-routes.test.ts` and `sw-worker.test.ts` pin both.
import { type Lang, OLD_PAGE_SCOPES, pageOfScope } from './names';
import { type ByteRange, parseRange } from './tiles';

/** What a registration is for: the page at one address in one language, or the page's own workers. */
export type Role = { kind: 'page'; lang: Lang; path: string; documents: string } | { kind: 'workers' };

/** What the worker needs to know of a request. */
export interface Asked {
    method: string;
    url: string;
    mode: string;
    range: string | null;
    /** True when the request carries `If-Range`, `If-Match` or another conditional header: the answer must be the server's. */
    conditional: boolean;
    /** The request's `cache` mode (`default`, `reload`, `no-store`, ...); absent in a test that does not care. */
    cache?: string;
}

/** What `classify` decides for a request: `pass` is "not ours, the worker does not answer"; a tile carries what it needs. */
export type Route =
    | { kind: 'pass' }
    | { kind: 'page' }
    | { kind: 'manifest' }
    | { kind: 'immutable' }
    | { kind: 'static' }
    | { kind: 'tile'; archive: string; range: ByteRange };

const PASS: Route = { kind: 'pass' };

/** `<name>-<hash>.<ext>` in the build's assets: the hash is eight or more characters of base64url, as Vite writes it. */
const HASHED = /^\/build\/assets\/[\w.@-]+-[\w-]{8,}\.(?:js|mjs|css|wasm)$/;

/** The language menu needs its three bundled flags even when it first opens offline. */
const FLAG = /^\/build\/assets\/(?:es|gb|no)-[\w-]{8,}\.svg$/;

/** The unhashed files of ours the tool opens with (the list the build precaches, `bin/sw-plan.ts`), and the glyph files. */
const STATIC = [
    /^\/examples\/trollstien\.gpx$/,
    /^\/icons\/gpx-[\w-]+\.png$/,
    /^\/images\/(?:contours\.svg|morning-thumb\.webp)$/,
    /^\/fonts\/(?:dm-sans-[47]00|manrope-700)\.woff2$/,
    /^\/map\/outdoor\.json$/,
    /^\/map\/sprites\/outdoor(?:@2x)?\.(?:json|png)$/,
    /^\/map\/glyphs\/[^/]+\/[\w-]+\.pbf$/,
];

/** A PMTiles archive whose name carries `-YYYY-MM`: the rule of `src/http/middleware/tile_cache.rs` for a year-long cache. */
const VERSIONED_ARCHIVE = /^\/tiles\/([\w.-]*-\d{4}-(?:0[1-9]|1[0-2])\.pmtiles)$/;

/**
 * The manifest of a language: `/gpx.webmanifest`, `/nn/gpx.webmanifest`, ... It did not move with the tool, so that a
 * browser sees the same app (`src/http/handlers/gpx.rs`).
 */
export const manifestPath = (lang: Lang) => `${OLD_PAGE_SCOPES[lang]}.webmanifest`;

/** The role of the registration whose scope is `scope` (a path). */
export function roleOf(scope: string): Role | null {
    const page = pageOfScope(scope);
    return page ? { kind: 'page', path: scope, ...page } : scope === '/build/assets/' ? { kind: 'workers' } : null;
}

/** Which of the allow-list's rules `asked` falls under for `role`, on `origin`; `pass` for everything else. */
export function classify(asked: Asked, role: Role, origin: string): Route {
    if (asked.method !== 'GET') return PASS;
    let url: URL;
    try {
        url = new URL(asked.url);
    } catch {
        return PASS;
    }
    if (url.origin !== origin) return PASS;
    const path = url.pathname;

    // A query string makes it another address, for every rule: `/rediger-kart?x` is a navigation the server may answer
    // differently from `/rediger-kart` (and a copy of `/rediger-kart` would be the wrong answer to it), so it goes to
    // the network untouched. The one query that changes nothing is the lane a range of an archive is asked for in
    // (`LaneSource`, `resources/js/map/protocols.ts`).
    const archive = VERSIONED_ARCHIVE.exec(path)?.[1];
    if (url.search !== '' && !(archive && /^\?lane=\d+$/.test(url.search))) return PASS;

    if (role.kind === 'page' && asked.mode === 'navigate' && path === role.path) return { kind: 'page' };
    if (role.kind === 'page' && path === manifestPath(role.lang)) return { kind: 'manifest' };
    if (HASHED.test(path) || FLAG.test(path)) return { kind: 'immutable' };
    if (STATIC.some((rule) => rule.test(path))) return { kind: 'static' };

    // `cache: 'reload'` is the page saying "not from any copy": the network answers it, whatever the kept ranges hold. (Not
    // `no-store`: that asks the browser not to KEEP the answer, which says nothing about copies already kept.)
    if (role.kind === 'page' && archive && !asked.conditional && asked.cache !== 'reload') {
        const range = parseRange(asked.range);
        if (range) return { kind: 'tile', archive, range };
    }
    return PASS;
}
