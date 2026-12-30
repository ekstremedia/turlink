// What the page and the service worker (`worker.ts`) both have to agree on: where the worker is, what it controls,
// and what its caches are called. Nothing here runs anything, so the page can import it for a few bytes.
//
// The worker is one script registered under these scopes, because a scope is a path prefix and the landing page (`/`,
// `/nn`, `/en`, `/es`) must never be inside one:
//
//   * `/rediger-kart`, `/nn/rediger-kart`, ...: the tool's page in each language, and what that page asks for;
//   * `/gpx`, `/nn/gpx`, ...: the tool's first address in each language, where copies installed from there stay. A
//     registration that exists must go on installing and updating, or its copy is left on an old build for good;
//   * `/build/assets/`: the scripts the page starts as workers (the GPX reader and MapLibre's), which a service
//     worker controls only when the worker's own script address is inside its scope. The WebAssembly module and the
//     map's label glyphs are fetched by those workers, so they need a worker of their own to be there offline.
//
// A device has the ones it has visited: an ordinary browser registers its language's new scope and the workers'. A
// registration for `/` would also have covered the landing page: the browser would wake the worker for every visit
// to it. Narrow scopes keep the landing page exactly as it is without a worker.
//
// A SCOPE IS A PATH PREFIX, not a directory: `/rediger-kart` holds `/rediger-kart`, `/rediger-kart/share/x` and also
// `/rediger-kartfoo`. The worker's own rules (`routes.ts`) match whole paths, so it answers only `/rediger-kart`, but
// anything that asks "who is under this registration" (the update guard in `handlers.ts`) must count by prefix.

/** The worker script. At the root so that its largest possible scope is `/`; the build writes it to `public/build/`. */
export const SW_URL = '/gpx-sw.js';

/** The scope of the registration that controls the page's own workers. */
export const WORKER_SCOPE = '/build/assets/';

/** The tool's address in each language, which is also the scope of that language's registration. */
export const PAGE_SCOPES = {
    nb: '/rediger-kart',
    nn: '/nn/rediger-kart',
    en: '/en/rediger-kart',
    es: '/es/rediger-kart',
} as const;

/** The tool's first address in each language, the scope of the registrations made there. */
export const OLD_PAGE_SCOPES = { nb: '/gpx', nn: '/nn/gpx', en: '/en/gpx', es: '/es/gpx' } as const;

/** A language of the tool: `nb`, `nn`, `en` or `es`. */
export type Lang = keyof typeof PAGE_SCOPES;

const has = (locale: string): Lang => (Object.hasOwn(PAGE_SCOPES, locale) ? (locale as Lang) : 'nb');

/** The registration's scope for the page in `locale`; Bokmål's for a language the tool does not have. */
export const scopeOf = (locale: string): string => PAGE_SCOPES[has(locale)];

/** The same at the first address. */
export const oldScopeOf = (locale: string): string => OLD_PAGE_SCOPES[has(locale)];

/**
 * What names a scope's document cache, one per scope so that updating one never removes another's offline copy. The
 * first address keeps the language's code, which is what people's devices hold. The new one needs a name of its own of
 * the same two letters: a registration that still runs the first worker reads no other shape, and would delete the files
 * of a build that only an unreadable cache names.
 */
const DOCUMENTS = { nb: 'kb', nn: 'kn', en: 'ke', es: 'ks' } as const;

/** Which language and document cache a page scope has, or null for the workers' scope (and anything else). */
export function pageOfScope(pathname: string): { lang: Lang; documents: string } | null {
    for (const lang of Object.keys(PAGE_SCOPES) as Lang[]) {
        if (pathname === PAGE_SCOPES[lang]) return { lang, documents: DOCUMENTS[lang] };
        if (pathname === OLD_PAGE_SCOPES[lang]) return { lang, documents: lang };
    }
    return null;
}

/** The map tiles the visitor has looked at, kept for the next visit. One cache for every language and every version. */
export const TILES_CACHE = 'gpx-tiles-v1';

/** The most the tile cache keeps: 100 MB. The oldest-used ranges go first. */
export const TILE_CAP_BYTES = 100 * 1024 * 1024;

const ASSETS = 'gpx-assets-';
const PAGES = 'gpx-pages-';

/** The files of one build of the tool: its hashed scripts and styles, the module, and the files that belong to the build. */
export const assetsCacheName = (build: string) => `${ASSETS}${build}`;

/** The tool's documents of one build under one scope (`pageOfScope`), kept apart because only those visited are there. */
export const pagesCacheName = (documents: string, build: string) => `${PAGES}${documents}-${build}`;

/**
 * Which caches a worker of `build` must delete once it is active; `own` is its document cache's name (`pageOfScope`), or
 * null for the workers' scope. A document cache of the same scope from another build goes: the new worker has its own. A
 * build's assets stay as long as one scope still has a document of that build, because a registration that has not been
 * updated yet (another language or address, not visited since) still serves it. Everything else, the tile cache above all,
 * is not named here and so is never touched.
 */
export function staleCaches(names: readonly string[], build: string, own: string | null): string[] {
    const documents = names.flatMap((name) => {
        const found = /^gpx-pages-([a-z]{2})-(\w+)$/.exec(name);
        return found ? [{ name, scope: found[1], build: found[2]! }] : [];
    });
    const mine = documents.filter((document) => own !== null && document.scope === own);
    const goneDocuments = mine.filter((document) => document.build !== build).map((document) => document.name);
    const live = new Set([
        build,
        ...documents.filter((document) => !goneDocuments.includes(document.name)).map((document) => document.build),
    ]);
    const goneAssets = names.filter((name) => name.startsWith(ASSETS) && !live.has(name.slice(ASSETS.length)));
    return [...goneDocuments, ...goneAssets];
}
