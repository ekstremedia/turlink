// What the service worker keeps for offline use, worked out from the front-end build. Nothing is written or built here:
// `vite.sw.config.ts` calls `planBuild`, and `tests/unit/sw-plan.test.ts` tests it on a manifest of its own.
//
// Two kinds of file are kept at install:
//   * everything the tool reaches in the build (`public/build/manifest.json`, followed from the app's entry and the tool's
//     page, see `builtFiles`): scripts, styles, the parsing worker, the map's chunk and its two worker scripts, the
//     WebAssembly module. Their names carry a hash of their content, so they need no revision. Another page's chunks
//     (the error page's, and any a later page adds) are not kept: the tool never opens them.
//   * the few unhashed files of ours that the tool opens with: the example trip, the app's icons, what its stylesheet
//     draws with (two background pictures and the fonts), the map's style and sprite. They get a revision, a hash of
//     their bytes, so that changing one of them makes a new build and a new worker.
//
// The label glyphs (`/map/glyphs/`, 1.4 MB for 15 files) are not kept at install: a glyph is fetched only when a label with that
// character range is drawn, so the worker keeps the ones the visitor's maps have used (`resources/js/sw/routes.ts`, "static").
import { createHash } from 'node:crypto';

/** What Vite writes for each entry of `manifest.json` that this file reads. */
export interface ManifestEntry {
    file: string;
    css?: string[];
    assets?: string[];
    imports?: string[];
    dynamicImports?: string[];
}

/** Which files the worker keeps and which build they make: the shape `resources/js/sw/handlers.ts` calls `BuildPlan`. */
export interface Plan {
    build: string;
    entry: string;
    precache: Array<{ url: string; revision?: string }>;
}

/** Unhashed files kept at install, as addresses. Keep in step with the `static` rules of `resources/js/sw/routes.ts`. */
export const STATIC_FILES = [
    '/examples/trollstien.gpx',
    '/icons/gpx-192.png',
    '/icons/gpx-512.png',
    '/icons/gpx-maskable-512.png',
    '/images/contours.svg',
    '/images/morning-thumb.webp',
    '/fonts/dm-sans-400.woff2',
    '/fonts/dm-sans-700.woff2',
    '/fonts/manrope-700.woff2',
    '/map/outdoor.json',
    '/map/sprites/outdoor.json',
    '/map/sprites/outdoor.png',
    '/map/sprites/outdoor@2x.json',
    '/map/sprites/outdoor@2x.png',
];

/** The app's entry and the tool's page: the two roots of what is kept (`builtFiles`). */
const APP = 'resources/js/app.ts';
const PAGE = 'resources/js/pages/Gpx.vue';

const sha = (data: string | Uint8Array, length: number) =>
    createHash('sha256').update(data).digest('hex').slice(0, length);

/**
 * The build's files the tool reaches, as addresses (`/build/assets/...`), each once, in a fixed order. The tool's two roots
 * are the app's entry (`resources/js/app.ts`, followed through its static imports only: its dynamic imports are every
 * page of the app, picked by name, and the tool is one of them) and its page (`resources/js/pages/Gpx.vue`, followed
 * through static and dynamic imports: the map, the reader, the registration code). From each chunk reached, its own file,
 * its stylesheets and its assets (the workers, the WebAssembly module). A chunk of another page, or one a later page
 * brings in, is not reached and so is not kept: it would be megabytes for a visitor who never opens it.
 */
export function builtFiles(manifest: Record<string, ManifestEntry>): string[] {
    const files = new Set<string>();
    const seen = new Set<string>();
    const reach = (key: string, followDynamic: boolean) => {
        const entry = manifest[key];
        // The walk picker, account library and photo gallery all need a connection.
        // Satellite imagery is online only. Keep its controls and the recorder's database out of the offline editor.
        if (
            !entry ||
            seen.has(key) ||
            key === 'resources/js/components/WalkImport.vue' ||
            key === 'resources/js/components/GpxSatellite.vue' ||
            key === 'resources/js/route-library/RouteLibrary.vue' ||
            key === 'resources/js/route-photos/markers.ts' ||
            key === 'resources/js/route-photos/RoutePhotos.vue'
        )
            return;
        seen.add(key);
        for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) files.add(`/build/${file}`);
        for (const next of entry.imports ?? []) reach(next, followDynamic);
        if (followDynamic) for (const next of entry.dynamicImports ?? []) reach(next, followDynamic);
    };
    reach(APP, false);
    reach(PAGE, true);
    return [...files].sort((a, b) => a.localeCompare(b));
}

/**
 * The plan the worker is built with: `build` (an id that changes when anything it keeps changes, or the worker's own code
 * does), `entry` (the script a document of this build loads) and `precache`.
 *
 * `readPublic(address)` returns the bytes of a file under `public/`; `sourceHash` stands for the worker's own source.
 */
export function planBuild(input: {
    manifest: Record<string, ManifestEntry>;
    readPublic(address: string): Uint8Array;
    sourceHash: string;
}): Plan {
    const entry = input.manifest['resources/js/app.ts']?.file;
    if (!entry) throw new Error("the manifest has no entry for resources/js/app.ts: is it the tool's build?");
    const precache = [
        ...builtFiles(input.manifest).map((url) => ({ url })),
        ...STATIC_FILES.map((url) => ({ url, revision: sha(input.readPublic(url), 10) })),
    ];
    return { build: sha(JSON.stringify(precache) + input.sourceHash, 12), entry, precache };
}
