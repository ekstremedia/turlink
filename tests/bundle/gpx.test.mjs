/**
 * What the built pages load: no MapLibre until a map is shown, a small amount of JavaScript up front, and the GPX reader in
 * the worker and not in the page.
 *
 * kart3d's `kart3d/route` entry exports a map viewer built on MapLibre next to the GPX parser, and
 * the map itself (MapLibre, kart3d's viewer, the PMTiles protocol) is well over a megabyte. The
 * landing page and `/rediger-kart` before a file is opened must not carry any of it. It lives in chunks of its own,
 * which a page reaches only by a dynamic `import()` once a map is to be shown, plus the two worker scripts MapLibre and
 * the contour code start by URL. A static import of kart3d would pull MapLibre into a page's chunk; this test fails the
 * build if that ever happens.
 *
 * Unless its comment says otherwise, a limit is what was measured and ten per cent (`room`), so that a jump fails and a few
 * bytes do not. The comment has the measurement: raw bytes, gzipped (level 9) and, where it is weighed, Brotli (quality 11).
 *
 * It reads the built files, so run `npm run build` first (`make verify` does, in this order).
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, win32 } from 'node:path';
import test from 'node:test';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const BUILD = 'public/build';
/** A sort order for names: the same on every machine, which a bare `sort()` is not for mixed case. */
const alphabetical = (a, b) => a.localeCompare(b);
const manifestPath = join(BUILD, 'manifest.json');
assert.ok(existsSync(manifestPath), 'The front end is not built (public/build has no manifest). Run: npm run build');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

const read = (file) => readFileSync(join(BUILD, file));
/** The limit for something of this size: a page that suddenly grows is a decision, and ordinary work never meets it. */
const room = (measured) => Math.round(measured * 1.1);
const sizes = (file) => ({ raw: read(file).length, gzip: gzipSync(read(file), { level: 9 }).length });

/** The key of the trip map's entry in the manifest: the chunk of kart3d's viewer, which the trip view loads on demand. */
const MAP = 'resources/js/map/index.ts';
/** The live map's entry: the map of `/kart`, which that page loads on demand. */
const LIVE = 'resources/js/map/live.ts';
/** The `/kart` page, which asks for its side of the core and the two halves of the loader when they are needed. */
const MAP_PAGE = 'resources/js/pages/Map.vue';
/** The owner's walking calendar, reached by a link from the profile or the map. */
const STATS_PAGE = 'resources/js/pages/account/Stats.vue';
/** The finder's route views, with the route client and their stylesheet: no part of `/kart`'s start, fetched once it
 * is opened. */
const ROUTES = 'resources/js/components/routes/RouteFinder.vue';
/** Route drawing loads after the base map, independently of the list or card. */
const ROUTE_LAYER = 'resources/js/routes/on-map.ts';
/** The share sheet is fetched on demand on the map and on the owner's trip page. */
const sheetKey = () => {
    const keys = Object.keys(manifest).filter((key) => manifest[key].name === 'ShareSheet');
    assert.equal(keys.length, 1, `the manifest names ${keys.length} chunks ShareSheet`);
    return keys[0];
};
/** The favourites' model: the finder imports it, and `/kart` asks for it to move a guest's favourites at a sign-in. */
const favouritesKey = () => {
    const keys = Object.keys(manifest).filter((key) => manifest[key].name === 'favourites');
    assert.equal(keys.length, 1, 'the favourites model must be its own chunk');
    return keys[0];
};
/** Only the wire format is shared with the trip picker. The write model travels with FriendsView. */
const friendListKey = () => {
    const keys = Object.keys(manifest).filter((key) => manifest[key].name === 'friend-list');
    assert.equal(keys.length, 1, 'the share sheet must use the shared friend list reader');
    return keys[0];
};
/** The questions about an open link: with the page of a code, and on demand on the map, when the route of one is followed. */
const shareWatchKey = () => {
    const keys = Object.keys(manifest).filter((key) => manifest[key].name === 'share-watch');
    assert.equal(keys.length, 1, 'the questions about a link must be a chunk of their own');
    return keys[0];
};
/** Shared between the standalone page and the map, which loads it only on demand. */
const friendsViewKey = () => {
    const keys = Object.keys(manifest).filter((key) => manifest[key].name === 'FriendsView');
    assert.equal(keys.length, 1, 'the Friends view must be its own chunk');
    return keys[0];
};
/** The weather chip of `/kart` and all it asks with (`resources/js/weather/`), fetched where the weather is on. */
const WEATHER_CHIP = 'resources/js/components/map/WeatherChip.vue';
/** The forecast box, fetched when the chip is about to be pressed. */
const WEATHER_BOX = 'resources/js/components/map/WeatherBox.vue';
/** The danger warnings of `/kart` (R52): what asks and draws, fetched when their layer is first on. */
const WARNINGS_MAP = 'resources/js/components/map/WarningsOnMap.vue';
const RADAR_MAP = 'resources/js/components/map/RadarOnMap.vue';
/** The whole warning, fetched when one is first pressed. */
const WARNING_SHEET = 'resources/js/components/map/WarningSheet.vue';
const CORE_LOADER = 'resources/js/gpx/core.ts';
const CORE_ADDRESS = 'resources/js/gpx/core-url.ts';

/**
 * The chunk MapLibre itself is in. It is shared by the trip map and the live map, so the build puts it in a file of its own,
 * with kart3d's viewer and the contour plugin: the one file of the build, besides the two workers, that may contain MapLibre
 * apart from the two map chunks.
 */
function mapLibraryFile() {
    const shared = (manifest[MAP].imports ?? [])
        .map((key) => manifest[key])
        .filter((entry) => /maplibre/i.test(readFileSync(join(BUILD, entry.file), 'utf8')));
    assert.equal(shared.length, 1, 'MapLibre is in one chunk the trip map imports');
    assert.ok(
        manifest[LIVE].imports?.some((key) => manifest[key].file === shared[0].file),
        'the live map does not use the same MapLibre chunk',
    );
    return shared[0].file;
}

/** MapLibre's chunk and the two worker scripts that go with it (MapLibre's own and the contours'), as the manifest lists them. */
const mapLibraryScripts = () => scriptsOf(Object.values(manifest).find((entry) => entry.file === mapLibraryFile()));

/** Every file the /rediger-kart page loads up front or on a file: its entry and page chunks, the parser on demand and
 * the worker. */
function gpxFiles() {
    const page = manifest['resources/js/pages/Gpx.vue'];
    assert.ok(page, 'the manifest has no entry for the Gpx page');
    const entry = manifest['resources/js/app.ts'];
    const parser = manifest['resources/js/gpx/parse.ts'];
    assert.ok(parser, 'the main-thread parser is not a chunk of its own');
    // The page, or a chunk it imports: since the trip pages (`/turer/{uuid}`, `/t/{code}`) use the same viewer, the
    // code that starts the worker is in a chunk the pages share, and the worker is that chunk's asset.
    const worker = assetsOf('resources/js/pages/Gpx.vue').find((file) => /parse\.worker-.*\.js$/.test(file));
    assert.ok(worker, 'the parsing worker is not built as a file of its own, loaded by the page');
    // The loader of the module and the module's address are two small chunks of their own, shared by the parser and by the
    // recorder of `/kart`, which asks for them when a recording starts.
    return {
        entry: entry.file,
        page: page.file,
        parser: parser.file,
        worker,
        loader: manifest[CORE_LOADER].file,
        address: manifest[CORE_ADDRESS].file,
    };
}

/** The JavaScript files of an entry the browser loads for it, as the manifest lists them. */
const scriptsOf = (entry) => [entry.file, ...(entry.assets ?? [])].filter((name) => /\.m?js$/.test(name));

test('the public manifest keeps build machine paths out of its keys and source names', () => {
    for (const [key, entry] of Object.entries(manifest)) {
        // win32.isAbsolute also recognises paths beginning with a slash.
        for (const name of [key, entry.src, entry.file]) {
            if (name) assert.ok(!win32.isAbsolute(name), 'expected project-relative names in the build manifest');
        }
    }
});

test('no MapLibre in anything the /gpx page loads up front', () => {
    for (const [role, file] of Object.entries(gpxFiles())) {
        assert.ok(!/maplibre/i.test(read(file).toString('utf8')), `${role} (${file}) contains MapLibre`);
    }
    // Nor in a chunk they share: everything either entry imports, however far down.
    for (const key of ['resources/js/app.ts', 'resources/js/pages/Gpx.vue']) {
        for (const file of withImports(key)) {
            // The Terra Draw adapter checks the host version. It imports no copy of MapLibre.
            const script = text(file);
            const code =
                file === manifest['resources/js/map/freehand.ts'].file
                    ? script.replaceAll('isMapLibreAtLeast', '')
                    : script;
            assert.ok(!/maplibre/i.test(code), `${file} (imported by ${key}) contains MapLibre`);
        }
    }
});

/** The CSS files a manifest entry brings with it: its own, and those of every chunk it imports. */
function stylesOf(key) {
    const files = new Set();
    for (const chunk of Object.keys(manifest).filter((name) => withImports(key).has(manifest[name].file))) {
        for (const css of manifest[chunk].css ?? []) files.add(css);
    }
    return files;
}

test('no MapLibre or kart3d styles in the CSS the /gpx page loads up front', () => {
    const upfront = new Set([...stylesOf('resources/js/app.ts'), ...stylesOf('resources/js/pages/Gpx.vue')]);
    assert.ok(upfront.size >= 1, 'the page has no stylesheet at all: this test would check nothing');
    for (const file of upfront) {
        const css = read(file).toString('utf8');
        assert.ok(!/\.maplibregl-/.test(css), `${file} has MapLibre rules in it`);
        assert.ok(!/\.kart3d-/.test(css), `${file} has kart3d rules in it`);
    }
});

