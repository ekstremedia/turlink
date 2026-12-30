// What the worker keeps at install, worked out from the front end's manifest (`bin/sw-plan.ts`): the list, the build id that
// changes whenever any of it does, and the refusal to build from a manifest that is not the tool's.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { STATIC_FILES, builtFiles, planBuild, type ManifestEntry } from '../../bin/sw-plan';

// As Vite writes it for the app: the entry's dynamic imports are every page (picked by name), and each page imports the entry.
const manifest: Record<string, ManifestEntry> = {
    'resources/js/app.ts': {
        file: 'assets/app-AAAAAAAA.js',
        css: ['assets/app-CCCCCCCC.css'],
        dynamicImports: ['resources/js/pages/Error.vue', 'resources/js/pages/Gpx.vue', 'resources/js/pages/Other.vue'],
    },
    'resources/js/pages/Gpx.vue': {
        file: 'assets/Gpx-BBBBBBBB.js',
        assets: ['assets/parse.worker-DDDDDDDD.js'],
        imports: ['resources/js/app.ts'],
        dynamicImports: [
            'resources/js/map/index.ts',
            'resources/js/gpx/parse.ts',
            'resources/js/components/WalkImport.vue',
            'resources/js/components/GpxSatellite.vue',
            'resources/js/route-photos/markers.ts',
            'resources/js/route-photos/RoutePhotos.vue',
        ],
    },
    'resources/js/components/GpxSatellite.vue': {
        file: 'assets/GpxSatellite-SSSSSSSS.js',
    },
    'resources/js/route-photos/markers.ts': { file: 'assets/markers-MMMMMMMM.js' },
    'resources/js/route-photos/RoutePhotos.vue': {
        file: 'assets/RoutePhotos-PPPPPPPP.js',
        dynamicImports: ['node_modules/exifr/dist/full.esm.mjs'],
    },
    'node_modules/exifr/dist/full.esm.mjs': { file: 'assets/full.esm-XXXXXXXX.js' },
    'resources/js/components/WalkImport.vue': {
        file: 'assets/WalkImport-ZZZZZZZZ.js',
        imports: ['resources/js/pages/Other.vue'],
    },
    'resources/js/gpx/parse.ts': {
        file: 'assets/parse-JJJJJJJJ.js',
        assets: ['assets/turlink_core-HHHHHHHH.wasm'],
        imports: ['resources/js/pages/Gpx.vue'],
    },
    'resources/js/map/index.ts': {
        file: 'assets/map-EEEEEEEE.js',
        css: ['assets/map-FFFFFFFF.css'],
        assets: ['assets/maplibre-gl-worker-GGGGGGGG.mjs'],
        imports: ['resources/js/app.ts', 'resources/js/pages/Gpx.vue'],
    },
    'resources/wasm/turlink_core.wasm': { file: 'assets/turlink_core-HHHHHHHH.wasm' },
    'resources/js/pages/Error.vue': { file: 'assets/Error-IIIIIIII.js', imports: ['resources/js/app.ts'] },
    'resources/js/pages/Other.vue': {
        file: 'assets/Other-KKKKKKKK.js',
        css: ['assets/Other-LLLLLLLL.css'],
        assets: ['assets/other-worker-MMMMMMMM.js'],
        imports: ['resources/js/app.ts'],
        dynamicImports: ['resources/js/other/big.ts'],
    },
    'resources/js/other/big.ts': { file: 'assets/big-NNNNNNNN.js' },
};

const readPublic =
    (bytes = 'x') =>
    (address: string) =>
        new TextEncoder().encode(`${address}:${bytes}`);

describe('the files of the build', () => {
    it('lists what the app entry and the tool page reach, once, in a fixed order', () => {
        const files = builtFiles(manifest);

        // In a fixed order, so that the same build is the same list (and the same build id).
        expect(files).toEqual(
            [
                '/build/assets/Gpx-BBBBBBBB.js',
                '/build/assets/app-AAAAAAAA.js',
                '/build/assets/app-CCCCCCCC.css',
                '/build/assets/map-EEEEEEEE.js',
                '/build/assets/map-FFFFFFFF.css',
                '/build/assets/maplibre-gl-worker-GGGGGGGG.mjs',
                '/build/assets/parse-JJJJJJJJ.js',
                '/build/assets/parse.worker-DDDDDDDD.js',
                '/build/assets/turlink_core-HHHHHHHH.wasm',
            ].sort((a, b) => a.localeCompare(b)),
        );
    });

    it('leaves out the chunks of every other page, however deep they go: the error page, another page, what it imports', () => {
        const files = builtFiles(manifest).join(' ');

        for (const other of [
            'Error-IIIIIIII',
            'Other-KKKKKKKK',
            'Other-LLLLLLLL',
            'other-worker-MMMMMMMM',
            'big-NNNNNNNN',
        ]) {
            expect(files, other).not.toContain(other);
        }
    });

    it('keeps what a later page that the tool itself imports would bring in', () => {
        const grown = {
            ...manifest,
            'resources/js/pages/Gpx.vue': {
                ...manifest['resources/js/pages/Gpx.vue']!,
                imports: ['resources/js/app.ts', 'resources/js/shared.ts'],
            },
            'resources/js/shared.ts': { file: 'assets/shared-OOOOOOOO.js', css: ['assets/shared-PPPPPPPP.css'] },
        };
        expect(builtFiles(grown)).toContain('/build/assets/shared-OOOOOOOO.js');
        expect(builtFiles(grown)).toContain('/build/assets/shared-PPPPPPPP.css');
    });

    it('lists a file two entries share once, and survives an import cycle', () => {
        const shared: Record<string, ManifestEntry> = {
            'resources/js/app.ts': {
                file: 'assets/x-AAAAAAAA.js',
                css: ['assets/s-BBBBBBBB.css'],
                imports: ['resources/js/pages/Gpx.vue'],
            },
            'resources/js/pages/Gpx.vue': {
                file: 'assets/y-CCCCCCCC.js',
                css: ['assets/s-BBBBBBBB.css'],
                imports: ['resources/js/app.ts'],
            },
        };
        expect(builtFiles(shared)).toHaveLength(3);
    });

    it('lists nothing for a manifest that has neither root', () => {
        expect(builtFiles({ 'other.ts': { file: 'assets/o-QQQQQQQQ.js' } })).toEqual([]);
    });
});

