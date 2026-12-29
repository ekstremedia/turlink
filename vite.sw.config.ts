// Builds the service worker of the GPX tool: `public/build/gpx-sw.js`, from `resources/js/sw/worker.ts`.
//
// Run by `npm run build:sw` (`vp build --config vite.sw.config.ts`), which `npm run build` runs after Vite's own build: the
// worker is made from what that build wrote, because the front end's manifest says which files it must keep for offline use
// (`bin/sw-plan.ts`). One file with a name that does not change, because the browser asks for the same address every time it
// looks for a new version and a changed file is what makes one; the Rust server answers it at `/gpx-sw.js`
// (`src/routes/pages.rs`). The plan is written into it as `__GPX_SW__`, so the same inputs build the same bytes.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite-plus';
import { type ManifestEntry, planBuild } from './bin/sw-plan';

const MANIFEST = 'public/build/manifest.json';
const SOURCES = 'resources/js/sw';

if (!existsSync(MANIFEST)) {
    throw new Error('build:sw: the front end is not built (public/build has no manifest). Run: npm run build');
}

// What the worker is made of: a change to any of its files is a new worker even if the files it keeps did not change.
const source = createHash('sha256');
for (const name of readdirSync(SOURCES).sort((a, b) => a.localeCompare(b))) {
    source.update(name).update(readFileSync(join(SOURCES, name)));
}

const plan = planBuild({
    manifest: JSON.parse(readFileSync(MANIFEST, 'utf8')) as Record<string, ManifestEntry>,
    sourceHash: source.digest('hex'),
    readPublic: (address) => {
        const path = join('public', address);
        if (!existsSync(path) || !statSync(path).isFile()) {
            throw new Error(`build:sw: ${address} is kept for offline use but there is no file at ${path}`);
        }
        return readFileSync(path);
    },
});

export default defineConfig({
    publicDir: false,
    logLevel: 'warn',
    define: { __GPX_SW__: JSON.stringify(plan) },
    build: {
        outDir: 'public/build',
        // The front end's own files are in there: this build adds one file and removes none.
        emptyOutDir: false,
        copyPublicDir: false,
        manifest: false,
        // A worker has no `window`; the oldest browsers that can install the tool run this syntax.
        target: 'es2020',
        lib: {
            entry: 'resources/js/sw/worker.ts',
            formats: ['iife'],
            name: 'GpxServiceWorker',
            fileName: () => 'gpx-sw.js',
        },
    },
});