test('the map styles are a dependency of the map chunks alone, fetched with them and with nothing else', () => {
    // MapLibre's rules and kart3d's come in one stylesheet with the chunk the two maps share, because both maps are kart3d's
    // viewers, and neither map names a stylesheet of its own.
    const library = Object.entries(manifest).find(([, entry]) => entry.file === mapLibraryFile());
    assert.equal(library[1].css?.length, 1, 'the shared map chunk has one stylesheet');
    const [styles] = library[1].css;
    // The rules the map needs are really there: this is what the test above keeps out of the page.
    assert.match(read(styles).toString('utf8'), /\.maplibregl-map/, 'the map stylesheet has no MapLibre rules');
    assert.match(read(styles).toString('utf8'), /\.kart3d-/, 'the map stylesheet has no kart3d rules');
    const users = Object.entries(manifest).filter(([, entry]) => entry.css?.includes(styles));
    assert.deepEqual(
        users.map(([key]) => key),
        [library[0]],
        `${styles} is listed for another chunk`,
    );
    for (const key of [MAP, LIVE]) {
        assert.equal(manifest[key].css, undefined, `${key} has a stylesheet of its own: it should use the shared one`);
    }
});

test('the check would notice MapLibre: it is in the library, and that file matches', () => {
    // Guards the test above against a pattern that matches nothing, as a renamed library would. (The size
    // budget below is the second net: MapLibre alone is several times the whole of the page.)
    const library = readFileSync('node_modules/maplibre-gl/dist/maplibre-gl.mjs', 'utf8');
    assert.match(library, /maplibre/i);
});

test('the maps are chunks of their own, reached only by a dynamic import from the pages that show them', () => {
    const map = manifest[MAP];
    assert.ok(map, 'the trip map has no chunk of its own in the manifest');
    assert.equal(map.isDynamicEntry, true, 'the trip map must be a dynamic entry');
    const library = text(mapLibraryFile());
    assert.ok(/maplibre/i.test(library), 'the shared chunk has no MapLibre in it');
    assert.ok(/pmtiles/i.test(library + text(map.file)), 'the maps have no PMTiles protocol in them');
    // The viewer is kart3d's for both maps: its code is in the chunk they share, with MapLibre, and in neither map's own glue.
    assert.ok(
        /createMapViewer|kart3d-terrain/i.test(text(mapLibraryFile())),
        'the shared map chunk has no kart3d viewer in it',
    );
    assert.equal(manifest[LIVE].isDynamicEntry, true, 'the live map must be a dynamic entry');

    // Only an opened trip or an administrator inspecting a proposed route asks for the trip map, and
    // only map views and expanded previews name the live map; no chunk lists either among what it loads with it.
    const reachedBy = (key) =>
        Object.entries(manifest)
            .filter(([, entry]) => entry.dynamicImports?.includes(key))
            .map(([name]) => name);
    // The log opens the queue's same snapshot on demand, keeping maps off the log's initial load.
    const snapshot = reachedBy(MAP).find((key) => manifest[key].name === 'ReviewSnapshot');
    assert.ok(snapshot);
    assert.ok(manifest['resources/js/pages/admin/Reviews.vue'].imports.includes(snapshot));
    assert.ok(manifest['resources/js/pages/admin/Actions.vue'].dynamicImports.includes(snapshot));
    assert.ok(!withImports('resources/js/pages/admin/Actions.vue').has(manifest[snapshot].file));
    assert.deepEqual(
        reachedBy(MAP).sort(alphabetical),
        ['resources/js/components/TripView.vue', snapshot].sort(alphabetical),
    );
    // The build can name this chunk after the preview or after its shared distance helper.
    const preview = reachedBy(LIVE).find((key) => text(manifest[key].file).includes('plan-preview'));
    assert.ok(preview, 'the contributor and reviewer share one map preview');
    for (const page of ['resources/js/route-library/RouteLibrary.vue', 'resources/js/pages/admin/Reviews.vue']) {
        assert.ok(manifest[page].imports.includes(preview), `${page} must reuse the same preview`);
    }
    // Only an authorized display with geometry asks for the live map. Public statistics stay map-free.
    const visitor = 'resources/js/components/PublicWalkMap.vue';
    const walk = 'resources/js/pages/PublicWalk.vue';
    // A visitor with an open link needs no password form.
    for (const part of [visitor, 'resources/js/components/PublicWalkUnlock.vue']) {
        assert.ok(manifest[walk].dynamicImports.includes(part));
        assert.ok(!withImports(walk).has(manifest[part].file));
    }
    // The buttons that move the visitor's map come only to whoever asks for them.
    const pad = manifest[visitor].dynamicImports.find((key) => manifest[key].name === 'MapPad');
    assert.ok(pad);
    assert.ok(!withImports(visitor).has(manifest[pad].file));
    // The photo gallery requests the live map only when the placement outline is expanded.
    const photos = 'resources/js/route-photos/RoutePhotos.vue';
    assert.deepEqual(reachedBy(LIVE).sort(alphabetical), [MAP_PAGE, preview, visitor, photos].sort(alphabetical));
    for (const key of [MAP, LIVE]) {
        const loadedWith = Object.entries(manifest).filter(([, entry]) => entry.imports?.includes(key));
        assert.deepEqual(loadedWith, [], `a chunk loads ${key} up front`);
    }
    // The shared MapLibre chunk is imported by the two maps and by nothing else.
    const sharing = Object.entries(manifest)
        .filter(([, entry]) => entry.imports?.some((key) => manifest[key].file === mapLibraryFile()))
        .map(([name]) => name);
    assert.deepEqual(
        sharing.sort(alphabetical),
        [LIVE, MAP].sort(alphabetical),
        'something besides the two maps imports MapLibre',
    );
    for (const page of [
        'resources/js/app.ts',
        'resources/js/pages/Gpx.vue',
        'resources/js/pages/Trip.vue',
        'resources/js/pages/SharedTrip.vue',
        'resources/js/pages/admin/Reviews.vue',
        MAP_PAGE,
    ]) {
        for (const file of [map.file, manifest[LIVE].file, mapLibraryFile()]) {
            assert.ok(!withImports(page).has(file), `${page} loads ${file} up front`);
        }
    }
});

/** The trip view: what is shown once a file is open (map host, inspector with the editing tools, graphs, export dialog). */
const TRIP_VIEW = 'resources/js/components/TripView.vue';

test('a read-only map does not import the interactive drawing layers', () => {
    const key = 'resources/js/map/edit-tools.ts';
    assert.ok(manifest[TRIP_VIEW].dynamicImports.includes(key));
    for (const entry of [MAP, TRIP_VIEW, 'resources/js/pages/Gpx.vue']) {
        assert.ok(!withImports(entry).has(manifest[key].file), entry);
    }
    assert.ok(text(manifest[key].file).includes('trip-edit-handles'));
});

