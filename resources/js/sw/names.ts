// What the page and the service worker (`worker.ts`) both have to agree on: where the worker is, what it controls,
// and what its caches are called. Nothing here runs anything, so the page can import it for a few bytes.
//
// The worker is one script registered five times, under five scopes, because a scope is a path prefix and the
// landing page (`/`, `/nn`, `/en`, `/es`) must never be inside one:
//
//   * `/gpx`, `/nn/gpx`, `/en/gpx`, `/es/gpx`: the tool's page in each language, and what that page asks for;
//   * `/build/assets/`: the scripts the page starts as workers (the GPX reader and MapLibre's), which a service
//     worker controls only when the worker's own script address is inside its scope. The WebAssembly module and the
//     map's label glyphs are fetched by those workers, so they need a worker of their own to be there offline.
//
// A registration for `/` would also have covered the landing page: the browser would wake the worker for every visit
// to it. Five narrow scopes keep the landing page exactly as it is without a worker.
//
// A SCOPE IS A PATH PREFIX, not a directory: `/gpx` holds `/gpx`, `/gpx/share/x` and also `/gpxfoo`. The worker's own
// rules (`routes.ts`) match whole paths, so it answers only `/gpx`, but anything that asks "who is under this
// registration" (the update guard in `handlers.ts`) must count by prefix.

/** The worker script. At the root so that its largest possible scope is `/`; the build writes it to `public/build/`. */
export const SW_URL = '/gpx-sw.js';

/** The scope of the registration that controls the page's own workers. */
export const WORKER_SCOPE = '/build/assets/';

/** The tool's address in each language, which is also the scope of that language's registration. */
export const PAGE_SCOPES = { nb: '/gpx', nn: '/nn/gpx', en: '/en/gpx', es: '/es/gpx' } as const;

/** A language of the tool: `nb`, `nn`, `en` or `es`. */
export type Lang = keyof typeof PAGE_SCOPES;

/** The registration's scope for the page in `locale`; Bokmål's for a language the tool does not have. */
export const scopeOf = (locale: string): string => PAGE_SCOPES[locale as Lang] ?? PAGE_SCOPES.nb;

/** Which language a scope belongs to, or null for the workers' scope (and anything else). */
export function langOfScope(pathname: string): Lang | null {
    const found = (Object.entries(PAGE_SCOPES) as Array<[Lang, string]>).find(([, scope]) => scope === pathname);
    return found ? found[0] : null;
}

/** The map tiles the visitor has looked at, kept for the next visit. One cache for every language and every version. */
export const TILES_CACHE = 'gpx-tiles-v1';

/** The most the tile cache keeps: 100 MB. The oldest-used ranges go first. */
export const TILE_CAP_BYTES = 100 * 1024 * 1024;

const ASSETS = 'gpx-assets-';
const PAGES = 'gpx-pages-';

/** The files of one build of the tool: its hashed scripts and styles, the module, and the files that belong to the build. */
export const assetsCacheName = (build: string) => `${ASSETS}${build}`;

/** The tool's documents of one build in one language, kept apart because only the visitor's own languages are there. */
export const pagesCacheName = (lang: Lang, build: string) => `${PAGES}${lang}-${build}`;

/**
 * Which caches a worker of `build` (for `lang`, or null for the workers' scope) must delete once it is active. A
 * document cache of the same language from another build goes: the new worker has its own. A build's assets stay as
 * long as one language still has a document of that build, because a registration that has not been updated yet
 * (another language, not visited since) still serves it. Everything else, the tile cache above all, is not named here
 * and so is never touched.
 */
export function staleCaches(names: readonly string[], build: string, lang: Lang | null): string[] {
    const documents = names.flatMap((name) => {
        const found = /^gpx-pages-([a-z]{2})-(\w+)$/.exec(name);
        return found ? [{ name, lang: found[1], build: found[2]! }] : [];
    });
    const mine = documents.filter((document) => lang !== null && document.lang === lang);
    const goneDocuments = mine.filter((document) => document.build !== build).map((document) => document.name);
    const live = new Set([
        build,
        ...documents.filter((document) => !goneDocuments.includes(document.name)).map((document) => document.build),
    ]);
    const goneAssets = names.filter((name) => name.startsWith(ASSETS) && !live.has(name.slice(ASSETS.length)));
    return [...goneDocuments, ...goneAssets];
}