describe('the plan', () => {
    it('keeps the built files without a revision (their names are hashes) and ours with one', () => {
        const plan = planBuild({ manifest, readPublic: readPublic(), sourceHash: 's' });

        expect(plan.entry).toBe('assets/app-AAAAAAAA.js');
        expect(plan.precache.filter(({ revision }) => !revision).map(({ url }) => url)).toEqual(builtFiles(manifest));
        expect(plan.precache.filter(({ revision }) => revision).map(({ url }) => url)).toEqual(STATIC_FILES);
        for (const { revision } of plan.precache.filter((file) => file.revision))
            expect(revision).toMatch(/^[0-9a-f]{10}$/);
    });

    it('keeps the example trip, the icons the manifest names and the map style with its sprite, and nothing of the landing page', () => {
        expect(STATIC_FILES).toContain('/examples/trollstien.gpx');
        expect(STATIC_FILES).toContain('/icons/gpx-192.png');
        expect(STATIC_FILES).toContain('/icons/gpx-maskable-512.png');
        expect(STATIC_FILES).toContain('/map/outdoor.json');
        for (const address of STATIC_FILES) expect(address).not.toMatch(/^\/(?:nn|en|es)?\/?$|\.html$/);
    });

    // Without them the welcome screen has no backgrounds offline, and the text not its own fonts.
    it('keeps every file the stylesheets of the tool name', () => {
        const named = ['tokens', 'base', 'account', 'studio'].flatMap((sheet) =>
            [...readFileSync(`resources/css/${sheet}.css`, 'utf8').matchAll(/url\((\/[^)]+)\)/g)].map((m) => m[1]!),
        );
        // The landscape photos are behind the account screens and the landing page (`.landscape`), never the tool.
        const tools = named.filter((address) => !/^\/images\/ridge-sunset(?:-phone|-hd)?\.webp$/.test(address));

        expect(tools).toContain('/fonts/manrope-700.woff2');
        expect(tools).toContain('/images/contours.svg');
        for (const address of tools) expect(STATIC_FILES).toContain(address);
    });

    it('does not keep the satellite style: nothing of that layer is kept offline', () => {
        expect(STATIC_FILES.filter((address) => /satellite/.test(address))).toEqual([]);
    });

    it('makes the same build from the same inputs and another when any of them changes', () => {
        const base = planBuild({ manifest, readPublic: readPublic(), sourceHash: 's' });

        expect(planBuild({ manifest, readPublic: readPublic(), sourceHash: 's' }).build).toBe(base.build);
        expect(base.build).toMatch(/^[0-9a-f]{12}$/);
        // The worker's own code.
        expect(planBuild({ manifest, readPublic: readPublic(), sourceHash: 't' }).build).not.toBe(base.build);
        // One of our unhashed files (the example trip is edited).
        expect(planBuild({ manifest, readPublic: readPublic('changed'), sourceHash: 's' }).build).not.toBe(base.build);
        // A built file (a rebuilt chunk has a new hash in its name).
        const rebuilt = { ...manifest, 'resources/js/pages/Gpx.vue': { file: 'assets/Gpx-ZZZZZZZZ.js' } };
        expect(planBuild({ manifest: rebuilt, readPublic: readPublic(), sourceHash: 's' }).build).not.toBe(base.build);
    });

    it("refuses a manifest with no entry for the app: it is not the tool's build", () => {
        expect(() => planBuild({ manifest: {}, readPublic: readPublic(), sourceHash: 's' })).toThrow(
            /no entry for resources\/js\/app\.ts/,
        );
    });

    it('does not make a build of a public file that is not there', () => {
        const missing = (address: string): Uint8Array => {
            throw new Error(`no ${address}`);
        };
        expect(() => planBuild({ manifest, readPublic: missing, sourceHash: 's' })).toThrow(/no \/examples/);
    });
});