test('trip view and editor load independently and readers skip the entire editing panel', () => {
    const view = manifest[TRIP_VIEW];
    assert.ok(view, 'the trip view has no chunk of its own in the manifest');
    assert.equal(view.isDynamicEntry, true, 'the trip view must be a dynamic entry');
    // The loader (`gpx/trip-view.ts`) is code the three pages that show a trip share: the tool and the two trip pages
    // (`/turer/{uuid}`, `/t/{code}`), so the build puts it, with the viewer, in a chunk they import. Which pages load
    // that chunk is the pin: those three, and no other page (not `/kart`, not an account page, not the entry).
    const reachedBy = Object.entries(manifest)
        .filter(([, entry]) => entry.dynamicImports?.includes(TRIP_VIEW))
        .map(([key]) => key);
    assert.ok(reachedBy.length > 0, 'nothing imports the trip view');
    const pages = Object.keys(manifest).filter((key) => /^resources\/js\/(pages\/|app\.ts)/.test(key));
    const loading = pages.filter((page) =>
        reachedBy.some((key) => key === page || withImports(page).has(manifest[key].file)),
    );
    assert.deepEqual(loading.sort(alphabetical), [
        'resources/js/pages/Gpx.vue',
        'resources/js/pages/SharedTrip.vue',
        'resources/js/pages/Trip.vue',
    ]);
    const loadedWith = Object.entries(manifest).filter(([, entry]) => entry.imports?.includes(TRIP_VIEW));
    assert.deepEqual(loadedWith, [], 'a chunk loads the trip view up front');
    for (const key of [
        'resources/js/app.ts',
        'resources/js/pages/Gpx.vue',
        'resources/js/pages/Trip.vue',
        'resources/js/pages/SharedTrip.vue',
    ]) {
        assert.ok(!withImports(key).has(view.file), `${key} loads the trip view up front`);
    }
    const panel = 'resources/js/gpx/file-editor.ts';
    const toolbar = [...stylesOf(panel)].find((file) => text(file).includes('.edit-title'));
    assert.ok(toolbar, 'the file editor needs its toolbar styles');
    for (const entry of ['resources/js/app.ts', 'resources/js/pages/Gpx.vue', TRIP_VIEW]) {
        assert.ok(!stylesOf(entry).has(toolbar), entry + ' loads the editing toolbar styles');
    }
    const ink = 'resources/js/map/freehand.ts';
    const tools = 'resources/js/map/edit-tools.ts';
    assert.ok(manifest['resources/js/pages/Gpx.vue'].dynamicImports.includes(panel));
    assert.ok(manifest[tools].dynamicImports.includes(ink));
    const walk = 'resources/js/components/trip-editor/WalkCorrection.vue';
    // The bundler can name the common chunk after either the engine or the inspector that uses it.
    const shared = manifest[panel].imports.find((key) => text(manifest[key].file).includes('gpx.edit.connected'));
    assert.ok(shared && manifest[walk].imports.includes(shared), 'walks and files must use the same editing engine');
    assert.ok(manifest['resources/js/pages/Trip.vue'].dynamicImports.includes(walk));
    for (const page of [
        'resources/js/pages/Trip.vue',
        'resources/js/pages/SharedTrip.vue',
        'resources/js/pages/Gpx.vue',
        MAP_PAGE,
        TRIP_VIEW,
    ]) {
        const upFront = withImports(page);
        for (const extra of [walk, shared]) assert.ok(!upFront.has(manifest[extra].file), page + ' loads ' + extra);
    }
    assert.ok(!manifest['resources/js/pages/SharedTrip.vue'].dynamicImports?.includes(walk));
    for (const extra of [panel, ink])
        assert.ok(!withImports(walk).has(manifest[extra].file), 'saved walks load ' + extra);
    for (const entry of [
        MAP,
        TRIP_VIEW,
        tools,
        'resources/js/pages/Gpx.vue',
        'resources/js/pages/SharedTrip.vue',
        'resources/js/pages/Trip.vue',
    ]) {
        for (const extra of [panel, ink]) assert.ok(!withImports(entry).has(manifest[extra].file), entry);
    }
    assert.ok(text(view.file).includes('data-trip'));
    for (const marker of ['draw-centre', 'trim-end', 'chevron-left']) {
        assert.ok(text(manifest[panel].file).includes(marker), marker);
        assert.ok(!text(view.file).includes(marker), marker);
    }
    for (const [entry, raw, gzip] of [
        // The file's inspector and its toolbar: 19,995 / 6,246.
        [panel, 20_096, 6_278],
        // The inspector reconciles dismissed edits with saved fields and warns about conflicts, says a missing name at its
        // field and reads the kind of each place. Node 22: 25,225 / 9,502 on the Mac and 9,580 on Linux, which packs it less.
        // The state of the Trim tool, and one step of undo for both ends: 26,004 / 9,751 on the Mac (#105).
        [shared, 26_130, 9_880],
        // Identify GPX places after reordering and only restore sharing consent at the original position. It says what became of
        // a place, puts it down with Enter on the map and gives the focus back to its row: 15,068 / 5,585. The name field in it
        // says the same refusal again when it comes again, and shows all of it in a low window: 15,179 / 5,625.
        [manifest[shared].imports.find((key) => manifest[key].name === 'PlaceEditor'), 15_255, 5_653],
        // The saved walk editor keeps language and theme available during corrections. It moves a point with the arrow keys
        // and with buttons, says what was done and keeps the focus through it. Measured 25,137 / 9,316.
        [walk, 25_263, 9_363],
        // Drawing, selecting and moving on the map. The tools say what a press did and how many a search found, and the focus
        // stays when a button goes: 35,086 / 12,194. The Trim button, for the dock and for a phone's top bar, and the names
        // the search finds it by: 36,790 / 12,795. The tool itself comes at the press (#105).
        [tools, 36_975, 12_920],
        // Terra Draw, for Freehand alone: 75,465 / 19,831.
        [ink, 75_569, 19_931],
    ]) {
        const size = sizes(manifest[entry].file);
        assert.ok(size.raw < raw && size.gzip < gzip, entry + ' ' + JSON.stringify(size));
    }
    for (const file of beforeAFileIsOpened().files) {
        for (const marker of ['draw-centre', 'trim-end', 'data-trip']) {
            assert.ok(!text(file).includes(marker), `${file} (loaded before a file is opened) has ${marker} in it`);
        }
    }
});

test('the trip view chunk stays at the size it was measured at, with room for ordinary work', () => {
    // The map host, the inspector, the graphs, the play row and the export dialog. The page's up-front JavaScript is small
    // because they are here, with retries for the map and the trip: 40,805 / 14,620.
    const { raw, gzip } = sizes(manifest[TRIP_VIEW].file);
    assert.ok(raw < room(40_805), `the trip view chunk is ${raw} bytes`);
    assert.ok(gzip < room(14_620), `the trip view chunk is ${gzip} bytes gzipped`);
    // The buttons that move the map with single presses come once the map is there: 1,702 / 922, and 1,575 / 619 of styles.
    // The row that tilts a 3D map has its own room, also in the editor on a phone: 1,798 / 671 of styles.
    const pad = 'resources/js/components/TripPad.vue';
    assert.ok(manifest[TRIP_VIEW].dynamicImports.includes(pad), 'the pad comes on demand');
    assert.ok(!withImports(TRIP_VIEW).has(manifest[pad].file), 'the trip view loads the pad up front');
    for (const [file, most, gzipped] of [
        [manifest[pad].file, 1_702, 922],
        [manifest[pad].css[0], 1_798, 671],
    ]) {
        const size = sizes(file);
        assert.ok(size.raw < room(most) && size.gzip < room(gzipped), `${file} ${JSON.stringify(size)}`);
    }
});

test('the phone and profile stylesheets are fetched with the page that needs them, at the size they were measured at', () => {
    // The rules below 920 px and those of the graphs come with the trip view (`trip-phone.css`, `trip-graphs.css`), and those
    // of the share page with that page (`shared-trip.css`), so that `app-*.css` does not carry them to every page (R49).
    for (const [key, most, gzipped] of [
        // 3,661 / 1,320.
        [TRIP_VIEW, 3_680, 1_327],
        // 352 / 241.
        ['resources/js/pages/SharedTrip.vue', 354, 243],
    ]) {
        const styles = manifest[key].css;
        assert.equal(styles?.length, 1, `${key} has one stylesheet of its own`);
        const { raw, gzip } = sizes(styles[0]);
        assert.ok(raw < most, `${styles[0]} is ${raw} bytes`);
        assert.ok(gzip < gzipped, `${styles[0]} is ${gzip} bytes gzipped`);
    }
});

test('MapLibre is in its shared chunk, the two map chunks and the two workers, and in no other file of the build', () => {
    // The live map's own chunk names MapLibre too: it is our code over the shared chunk.
    const allowed = new Set([...scriptsOf(manifest[MAP]), ...mapLibraryScripts(), manifest[LIVE].file]);
    assert.ok(
        allowed.size >= 5,
        "the two map chunks, MapLibre's chunk, MapLibre's worker and the contour worker are five files",
    );
    for (const entry of Object.values(manifest)) {
        for (const file of scriptsOf(entry)) {
            if (allowed.has(file)) continue;
            // The Terra Draw adapter checks the host version. It imports no copy of MapLibre.
            const script = text(file);
            const code =
                file === manifest['resources/js/map/freehand.ts'].file
                    ? script.replaceAll('isMapLibreAtLeast', '')
                    : script;
            assert.ok(!/maplibre/i.test(code), `${file} contains MapLibre and is not the map`);
        }
    }
});

/** The WebAssembly core's built file: the module is a file of its own, never inlined into a script. */
function coreFile() {
    const entry = manifest['resources/wasm/turlink_core.wasm'];
    assert.ok(
        entry,
        'the manifest has no entry for the WebAssembly core: run `npm run build` (it builds the core first)',
    );
    assert.match(entry.file, /^assets\/turlink_core-[\w-]+\.wasm$/, 'the core must be a hashed file of its own');
    return entry.file;
}

test('the reader is in the worker and the fallback, and not in the page the visitor loads first', () => {
    const files = gpxFiles();
    const core = basename(coreFile());
    // The reader is what asks for the module (`WebAssembly.compile`) at the address the build gave it.
    const reads = (file) => /WebAssembly\.compile/.test(text(file)) && text(file).includes(core);
    assert.ok(reads(files.worker), 'the worker does not read GPX with the core');
    // The fallback's loader and the module's address are two chunks it imports (the recorder of `/kart` imports the
    // same two, on demand): between them they compile the module at the address the build gave it.
    assert.deepEqual(
        manifest['resources/js/gpx/parse.ts'].imports
            .map((key) => manifest[key].file)
            .sort((a, b) => a.localeCompare(b)),
        [files.address, files.loader].sort((a, b) => a.localeCompare(b)),
    );
    assert.ok(/WebAssembly\.compile/.test(text(files.loader)), 'the fallback does not read GPX with the core');
    assert.ok(text(files.address).includes(core), 'the module address is not where the fallback looks for it');
    assert.ok(!/WebAssembly/.test(text(files.entry)), 'WebAssembly is in the entry chunk');
    assert.ok(!/WebAssembly/.test(text(files.page)), 'the reader must load on demand, not with the page');
    assert.ok(!text(files.page).includes(core) && !text(files.entry).includes(core), 'the page names the module');
});

test('/map loads no WebAssembly, MapLibre or kart3d up front, and asks for the reader and the map when they are needed', () => {
    const page = manifest[MAP_PAGE];
    assert.ok(page, 'the manifest has no entry for the map page');
    const files = withImports(MAP_PAGE);
    const core = basename(coreFile());
    // Nothing the page loads first names the module, compiles WebAssembly or holds a map (kart3d's viewer, MapLibre, the
    // PMTiles protocol or the contour code).
    for (const file of files) {
        const code = text(file);
        assert.ok(!code.includes(core), `${file} (loaded with /map) names the WebAssembly module`);
        // Nor the page's side of the module (`record/core.ts`): it comes with the module it speaks for.
        assert.ok(!code.includes('WebAssembly.'), `${file} (loaded with /map) starts WebAssembly`);
        assert.ok(!/maplibre|kart3d|pmtiles/i.test(code), `${file} (loaded with /map) holds a map`);
    }
    // The weather is fetched only where it is switched on and the map has stopped close enough: what asks our
    // server, and the chip, are in its chunk and in nothing the page loads first.
    const weather = manifest[WEATHER_CHIP];
    assert.ok(!files.has(weather.file), '/map loads the weather chip up front');
    for (const marker of ['/api/weather?', '/api/weather/rain?', 'map-weather-degrees']) {
        assert.ok(text(weather.file).includes(marker), `the weather's chunk does not hold ${marker}`);
        for (const file of files) assert.ok(!text(file).includes(marker), `${file} (loaded with /map) holds ${marker}`);
    }
    // The forecast box is fetched once the chip is about to be pressed: neither the page nor the chip brings it or its style.
    const box = manifest[WEATHER_BOX];
    const chipFiles = withImports(WEATHER_CHIP);
    assert.ok(!files.has(box.file) && !chipFiles.has(box.file), 'the forecast box is loaded before the press');
    for (const marker of ['map-weather-hours', 'map-weather-nowcast']) {
        assert.ok(text(box.file).includes(marker), `the box's chunk does not hold ${marker}`);
        for (const file of new Set([...files, ...chipFiles])) {
            assert.ok(!text(file).includes(marker), `${file} holds the forecast box`);
        }
    }
    for (const sheet of box.css) assert.ok(!stylesOf(WEATHER_CHIP).has(sheet), 'the chip loads the box style');
    // The danger warnings (R52) are fetched only where the site has them and the layer is on: nothing that asks, draws or
    // reads them is in what the page loads first, and neither the layer nor the page brings the sheet or its style.
    const warnings = manifest[WARNINGS_MAP];
    const sheet = manifest[WARNING_SHEET];
    for (const marker of ['/api/warnings', 'warnings-areas', 'map-warning-text']) {
        for (const file of files) assert.ok(!text(file).includes(marker), `${file} (loaded with /map) holds ${marker}`);
    }
    const layerFiles = withImports(WARNINGS_MAP);
    assert.ok(!files.has(warnings.file) && !files.has(sheet.file), '/map loads the warnings up front');
    assert.ok(!layerFiles.has(sheet.file), 'the layer brings the whole warning with it');
    // The chip and the forecast panel only show what the warnings' own code tells them: neither asks for a warning.
    for (const file of new Set([...chipFiles, ...withImports(WEATHER_BOX)])) {
        assert.ok(!text(file).includes('/api/warnings'), `${file} (the weather's) asks for warnings`);
    }
    assert.ok(
        [...layerFiles].some((file) => text(file).includes('/api/warnings')),
        'the layer asks for no warnings',
    );
    assert.ok(text(sheet.file).includes('map-warning-text'), "the sheet's chunk does not hold the sheet");
    assert.ok(sheet.css.length, 'the sheet has no style of its own');
    for (const style of sheet.css) assert.ok(!stylesOf(MAP_PAGE).has(style), '/map loads the sheet style');
    // The precipitation radar (R54) is fetched when it is switched on or the forecast panel opens.
    for (const marker of ['/api/radar', 'map-radar-key', 'radar.unseen_some']) {
        assert.ok(text(manifest[RADAR_MAP].file).includes(marker), `the radar's chunk does not hold ${marker}`);
        for (const file of files) assert.ok(!text(file).includes(marker), `${file} (loaded with /map) holds ${marker}`);
    }
    for (const style of manifest[RADAR_MAP].css)
        assert.ok(!stylesOf(MAP_PAGE).has(style), '/map loads the strip style');
    // None of the on-demand files is among them, and they are exactly what the page asks for with a dynamic import.
    const reader = gpxFiles();
    for (const file of [
        manifest[MAP].file,
        manifest[LIVE].file,
        mapLibraryFile(),
        reader.loader,
        reader.address,
        reader.worker,
        reader.parser,
        coreFile(),
    ]) {
        assert.ok(!files.has(file), `/map loads ${file} up front`);
    }
    // The trimmer ("Trim turen": its panel, the strip, the save and the map layers) is fetched when a trip is cut.
    // `record/trim.ts` is a chunk of its own, which saving a walk asks for too, to see whether it ends in a drive (R45).
    const trimmer = manifest['resources/js/components/map/TrimPanel.vue'];
    const trimCore = page.dynamicImports.find((key) => text(manifest[key].file).includes('tl_trim_start'));
    // The slider is one chunk for a saved trip and the editor's Trim tool.
    const strip = trimmer.imports.find((key) => text(manifest[key].file).includes('trim-handle'));
    const tool = 'resources/js/components/TrimTool.vue';
    assert.ok(strip && manifest[tool].imports.includes(strip), 'a saved trip and the editor must use the same slider');
    assert.ok(
        trimCore && manifest[strip].imports.includes(trimCore),
        'the page and the slider do not share record/trim.ts',
    );
    for (const { file } of [trimmer, manifest[strip], manifest[trimCore]])
        assert.ok(!files.has(file), `/map loads ${file} up front`);
    const layers = trimmer.imports.find((key) => text(manifest[key].file).includes('trip-trim-kept'));
    assert.ok(
        layers && withImports('resources/js/components/trip-editor/WalkCorrection.vue').has(manifest[layers].file),
        'both trim previews must use the same map layers',
    );
    assert.ok(text(trimmer.file).includes('map-trim-confirm'), "the trimmer's chunk does not hold its question");
    for (const marker of ['trip-trim-kept', 'tl_trim_start', 'trim-handle', 'map-trim-confirm']) {
        for (const file of files) assert.ok(!text(file).includes(marker), `${file} (loaded with /map) holds ${marker}`);
    }
    assert.deepEqual(
        [...page.dynamicImports].sort(alphabetical),
        [
            trimCore,
            'resources/js/components/map/TrimPanel.vue',
            LIVE,
            'resources/js/record/core.ts',
            'resources/js/record/corrections.ts',
            CORE_LOADER,
            CORE_ADDRESS,
            sheetKey(),
            friendsViewKey(),
            favouritesKey(),
            'resources/js/routes/follow-profile.ts',
            Object.keys(manifest).find((key) => manifest[key].name === 'PhotoButton'),
            'resources/js/trips/followed-link.ts',
            'resources/js/record/publication.ts',
            'resources/js/record/updates.ts',
            'resources/js/components/LiveWalks.vue',
            'resources/js/map/friends-overlay.ts',
            'resources/js/trips/live-friends.ts',
            WEATHER_CHIP,
            WEATHER_BOX,
            WARNINGS_MAP,
            WARNING_SHEET,
            RADAR_MAP,
            ROUTE_LAYER,
            ROUTES,
        ].sort(alphabetical),
        'the page names something else on demand',
    );
    assert.equal(page.assets, undefined, 'the page lists assets that it would preload');
    // The site, map screen, toast and post-walk summary, and the buttons that move the map, whose few rules the trip map asks
    // for too. No library rules before the map is asked for.
    const styles = new Set([...stylesOf('resources/js/app.ts'), ...stylesOf(MAP_PAGE)]);
    assert.deepEqual([...styles].map((file) => file.replace(/^assets\/|-[\w-]{8}\.css$/g, '')).sort(alphabetical), [
        'app',
        'Map',
        'MapPad',
        'toast',
        'WalkSummary',
    ]);
    for (const file of styles) {
        const css = text(file);
        // (The screen's own sheet restyles MapLibre's credits control by its class names, which is its rule, not the library's:
        // the library's sheet is the one that has `.maplibregl-map`.)
        assert.ok(!/\.maplibregl-map\b|\.kart3d-/.test(css), `${file} (loaded with /map) has map library rules in it`);
    }
});

test('the weather chip, the forecast panel and the radar stay small', () => {
    // What each brings beyond what is there before it: the chip beyond /kart's first load, the panel beyond the chip,
    // and the radar beyond the panel. Script raw and gzipped, then style.
    let had = new Set([...withImports('resources/js/app.ts'), ...withImports(MAP_PAGE)]);
    let styled = new Set([...stylesOf('resources/js/app.ts'), ...stylesOf(MAP_PAGE)]);
    const total = (files, size) => files.reduce((sum, file) => sum + sizes(file)[size], 0);
    for (const [key, script, gzipped, style, styleGzipped] of [
        // Check stored hidden zones before asking for a forecast. The chip says the warnings in its name, and when the
        // heaviest rain comes: 20,902 / 9,312 and 2,781 / 1,015.
        [WEATHER_CHIP, 21_007, 9_359, 2_795, 1_021],
        // The panel, its chart, and the motion in which it grows out of the chip. The chart is read with the arrow keys, and
        // the days say their warnings: 24,662 / 9,673 and 13,853 / 3,658.
        [WEATHER_BOX, 24_785, 9_721, 13_922, 3_676],
        // The radar's client, its film, its layer and its strip, which says the rain where the map's middle is: 19,407 / 8,206
        // and 6,118 / 1,920.
        [RADAR_MAP, 19_504, 8_247, 6_149, 1_930],
    ]) {
        const scripts = [...withImports(key)].filter((file) => !had.has(file));
        const styles = [...stylesOf(key)].filter((file) => !styled.has(file));
        const measured = [total(scripts, 'raw'), total(scripts, 'gzip'), total(styles, 'raw'), total(styles, 'gzip')];
        const pins = [script, gzipped, style, styleGzipped];
        assert.ok(
            measured.every((bytes, i) => bytes < pins[i]),
            `${key}: ${measured.join(', ')} bytes are over ${pins.join(', ')}`,
        );
        had = new Set([...had, ...scripts]);
        styled = new Set([...styled, ...styles]);
    }
});

test('the route views and the route client are a chunk of their own, which /map does not load to start', () => {
    const views = manifest[ROUTES];
    assert.ok(views?.isDynamicEntry, 'the route views have no chunk of their own');
    assert.match(text(views.file), /\/api\/routes/, 'the route client is not in the route views’ chunk');
    const layer = manifest[ROUTE_LAYER];
    assert.ok(layer?.isDynamicEntry, 'the route layer has no chunk of its own');
    assert.match(text(layer.file), /found-route/, 'the map cannot draw routes without the finder');
    assert.ok(!withImports(ROUTE_LAYER).has(views.file), 'the route layer loads the finder');
    for (const file of withImports(MAP_PAGE)) {
        assert.ok(!text(file).includes('/api/routes'), `${file} (loaded with /map) holds the route client`);
        assert.ok(!text(file).includes('found-route'), `${file} (loaded with /map) holds the route marks`);
    }
    const styles = new Set([...stylesOf('resources/js/app.ts'), ...stylesOf(MAP_PAGE)]);
    for (const file of styles) assert.ok(!text(file).includes('.route-'), `${file} has the route views’ rules`);
});

/** The text of a built file. */
const text = (file) => read(file).toString('utf8');

test('no GPX parser of kart3d is left in the build: the core is the only reader', () => {
    // kart3d's parser looks for <trkseg> elements by name; the core does that in WebAssembly, where the
    // word is data, not in a script. Not in the page, the worker, the fallback or the map chunk (the map
    // keeps kart3d's viewer, and a bundler that kept its parser too would carry it for nothing).
    // The parser names the element as a bare word (`case 'trkseg'`). The trip pages write a GPX document from the server's columns
    // (`trips/server-trip.ts`) so that the core, not a second reader, measures it, and that writer holds the tag in its angle
    // brackets: the pattern is a quote right before the name, which only the parser has.
    for (const entry of Object.values(manifest)) {
        for (const file of scriptsOf(entry)) {
            assert.ok(!/["'`]trkseg["'`]/.test(text(file)), `${file} still has kart3d's GPX parser in it`);
        }
    }
});

test('the WebAssembly core is a file of its own, and only the reader names it', () => {
    const core = basename(coreFile());
    const naming = Object.values(manifest)
        .flatMap((entry) => scriptsOf(entry))
        .filter((file) => text(file).includes(core));
    const { worker, address } = gpxFiles();
    const byName = (a, b) => a.localeCompare(b);
    assert.deepEqual(
        [...new Set(naming)].sort(byName),
        [address, worker].sort(byName),
        'only the worker and the module address (the fallback and the recorder of /map import it) name it',
    );
    // Nor is it in the lists the browser preloads: the page fetches it when a file is opened, not before.
    for (const key of ['resources/js/app.ts', 'resources/js/pages/Gpx.vue', MAP_PAGE]) {
        for (const file of withImports(key)) {
            assert.ok(!(manifest[key].assets ?? []).includes(coreFile()), `${key} lists the core among its assets`);
            assert.ok(!text(file).includes(core), `${file} (loaded with ${key}) names the core`);
        }
    }
    assert.ok(
        read(coreFile())
            .subarray(0, 4)
            .equals(Buffer.from([0, 0x61, 0x73, 0x6d])),
        'the file is not WebAssembly',
    );
});

test('the core stays at the size it was measured at, with room for ordinary work', () => {
    // Reading, editing with undo, GPS spikes, the GPX writer, trimming, smoothing and following a route, built for size
    // (`[profile.wasm]` in Cargo.toml) and without wasm-bindgen. 364,731 raw, 147,263 gzipped with Node 22, whose gzip is the
    // larger, and 121,713 with Brotli. A new dependency in the core is a decision.
    const file = coreFile();
    const brotli = brotliCompressSync(read(file), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    assert.ok(sizes(file).raw < room(364_731), `the core is ${sizes(file).raw} bytes`);
    assert.ok(sizes(file).gzip < room(147_263), `the core is ${sizes(file).gzip} bytes gzipped`);
    assert.ok(brotli < room(121_713), `the core is ${brotli} bytes with Brotli`);
});

test('the core has no imports and only the twenty-six exports the pages call', async () => {
    // `/rediger-kart` opens, edits, replays and exports a file. `/kart` has the ruler a saved walk is added up with
    // (`tl_distance`), the ascent and the smoothed heights (R36, R48), a walk's originals as a GPX file
    // (`tl_recorded_*`), following a route (`tl_follow_*`, R27), the finder's "Nearby" (`tl_distance_to_line`) and
    // trimming (`tl_trim_*`, R44).
    const module = await WebAssembly.compile(read(coreFile()));

    // No imports: the page needs no glue code (no wasm-bindgen), and nothing in the module can reach
    // the network, the DOM or the clock; the file it is given is all it knows.
    assert.deepEqual(WebAssembly.Module.imports(module), []);
    assert.deepEqual(
        WebAssembly.Module.exports(module)
            .map((item) => `${item.kind} ${item.name}`)
            .sort(),
        [
            'function tl_alloc',
            'function tl_answer',
            'function tl_ascent',
            'function tl_close',
            'function tl_distance',
            'function tl_distance_to_line',
            'function tl_edit',
            'function tl_edit_text',
            'function tl_export',
            'function tl_follow_closed',
            'function tl_follow_fix',
            'function tl_follow_goal',
            'function tl_follow_place',
            'function tl_follow_start',
            'function tl_follow_walked',
            'function tl_gesture',
            'function tl_open',
            'function tl_open_recorded',
            'function tl_output',
            'function tl_recorded_gpx',
            'function tl_recorded_output',
            'function tl_release_output',
            'function tl_replay',
            'function tl_smooth_heights',
            'function tl_trim_measure',
            'function tl_trim_start',
            'memory memory',
        ],
    );
});

/** The assets (workers, the module) of an entry and of every chunk it imports. */
function assetsOf(key, seen = new Set()) {
    const entry = manifest[key];
    assert.ok(entry, `the manifest has no entry ${key}`);
    if (seen.has(key)) return [];
    seen.add(key);
    return [...(entry.assets ?? []), ...(entry.imports ?? []).flatMap((imported) => assetsOf(imported, seen))];
}

/** The files a manifest entry loads with it: its own and, one level down at a time, every chunk it imports. */
function withImports(key, seen = new Set()) {
    const entry = manifest[key];
    assert.ok(entry, `the manifest has no entry ${key}`);
    seen.add(entry.file);
    for (const imported of entry.imports ?? []) if (!seen.has(manifest[imported]?.file)) withImports(imported, seen);
    return seen;
}

/** The JavaScript a visitor who only looks downloads: see the test below. */
function beforeAFileIsOpened() {
    const { worker, parser } = gpxFiles();
    // Both entries AND the shared chunks they import. (A budget over the two files alone would not notice code moving
    // into a shared chunk.) The service worker's registration code is a chunk of its own, loaded when the page is idle.
    const files = new Set([
        ...withImports('resources/js/app.ts'),
        ...withImports('resources/js/pages/Gpx.vue'),
        manifest['resources/js/gpx/offline-client.ts'].file,
    ]);
    // What it must not be: the map (its chunk and its two workers: a trip is not shown yet), the WebAssembly module (fetched
    // when a file is opened), the fallback reader, and the parsing worker's script (fetched at once, but a file of its own).
    const apart = [
        manifest[MAP].file,
        ...scriptsOf(manifest[MAP]),
        ...mapLibraryScripts(),
        manifest[LIVE].file,
        coreFile(),
        parser,
        worker,
    ];
    for (const file of apart) assert.ok(!files.has(file), `${file} is loaded before a file is opened`);
    const sum = (field) => [...files].reduce((total, file) => total + sizes(file)[field], 0);
    const brotli = [...files].reduce(
        (total, file) =>
            total + brotliCompressSync(read(file), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
        0,
    );
    return { files, raw: sum('raw'), gzip: sum('gzip'), brotli };
}

test('the JavaScript /gpx loads before a file is opened stays at what it was measured at, with room for ordinary work', () => {
    // The entry, the page, the chunks they share and the registration code of the service worker, and nothing of the map, the
    // WebAssembly module or the worker (`beforeAFileIsOpened` fails if one is among the files). The thirteen files include draft recovery
    // and the names of the updated map chunks. Measured 362,554 raw, 128,726 gzipped on GitHub's runner and 112,768 with
    // Brotli (361,202 / 128,077 / 112,448 before).
    const { files, raw, gzip, brotli } = beforeAFileIsOpened();
    for (const name of ['ProjectMenu', 'storage-db', 'WalkImport', 'RouteLibrary']) {
        const chunk = Object.values(manifest).find((m) => m.name === name && m.file.endsWith('.js'));
        assert.ok(chunk?.isDynamicEntry && !files.has(chunk.file), name + ' must load on demand');
    }
    const named = [...files].map((file) => file.replace(/^assets\/|-[\w-]{8}\.js$/g, ''));
    assert.deepEqual(
        named.sort((a, b) => a.localeCompare(b)),
        [
            // The editor now shares the whole Help dialog with the map, including its two legal links.
            'AboutDialog',
            'account-plan',
            'app',
            'AppDialog',
            // The brand, in-place language links and theme switch share a chunk.
            'BrandMark',
            'Gpx',
            'KeepConfirm',
            'offline-client',
            // The shared viewer, parser and loader still travel as a single script.
            'parser',
            'problems',
            // The two editor headers share the publish button. The route library still loads on demand.
            'PublishRoute',
            'rolldown-runtime',
            // A sentence that eases in and out (R43), shared by the forms of every page.
            'SaidLine',
        ],
        `expected the entry, the page, the chunks it shares with the account pages and with /map, and the registration code, got ${[...files].join(', ')}`,
    );
    // AboutDialog includes LegalLinks. Only the existing dialog and icon code are imported. The linked pages
    // still load only when followed. Measured with landscape Help and the FAQ link at 1,571 bytes, 814 gzipped.
    const links = Object.values(manifest).find((entry) => entry.name === 'AboutDialog');
    assert.ok(links && files.has(links.file));
    assert.deepEqual(
        links.imports.map((key) => manifest[key].name),
        ['app', 'AppDialog', 'BrandMark'],
    );
    assert.deepEqual([...(links.assets ?? []), ...(links.css ?? []), ...(links.dynamicImports ?? [])], []);
    assert.doesNotMatch(text(links.file), /\/\//);
    assert.ok(
        sizes(links.file).raw < room(1_571) && sizes(links.file).gzip < room(814),
        JSON.stringify(sizes(links.file)),
    );
    assert.ok(raw < room(362_554), `the JavaScript before a file is opened is ${raw} bytes`);
    assert.ok(gzip < room(128_726), `the JavaScript before a file is opened is ${gzip} bytes gzipped`);
    assert.ok(brotli < room(112_768), `the JavaScript before a file is opened is ${brotli} bytes with Brotli`);
});

/** The size of a set of built files in the three forms a visitor may be sent: raw, gzip (level 9), Brotli (quality 11). */
function weigh(files) {
    const total = { raw: 0, gzip: 0, brotli: 0 };
    for (const file of files) {
        total.raw += sizes(file).raw;
        total.gzip += sizes(file).gzip;
        total.brotli += brotliCompressSync(read(file), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    }
    return total;
}

test('the stylesheet /gpx and the account pages load up front stays at what it was measured at, with room for ordinary work', () => {
    // `app-*.css` is the one stylesheet of the site's Vue pages: the tokens, the base, the studio, the share sheet and the
    // account screens, with the Tailwind utilities the components use. The map's stylesheet (`map-*.css`) is not here: it is
    // fetched with the map, and has its own budget below. The shared header accommodates enlarged text and both
    // reading controls alongside the route actions. Measured 47,407 / 11,811 / 10,395.
    const upfront = new Set([...stylesOf('resources/js/app.ts'), ...stylesOf('resources/js/pages/Gpx.vue')]);
    assert.deepEqual(
        [...upfront].map((file) => file.replace(/^assets\/|-[\w-]{8}\.css$/g, '')),
        ['app'],
        `expected one stylesheet, got ${[...upfront].join(', ')}`,
    );
    const { raw, gzip, brotli } = weigh(upfront);
    assert.ok(raw < room(47_407), `the stylesheet is ${raw} bytes`);
    assert.ok(gzip < room(11_811), `the stylesheet is ${gzip} bytes gzipped`);
    assert.ok(brotli < room(10_395), `the stylesheet is ${brotli} bytes with Brotli`);
});

test('the JavaScript of the profile page stays at what it was measured at, with room for ordinary work', () => {
    // The entry the pages share, the page's own chunk, the list of passkeys and what signs in with one, the settings that save
    // themselves and the language links. It loads no trip view, no map, no reader and nothing of the /rediger-kart page
    // (`apart` below): The request badge and its loader are shared with the map. The private socket loads after the
    // profile mounts. Measured 358,333 / 127,520 / 111,929 using the larger gzip from Node 22.
    const files = new Set([
        ...withImports('resources/js/app.ts'),
        ...withImports('resources/js/pages/account/Profile.vue'),
    ]);
    const apart = [
        manifest[MAP].file,
        manifest[LIVE].file,
        manifest[TRIP_VIEW].file,
        manifest[MAP_PAGE].file,
        manifest['resources/js/account/friend-requests.ts'].file,
        manifest['resources/js/record/updates.ts'].file,
        coreFile(),
        gpxFiles().page,
    ];
    for (const file of apart) assert.ok(!files.has(file), `${file} is loaded by the profile page`);
    const { raw, gzip, brotli } = weigh(files);
    assert.ok(raw < room(358_333), `the profile page's JavaScript is ${raw} bytes`);
    assert.ok(gzip < room(127_520), `the profile page's JavaScript is ${gzip} bytes gzipped`);
    assert.ok(brotli < room(111_929), `the profile page's JavaScript is ${brotli} bytes with Brotli`);
});

test('the profile and map link to /stats without loading its ridge, month reader or styles', () => {
    const stats = manifest[STATS_PAGE];
    assert.ok(
        stats?.isDynamicEntry && manifest['resources/js/app.ts'].dynamicImports.includes(STATS_PAGE),
        '/stats must load on demand',
    );
    assert.match(text(stats.file), /stats-ridge/);
    assert.match(text(stats.file), /\/account\/stats\/months\//);
    assert.equal(stats.css?.length, 1, 'the calendar has one stylesheet of its own');
    assert.match(text(stats.css[0]), /\.stats-body/);

    for (const page of ['resources/js/app.ts', 'resources/js/pages/account/Profile.vue', MAP_PAGE]) {
        for (const file of withImports(page)) {
            assert.doesNotMatch(
                text(file),
                /stats-ridge|\/account\/stats\/months\//,
                `${page} loads the calendar in ${file}`,
            );
        }
        for (const file of stylesOf(page)) {
            assert.doesNotMatch(text(file), /\.stats-body/, `${page} loads the calendar styles in ${file}`);
        }
    }
});

test('the scripts and styles of /stats stay at their measured sizes, with room for ordinary work', () => {
    // The calendar and ridge alone measure 19,343 / 7,307 / 6,657 bytes of JavaScript and 6,123 / 1,886 / 1,598 of CSS.
    // The shared header keeps the language and theme controls visible on a narrow screen. Including the shared files,
    // the first visit with shared retry styles loads 335,409 / 118,260 / 103,793 of script and 55,775 / 14,587 / 12,723 of style.
    const script = weigh(new Set([...withImports('resources/js/app.ts'), ...withImports(STATS_PAGE)]));
    const style = weigh(new Set([...stylesOf('resources/js/app.ts'), ...stylesOf(STATS_PAGE)]));
    assert.ok(script.raw < room(335_409), `/stats loads ${script.raw} bytes of JavaScript`);
    assert.ok(script.gzip < room(118_260), `/stats loads ${script.gzip} bytes of JavaScript gzipped`);
    assert.ok(script.brotli < room(103_793), `/stats loads ${script.brotli} bytes of JavaScript with Brotli`);
    assert.ok(style.raw < room(55_775), `/stats loads ${style.raw} bytes of CSS`);
    assert.ok(style.gzip < room(14_587), `/stats loads ${style.gzip} bytes of CSS gzipped`);
    assert.ok(style.brotli < room(12_723), `/stats loads ${style.brotli} bytes of CSS with Brotli`);
});

test('the JavaScript of the friends page stays at what it was measured at, with room for ordinary work', () => {
    // The entry, the page's own chunk, the friends view with its model and its dialogs, and the account's client. Like the
    // profile page it uses the shared header with both reading controls and loads no map, trip view, reader or share
    // sheet. The shared account client also guards photo uploads on retry and small route drawings can show
    // a single position. Measured 387,286 / 137,475 / 121,177.
    const files = new Set([
        ...withImports('resources/js/app.ts'),
        ...withImports('resources/js/pages/account/Friends.vue'),
    ]);
    const apart = [
        manifest[MAP].file,
        manifest[LIVE].file,
        manifest[TRIP_VIEW].file,
        manifest[MAP_PAGE].file,
        coreFile(),
        gpxFiles().page,
        manifest[sheetKey()].file,
    ];
    for (const file of apart) assert.ok(!files.has(file), `${file} is loaded by the friends page`);
    const { raw, gzip, brotli } = weigh(files);
    // Nor the live protocol, not even before an Inertia history viewer is confirmed.
    assert.ok(!files.has(manifest['resources/js/record/publication.ts'].file), 'Friends loads live consent up front');
    assert.ok(!files.has(manifest['resources/js/record/updates.ts'].file), 'Friends loads the socket up front');
    // The invitation travels with the friends view, so that its button needs no second download.
    assert.ok(
        [...files].some((file) => text(file).includes('friends-invite-preview')),
        'the Friends page lacks the bundled invitation',
    );
    assert.ok(raw < room(387_286), `the friends page's JavaScript is ${raw} bytes`);
    assert.ok(gzip < room(137_475), `the friends page's JavaScript is ${gzip} bytes gzipped`);
    assert.ok(brotli < room(121_177), `the friends page's JavaScript is ${brotli} bytes with Brotli`);
});

test('pages without draft forms do not load dialog drafts with AppDialog', () => {
    const drafts = Object.values(manifest).find((entry) => entry.name === 'dialog-draft');
    assert.ok(drafts, 'the draft helper should stay separate from shared controls');
    for (const entry of [
        'resources/js/app.ts',
        'resources/js/pages/Gpx.vue',
        'resources/js/pages/SharedTrip.vue',
        'resources/js/pages/Trip.vue',
    ]) {
        assert.ok(!withImports(entry).has(drafts.file), entry + ' loads dialog drafts up front');
    }
});

test('only the map and the owner can load the share sheet, both on demand', () => {
    const key = sheetKey();
    const sheet = manifest[key];
    const loadedBy = Object.entries(manifest)
        .filter(([, entry]) => entry.dynamicImports?.includes(key))
        .map(([name]) => name);
    assert.deepEqual(loadedBy.sort(alphabetical), [MAP_PAGE, 'resources/js/pages/Trip.vue']);
    assert.ok(
        !Object.values(manifest).some((entry) => entry.imports?.includes(key)),
        'a file imports the sheet up front',
    );
    for (const entry of ['resources/js/app.ts', MAP_PAGE, 'resources/js/pages/Trip.vue']) {
        for (const file of withImports(entry)) {
            assert.ok(!text(file).includes('share-make'), file + ' holds the share form');
        }
    }
    assert.ok(text(sheet.file).includes('share-make'), 'the sheet chunk lacks its form');
});

test('the JavaScript and the stylesheets /map loads up front stay at what they were measured at, with room for ordinary work', () => {
    // The whole screen but the map: the entry, the page (the recorder, the sync, the zones, the store, the account discovery
    // and the components of the screen) and the helpers they share. The map (MapLibre, the contour code) is fetched when the
    // page has mounted and the module when it is needed: neither is among these files (the test above). What a followed route
    // shows comes with the page, because it must work offline from the press of Follow. This includes the repairs for
    // slow clocks, guest walks and hidden zones, the shared language and theme controls and the profile's request badge.
    // The followed route distinguishes local files from uploaded walks. Its photo button and the gallery load
    // only on demand. Measured 626,010 / 219,226 / 191,510.
    const files = withImports(MAP_PAGE);
    // The controls and model are both on demand. The trip picker may need the list reader alone.
    assert.ok(!files.has(manifest['resources/js/record/publication.ts'].file), '/map loads live consent for a guest');
    assert.ok(!files.has(manifest['resources/js/record/updates.ts'].file), '/map loads the socket for a guest');
    for (const key of [
        'resources/js/components/LiveWalks.vue',
        'resources/js/map/friends-overlay.ts',
        'resources/js/trips/live-friends.ts',
    ]) {
        assert.ok(!files.has(manifest[key].file), key + ' loads before a viewer is confirmed');
    }
    assert.ok(!files.has(manifest[friendsViewKey()].file), '/map loads the friends panel up front');
    assert.ok(!files.has(manifest[friendListKey()].file), '/map loads the friend list reader up front');
    // Only a walk along the route of a link asks whether that link still reads.
    assert.ok(!files.has(manifest[shareWatchKey()].file), '/map loads the questions about a followed link up front');
    for (const file of files) assert.ok(!text(file).includes('request_sent'), '/map loads the friends model up front');
    assert.ok(text(manifest[friendsViewKey()].file).includes('request_sent'), 'the lazy panel lacks its model');
    const { raw, gzip, brotli } = weigh(files);
    assert.ok(raw < room(626_010), `/map's JavaScript is ${raw} bytes`);
    assert.ok(gzip < room(219_226), `/map's JavaScript is ${gzip} bytes gzipped`);
    assert.ok(brotli < room(191_510), `/map's JavaScript is ${brotli} bytes with Brotli`);

    const styles = weigh(new Set([...stylesOf('resources/js/app.ts'), ...stylesOf(MAP_PAGE)]));
    // The site's stylesheet, which has the share sheet's rules because the trip page shares them, and the screen's own:
    // language, theme and route attribution fit beside the map controls. Short screens use a two-column menu.
    // With the buttons that move the map, what forced colours need, and bars and sheets that grow with the reader's letters,
    // measured 114,263 / 26,755 / 23,434.
    assert.ok(styles.raw < room(114_263), `/map's stylesheets are ${styles.raw} bytes`);
    assert.ok(styles.gzip < room(26_755), `/map's stylesheets are ${styles.gzip} bytes gzipped`);
    assert.ok(styles.brotli < room(23_434), `/map's stylesheets are ${styles.brotli} bytes with Brotli`);
});

test('trip and contributor pages load no map, WebAssembly, worker or trip view up front and stay within their budgets', () => {
    // The page of an account's own trip and the page of a share code show a trip with the tool's trip view, read-only. What they
    // carry up front is the entry, the page, the bar, the viewer with its loader (shared with `/rediger-kart`) and the
    // language links; the trip view (the map host, the inspector and the graphs), the map, the module and the parsing
    // worker are fetched once there is a trip to show (the test of the trip view above says which pages may ask for
    // it).
    const forbidden = [
        manifest[MAP].file,
        ...scriptsOf(manifest[MAP]),
        ...mapLibraryScripts(),
        manifest[LIVE].file,
        manifest[TRIP_VIEW].file,
        manifest[MAP_PAGE].file,
        coreFile(),
        gpxFiles().parser,
        gpxFiles().worker,
    ];
    // Every page has what moves the focus: the way past the header, and to the title of the next page (`app.ts`, `focus.ts`).
    const budgets = {
        // The shared account client rechecks hidden zones when retrying a photo upload. The gallery waits
        // for a press. Measured 387,221 / 140,011 / 123,238.
        'resources/js/pages/Trip.vue': { raw: 389_158, gzip: 140_712, brotli: 123_855 },
        // The shared link can retry a lost view or story, and the keyboard goes on from what came. Nearly all that it has grown
        // by is in what every page shares. Measured 337,709 / 120,834 / 105,665.
        'resources/js/pages/SharedTrip.vue': { raw: 339_397, gzip: 121_438, brotli: 106_193 },
        // The contributor table needs only the small SVG drawings. Account requests load on demand: 334,020 / 118,396 / 103,651.
        'resources/js/pages/RouteAuthor.vue': { raw: 335_690, gzip: 118_988, brotli: 104_169 },
        // A walk shared live. The friendship controls, the password form and the map are on demand: 336,803 / 119,771 / 104,915.
        'resources/js/pages/PublicWalk.vue': { raw: 338_487, gzip: 120_370, brotli: 105_440 },
    };
    for (const [page, budget] of Object.entries(budgets)) {
        const files = new Set([...withImports('resources/js/app.ts'), ...withImports(page)]);
        for (const file of forbidden) assert.ok(!files.has(file), `${page} loads ${file} up front`);
        assert.ok(!files.has(manifest[friendsViewKey()].file), 'the trip picker loads the relationship controls');
        for (const file of files) {
            const code = text(file);
            assert.ok(!/maplibre|kart3d|pmtiles/i.test(code), `${file} (loaded with ${page}) holds a map`);
            assert.ok(!code.includes('draw-centre'), `${file} (loaded with ${page}) holds the editing tools`);
        }
        const { raw, gzip, brotli } = weigh(files);
        assert.ok(raw < budget.raw, `${page}'s JavaScript is ${raw} bytes`);
        assert.ok(gzip < budget.gzip, `${page}'s JavaScript is ${gzip} bytes gzipped`);
        assert.ok(brotli < budget.brotli, `${page}'s JavaScript is ${brotli} bytes with Brotli`);
    }
    // Only the owner's page has the share sheet: a visitor with a code never fetches its code.
    const sheet = Object.entries(manifest).find(([key]) => key.includes('ShareSheet'));
    assert.ok(sheet, 'the share sheet is not a chunk');
    assert.ok(
        !withImports('resources/js/pages/SharedTrip.vue').has(sheet[1].file),
        'the page of a code loads the share sheet',
    );
});

test('the parsing worker stays small', () => {
    const { worker } = gpxFiles();

    // The worker passes an optional time column to the editor for matching photos. Measured 6,590 / 2,596.
    // The WebAssembly module still waits for the first file, and the EXIF reader for the first photo.
    assert.ok(sizes(worker).raw < room(6_590), `the worker is ${sizes(worker).raw} bytes`);
    assert.ok(sizes(worker).gzip < room(2_596), `the worker is ${sizes(worker).gzip} bytes gzipped`);
});

test('the gallery waits for a press and EXIF waits for the first photo, including offline installation', () => {
    const gallery = 'resources/js/route-photos/RoutePhotos.vue';
    const exif = manifest[gallery].dynamicImports.find((key) => key.includes('/exifr/'));
    assert.ok(exif, 'load the metadata reader only after a file is chosen');
    for (const key of [gallery, exif]) {
        assert.ok(manifest[key].isDynamicEntry);
        assert.ok(!Object.values(manifest).some((entry) => entry.imports?.includes(key)), key + ' has a static import');
        assert.ok(!text(WORKER).includes(manifest[key].file), key + ' is in the offline install');
    }
});

test('the map chunk is the one big file, and its size is on record', () => {
    // Fetched only when a map is shown. MapLibre, kart3d's viewer and the contour plugin are in the chunk the two maps share:
    // 1,108,308 / 300,057. With it come MapLibre's worker (506,836 / 144,194), the contours' worker (68,612 / 16,287) and the
    // stylesheet (91,278 / 14,202). These limits and that of the trip map as a whole have 9 to 26 % of room. Each file has a
    // limit of its own, so that a new library is a decision and a small one in a worker is not hidden by the room the big one has.
    const map = manifest[MAP];
    const [chunk] = scriptsOf(map);
    const [library, ...workers] = mapLibraryScripts();
    assert.ok(
        sizes(chunk).raw + sizes(library).raw < 1_400_000,
        `the trip map is ${sizes(chunk).raw + sizes(library).raw} bytes`,
    );
    assert.ok(
        sizes(chunk).gzip + sizes(library).gzip < 400_000,
        `the trip map is ${sizes(chunk).gzip + sizes(library).gzip} bytes gzipped`,
    );
    assert.ok(sizes(library).raw < 1_208_600, `the shared map chunk is ${sizes(library).raw} bytes`);
    assert.ok(sizes(library).gzip < 338_000, `the shared map chunk is ${sizes(library).gzip} bytes gzipped`);
    // The badges are shared by the picker, the preview of a drag and the map, and are not in the page's first load.
    const badges = manifest[map.imports.find((key) => manifest[key].name === 'place-icons')].file;
    assert.ok(!beforeAFileIsOpened().files.has(badges), 'the initial GPX page loads the map icons');
    // 1,865 bytes, and 1,073 gzipped with Node 22, whose gzip is the larger.
    assert.ok(sizes(badges).raw < room(1_865) && sizes(badges).gzip < room(1_073), JSON.stringify(sizes(badges)));
    // The trip map's own code. A map that is only read skips the drawing layers: 52,482 / 17,066.
    assert.ok(sizes(chunk).raw < room(52_482), `the trip map chunk is ${sizes(chunk).raw} bytes`);
    assert.ok(sizes(chunk).gzip < room(17_066), `the trip map chunk is ${sizes(chunk).gzip} bytes gzipped`);
    const live = manifest[LIVE].file;
    // The walk, the position, the zones, the person's trips, the heatmap, a followed route, the fits and the 3D switch:
    // 29,598 / 12,181 with the imagery check and recovery after a lost connection.
    assert.ok(sizes(live).raw < room(29_598), `the live map chunk is ${sizes(live).raw} bytes`);
    assert.ok(sizes(live).gzip < room(12_181), `the live map chunk is ${sizes(live).gzip} bytes gzipped`);
    assert.equal(workers.length, 2, "two worker scripts: MapLibre's and the contours'");
    const maplibre = workers.find((file) => /maplibre-gl-worker/.test(file));
    const contours = workers.find((file) => /add-protocol-worker/.test(file));
    assert.ok(maplibre && contours, `the workers are MapLibre's and the contours', not ${workers.join(', ')}`);
    assert.ok(sizes(maplibre).raw < 600_000, `MapLibre's worker is ${sizes(maplibre).raw} bytes`);
    assert.ok(sizes(maplibre).gzip < 172_000, `MapLibre's worker is ${sizes(maplibre).gzip} bytes gzipped`);
    assert.ok(sizes(contours).raw < 78_000, `the contour worker is ${sizes(contours).raw} bytes`);
    assert.ok(sizes(contours).gzip < 19_000, `the contour worker is ${sizes(contours).gzip} bytes gzipped`);
    const styles = manifest[Object.keys(manifest).find((key) => manifest[key].file === library)].css;
    for (const css of styles) assert.ok(sizes(css).raw < 100_000, `${css} is ${sizes(css).raw} bytes`);
    for (const css of styles) assert.ok(sizes(css).gzip < 15_500, `${css} is ${sizes(css).gzip} bytes gzipped`);
});

// ---------------------------------------------------------------------------------------------
// Installable and offline: the service worker is a file of its own, and the page carries almost nothing of it.

/** The worker, built by `npm run build:sw` after Vite's build (one file with an unchanging name, so not in the manifest). */
const WORKER = 'gpx-sw.js';

test('the worker is built, is not a chunk of the page, and nothing in the page names it', () => {
    assert.ok(
        existsSync(join(BUILD, WORKER)),
        `${BUILD}/${WORKER} is missing: run \`npm run build\` (it ends with build:sw)`,
    );
    assert.ok(
        !Object.values(manifest).some((entry) => entry.file === WORKER),
        'the worker is a chunk of the front end',
    );
    // Only the registration code, which is loaded when the page is idle, names the worker's address.
    const client = manifest['resources/js/gpx/offline-client.ts'];
    assert.ok(client, 'the registration code is not a chunk of its own');
    assert.equal(client.isDynamicEntry, true, 'the registration code must load on demand');
    for (const key of ['resources/js/app.ts', 'resources/js/pages/Gpx.vue']) {
        for (const file of withImports(key)) {
            assert.ok(!text(file).includes('gpx-sw.js'), `${file} (loaded with ${key}) names the worker's address`);
            assert.ok(!/serviceWorker\.register|\.register\(/.test(text(file)), `${file} registers a worker up front`);
        }
        assert.ok(!withImports(key).has(client.file), `${key} loads the registration code up front`);
    }
    assert.ok(/gpx-sw\.js/.test(text(client.file)), 'the registration code does not name the worker');
});

test('the registration code is small and the page that waits for it is little bigger for it', () => {
    // The tool has two addresses, and this code registers the worker for both: the new one, and the old one for a copy
    // installed there, or asks what was left at it to update. 2,158 / 1,011 (1,833 / 866 before), and a tenth of room.
    const client = manifest['resources/js/gpx/offline-client.ts'].file;
    assert.ok(sizes(client).raw < room(2_158), `the registration code is ${sizes(client).raw} bytes`);
    assert.ok(sizes(client).gzip < room(1_011), `the registration code is ${sizes(client).gzip} bytes gzipped`);
});

test('the worker is one small file, with no map, no parser and no other host in it', () => {
    // The worker lists the three local flags so the language menu also works offline. The browser checks this file on
    // every visit. The editor includes its photo button offline. The gallery and EXIF reader need a connection
    // and stay out of the install. The worker serves the tool at its new address and, for the copies installed there, at
    // its old one: measured 14,800 / 5,807 (14,546 / 5,718 before).
    // What needs the network anyway is not on its list: a walk's actions and story, the route library and the calendar.
    assert.doesNotMatch(text(WORKER), /WalkActions-|TripStory-|RouteLibrary-|PreviewMap-|Stats-|GpxSatellite-/);
    assert.ok(sizes(WORKER).raw < room(14_800), `the worker is ${sizes(WORKER).raw} bytes`);
    assert.ok(sizes(WORKER).gzip < room(5_807), `the worker is ${sizes(WORKER).gzip} bytes gzipped`);
    const script = text(WORKER);
    // The names of the files it keeps are in it (the map's chunk and workers); the code of the map is not.
    const code = script.replace(/\/build\/assets\/[\w.@-]+/g, '');
    assert.ok(!/maplibre|kart3d|trkseg|WebAssembly/i.test(code), 'the worker carries code that is not its own');
    assert.deepEqual(code.match(/https?:\/\/[^\s"'`)]+/g) ?? [], [], 'the worker names another host');
});

test('the worker keeps the build it came with: the same entry, every file there, none from the error page', () => {
    const script = text(WORKER);
    const entry = manifest['resources/js/app.ts'].file;
    assert.ok(
        script.includes(`/build/${entry}`) || script.includes(entry),
        `the worker does not know the entry ${entry}`,
    );
    const kept = [...script.matchAll(/\/build\/assets\/[\w.@-]+\.(?:js|css|wasm|svg)/g)].map((match) => match[0]);
    assert.ok(kept.length >= 10, `the worker keeps ${kept.length} built files: expected the build's own`);
    for (const address of new Set(kept)) {
        assert.ok(existsSync(join('public', address)), `the worker keeps ${address}, which the build did not write`);
    }
    // The menu can open for the first time offline, before the browser has requested any other language's flag.
    for (const flag of ['no', 'gb', 'es']) {
        const file = manifest[`resources/css/flags/${flag}.svg`].file;
        assert.ok(kept.includes(`/build/${file}`), `the worker does not keep ${file}`);
    }
    // The wasm module is among them: offline, the first trip needs it.
    assert.ok(
        kept.some((address) => address.endsWith('.wasm')),
        'the worker does not keep the WebAssembly module',
    );
    // The map's chunk and both its workers, or the map would be a blank box offline; and the trip view, or no trip would open.
    // (MapLibre's own chunk is among them: the trip map imports it. The live map of `/kart` is not kept: that page is
    // not offline.)
    for (const file of [manifest[MAP].file, ...mapLibraryScripts(), manifest[TRIP_VIEW].file]) {
        assert.ok(script.includes(`/build/${file}`), `the worker does not keep ${file}`);
    }
    assert.ok(
        !script.includes(`/build/${manifest['resources/js/pages/Error.vue']?.file}`),
        'the worker keeps the error page',
    );
});

test('the dashboard and the users table of /admin stay at what they were measured at, with room for ordinary work', () => {
    // The panel's pages are found through `admin-pages.ts`, so the entry every page loads names that one module and none of
    // them: a new page of the panel adds nothing to the public and account pages. One account's page and the form that makes
    // one are fetched when opened and not pinned.
    const entry = read(manifest['resources/js/app.ts'].file).toString('utf8');
    assert.ok(!entry.includes('pages/admin/'), 'the entry names the pages of the panel one by one');
    const budgets = {
        // With the switch that opens and closes registration: 338,987 / 121,907 / 106,980.
        Dashboard: { raw: room(338_987), gzip: room(121_907), brotli: room(106_980) },
        // With row menus and the common language and theme controls in the header. Measured 351,085 / 126,989 / 111,344.
        Users: { raw: room(351_085), gzip: room(126_989), brotli: room(111_344) },
    };
    for (const [name, budget] of Object.entries(budgets)) {
        const files = new Set([
            ...withImports('resources/js/app.ts'),
            ...withImports('resources/js/admin-pages.ts'),
            ...withImports(`resources/js/pages/admin/${name}.vue`),
        ]);
        for (const file of [
            manifest[MAP].file,
            manifest[LIVE].file,
            manifest[TRIP_VIEW].file,
            manifest[STATS_PAGE].file,
            manifest['resources/js/components/GpxSatellite.vue'].file,
            coreFile(),
        ]) {
            assert.ok(!files.has(file), `${file} is loaded by /admin's ${name}`);
        }
        const script = weigh(files);
        for (const [field, limit] of Object.entries(budget)) {
            assert.ok(script[field] < limit, `/admin's ${name} has ${script[field]} bytes of JavaScript (${field})`);
        }
    }
    const styles = manifest['resources/js/pages/admin/Confirm.vue'].css;
    assert.equal(styles.length, 1, 'the panel has one stylesheet of its own');
    const style = weigh(styles);
    // The panel's own stylesheet, beside `app-*.css`. With names over the search fields, buttons that rest without losing the
    // focus, and a list that scrolls clear of the bar over it: 8,434 / 2,244 / 1,918.
    assert.ok(style.raw < room(8_434), `the panel's stylesheet is ${style.raw} bytes`);
    assert.ok(style.gzip < room(2_244), `the panel's stylesheet is ${style.gzip} bytes gzipped`);
    assert.ok(style.brotli < room(1_918), `the panel's stylesheet is ${style.brotli} bytes with Brotli`);
});
