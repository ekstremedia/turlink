// Exporting the corrected trip: the file's name, the download made in the browser and given back, and the file itself
// (read again by the REAL core: the same totals, segments, waypoints and sensors), with no request made on the way.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    REVOKE_AFTER_MS,
    createExporter,
    download,
    exportFileName,
    type DownloadDeps,
} from '../../resources/js/gpx/export';
import { geojson } from '../../resources/js/gpx/geojson';
import { MAX_FILE_BYTES } from '../../resources/js/gpx/problems';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n, type Messages } from '../../resources/js/i18n';
import nb from '../../lang/nb.json';
import { bytesOf, coreParser, fixtureText, fixtureTrack, read, trackFromGpx, trackOf } from './support';

afterEach(() => void vi.restoreAllMocks());

describe('the name of the file', () => {
    it.each([
        ['loop.gpx', 'loop-turlink.gpx'],
        ['Fjelltur til Besseggen.GPX', 'Fjelltur til Besseggen-turlink.gpx'],
        ['trip', 'trip-turlink.gpx'],
        ['a.b.c.gpx', 'a.b.c-turlink.gpx'],
        // A file TurLink wrote is not given a second suffix.
        ['loop-turlink.gpx', 'loop-turlink.gpx'],
        ['Loop-TurLink.gpx', 'Loop-turlink.gpx'],
        // What no file name may hold.
        ['a/b\\c:d*e?f"g<h>i|j.gpx', 'a_b_c_d_e_f_g_h_i_j-turlink.gpx'],
        ['tab\there\u0000.gpx', 'tab_here_-turlink.gpx'],
        // Nothing left of it, or a name that is a directory.
        ['', 'trip-turlink.gpx'],
        ['.gpx', 'trip-turlink.gpx'],
        ['...', 'trip-turlink.gpx'],
        ['..gpx', 'trip-turlink.gpx'],
        ['  ', 'trip-turlink.gpx'],
        // Windows refuses a name that ends in a dot or a space.
        ['trip .gpx', 'trip-turlink.gpx'],
        ['Bjørnstad ☀.gpx', 'Bjørnstad ☀-turlink.gpx'],
    ])('%j is %j', (name, expected) => {
        expect(exportFileName(name)).toBe(expected);
    });

    it('cuts a very long name, by characters and not in the middle of one', () => {
        const name = exportFileName(`${'ø'.repeat(300)}.gpx`);
        expect(Array.from(name)).toHaveLength(120 + '-turlink.gpx'.length);
        expect(name.startsWith('ø'.repeat(120))).toBe(true);
    });

    it('keeps emoji and the extension intact within the file system byte limit', () => {
        for (const format of ['gpx', 'geojson'] as const) {
            const name = exportFileName('🌄'.repeat(120), format);
            expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255);
            expect(name).toMatch(/^🌄+-turlink\.(?:gpx|geojson)$/u);
        }
    });
});

/** The browser's part of a download, recorded. */
function fakeBrowser() {
    const click = vi.fn();
    const anchor = { href: '', download: '', rel: '', click } as unknown as HTMLAnchorElement;
    const timers: Array<() => void> = [];
    const blobs: Blob[] = [];
    const deps: DownloadDeps = {
        createObjectURL: vi.fn((blob: Blob) => {
            blobs.push(blob);
            return `blob:test/${blobs.length}`;
        }),
        revokeObjectURL: vi.fn(),
        createAnchor: () => anchor,
        later: (callback, ms) => {
            expect(ms).toBe(REVOKE_AFTER_MS);
            timers.push(callback);
        },
    };
    return { deps, anchor, click, blobs, timers };
}

describe('the download', () => {
    it('is a blob of the bytes, an anchor with the name, one click, and the URL given back later', async () => {
        const { deps, anchor, click, blobs, timers } = fakeBrowser();
        const bytes = bytesOf('<gpx/>');

        download(bytes, 'loop-turlink.gpx', 'application/gpx+xml', deps);

        expect(blobs).toHaveLength(1);
        expect(await blobs[0]!.text()).toBe('<gpx/>');
        expect(blobs[0]!.type).toBe('application/gpx+xml');
        expect(anchor.href).toBe('blob:test/1');
        expect(anchor.download).toBe('loop-turlink.gpx');
        expect(click).toHaveBeenCalledTimes(1);
        // Not given back until the browser has had its moment to start the download.
        expect(deps.revokeObjectURL).not.toHaveBeenCalled();
        timers.forEach((callback) => callback());
        expect(deps.revokeObjectURL).toHaveBeenCalledWith('blob:test/1');
        expect(deps.revokeObjectURL).toHaveBeenCalledTimes(1);
    });
});

const i18n = createI18n(() => ({ locale: 'nb', messages: nb as Messages }));

/** The page's stack with `data` opened as a file called `name`. */
async function opened(name: string, data: string | Uint8Array) {
    const viewer = createViewer(coreParser());
    await viewer.openFile(new File([data as BlobPart], name));
    if (viewer.state.value.status !== 'ready') throw new Error('the file was not shown');
    return viewer;
}

describe('the exporter', () => {
    it('uses the current route title as the download name and preserves Unicode details and places', async () => {
        const viewer = await opened('source.gpx', fixtureText('loop'));
        const { deps, blobs, anchor } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);
        const title = 'Øya / Åsen & 🌞';
        const description = 'Første <del> & "utsikt"\n¡Fin tur!';
        const waypoint = { name: 'Vann & mat', desc: 'Sør <øst> 🌅', sym: 'water', lon: 11.5, lat: 60.1, ele: 0 };
        expect(await viewer.edit({ op: 'details', title, description })).toEqual({ ok: true });
        expect(await viewer.edit({ op: 'waypoint', at: 0, waypoint })).toEqual({ ok: true });
        expect(await exporter.run()).toBe(true);
        expect(anchor.download).toBe('Øya _ Åsen & 🌞-turlink.gpx');
        const reopened = await read(new Uint8Array(await blobs[0]!.arrayBuffer()));
        expect(reopened).toMatchObject({ ok: true, track: { title, description } });
        expect(reopened.ok && reopened.track.waypoints[0]).toEqual(waypoint);
        expect(await exporter.run('geojson')).toBe(true);
        expect(anchor.download).toBe('Øya _ Åsen & 🌞-turlink.geojson');
        const { features } = JSON.parse(await blobs[1]!.text());
        expect(features[0].properties).toEqual({ name: title, desc: description });
        expect(features).toContainEqual(
            expect.objectContaining({
                properties: { name: waypoint.name, desc: waypoint.desc, sym: waypoint.sym },
                geometry: { type: 'Point', coordinates: [11.5, 60.1, 0] },
            }),
        );
        await viewer.edit({ op: 'undo' });
        await viewer.edit({ op: 'undo' });
        expect(await viewer.exportGpx()).toMatchObject({ ok: true, name: 'source.gpx' });
    });

    it('exports a marker-only drawing and keeps an empty description out of the GPX', async () => {
        const viewer = createViewer(coreParser());
        await viewer.openDrawing('Route');
        const waypoint = { name: 'Gapahuk', desc: null, sym: null, lat: 59, lon: 10, ele: null };
        expect(await viewer.edit({ op: 'waypoint', at: 0, waypoint })).toEqual({ ok: true });
        const made = await viewer.exportGpx();
        expect(made.ok && (await read(new Uint8Array(made.bytes)))).toMatchObject({
            ok: true,
            track: { waypoints: [waypoint], pointCount: 0, description: null },
        });
    });

    it('makes the file from the open trip, downloads it under its name, and says so', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch');
        const viewer = await opened('loop.gpx', fixtureText('loop'));
        const { deps, blobs } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        expect(await exporter.run()).toBe(true);

        expect(deps.createObjectURL).toHaveBeenCalledTimes(1);
        expect(exporter.announcement.value).toBe('Lastet ned loop-turlink.gpx.');
        expect(exporter.busy.value).toBe(false);
        // The file never went anywhere: the download is made from memory.
        expect(fetch).not.toHaveBeenCalled();
        expect(blobs[0]!.size).toBeGreaterThan(1000);
    });

    it('exports a file nobody has edited: the same trip, and the name still ends in -turlink.gpx', async () => {
        const viewer = await opened('two-segments.gpx', fixtureText('two-segments'));
        const { deps, blobs } = fakeBrowser();

        await createExporter(viewer, i18n, deps).run();

        const again = await read(new Uint8Array(await blobs[0]!.arrayBuffer()));
        const original = await read(fixtureText('two-segments'));
        expect(again.ok && original.ok).toBe(true);
        if (!again.ok || !original.ok) return;
        expect(again.track.totals).toEqual(original.track.totals);
        expect(again.track.starts).toEqual(original.track.starts);
        expect([...again.track.lat]).toEqual([...original.track.lat]);
    });

    it('exports the edited trip: opened again it has the same totals, segments, waypoints and sensors, and the marks', async () => {
        for (const fixture of ['sensors-v1', 'waypoints', 'two-segments']) {
            const viewer = await opened(`${fixture}.gpx`, fixtureText(fixture));
            await viewer.edit({ op: 'move', at: 2, lon: 8.8001, lat: 61.5001 });
            await viewer.edit({ op: 'insert', after: 3, lon: 8.80011, lat: 61.50012 });
            await viewer.edit({ op: 'delete', at: 6 });
            const state = viewer.state.value;
            if (state.status !== 'ready') throw new Error('not open');
            const { deps, blobs } = fakeBrowser();

            await createExporter(viewer, i18n, deps).run();

            const result = await read(new Uint8Array(await blobs[0]!.arrayBuffer()));
            if (!result.ok) throw new Error(`the export does not open again: ${result.code}`);
            const edited = state.track;
            expect(result.track.totals, fixture).toEqual(edited.totals);
            expect(result.track.starts, fixture).toEqual(edited.starts);
            expect(result.track.waypoints, fixture).toEqual(edited.waypoints);
            for (const column of [
                'lon',
                'lat',
                'ele',
                'distance',
                'speed',
                'hr',
                'cad',
                'atemp',
                'wtemp',
                'marks',
            ] as const) {
                const was = edited[column];
                const now = result.track[column];
                expect(now === null, `${fixture} ${column}`).toBe(was === null);
                if (was && now) expect([...now], `${fixture} ${column}`).toEqual([...was]);
            }
            expect(result.track.marks, fixture).not.toBeNull();
        }
    });

    it('waits for the edits that are still being made', async () => {
        const viewer = await opened('loop.gpx', fixtureText('loop'));
        const { deps, blobs } = fakeBrowser();

        void viewer.edit({ op: 'trimEnd', at: 20 });
        await createExporter(viewer, i18n, deps).run();

        const again = await read(new Uint8Array(await blobs[0]!.arrayBuffer()));
        expect(again.ok && again.track.pointCount).toBe(21);
    });

    it('does not hand out a file made for a trip that was left while the edits were being waited for', async () => {
        const viewer = await opened('first.gpx', fixtureText('loop'));
        const { deps } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        // An edit is under way, the export waits for it, and another file is opened before it is done.
        void viewer.edit({ op: 'trimEnd', at: 20 });
        const running = exporter.run();
        await viewer.openFile(new File([fixtureText('two-segments')], 'second.gpx'));

        expect(await running).toBe(false);
        expect(deps.createObjectURL).not.toHaveBeenCalled();
        expect(exporter.announcement.value).toBe(nb['gpx.export.failed']);
        // The file that is open is exported under its own name.
        expect(await exporter.run()).toBe(true);
        expect(exporter.announcement.value).toBe('Lastet ned second-turlink.gpx.');
    });

    it('says that TurLink cannot open a file over its limit again, and still downloads it', async () => {
        const viewer = await opened('long.gpx', fixtureText('loop'));
        const limit = MAX_FILE_BYTES;
        const { deps, blobs } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);
        const made = (size: number) => ({ ok: true as const, bytes: new ArrayBuffer(size), name: 'long.gpx' });

        // Over the limit by one byte: downloaded, and the visitor is told.
        vi.spyOn(viewer, 'exportGpx').mockResolvedValueOnce(made(limit + 1));
        expect(await exporter.run()).toBe(true);
        expect(blobs[0]!.size).toBe(limit + 1);
        expect(exporter.announcement.value).toBe(
            'Lastet ned long-turlink.gpx. Filen er større enn 20 MB, så TurLink kan ikke åpne den igjen.',
        );

        // At the limit it is a file TurLink opens: the plain sentence.
        vi.spyOn(viewer, 'exportGpx').mockResolvedValueOnce(made(limit));
        expect(await exporter.run()).toBe(true);
        expect(exporter.announcement.value).toBe('Lastet ned long-turlink.gpx.');
    });

    it('says it could not when there is no file, and does not download anything', async () => {
        const viewer = createViewer(coreParser());
        const { deps } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        expect(await exporter.run()).toBe(false);

        expect(exporter.announcement.value).toBe(nb['gpx.export.failed']);
        expect(deps.createObjectURL).not.toHaveBeenCalled();
        expect(exporter.busy.value).toBe(false);
    });

    it('refuses a drawn route with no point (none drawn yet, or every one undone), says why, and downloads nothing', async () => {
        const viewer = createViewer(coreParser());
        await viewer.openDrawing('Tegnet rute');
        const { deps } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        expect(await exporter.run()).toBe(false);
        expect(exporter.announcement.value).toBe(nb['gpx.export.empty']);
        expect(deps.createObjectURL).not.toHaveBeenCalled();

        // With a point it exports; undone to none it is refused again.
        await viewer.edit({ op: 'append', at: 0, lon: 8.8, lat: 61.5, ele: 1000 });
        expect(await exporter.run()).toBe(true);
        await viewer.edit({ op: 'undo' });
        expect(await exporter.run()).toBe(false);
        expect(exporter.announcement.value).toBe(nb['gpx.export.empty']);
        expect(deps.createObjectURL).toHaveBeenCalledTimes(1);
    });

    it('says it could not when making the file throws, and can be asked again', async () => {
        const viewer = await opened('loop.gpx', fixtureText('loop'));
        const { deps } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);
        vi.spyOn(viewer, 'exportGpx').mockRejectedValueOnce(new Error('gone'));

        expect(await exporter.run()).toBe(false);
        expect(exporter.announcement.value).toBe(nb['gpx.export.failed']);
        expect(exporter.busy.value).toBe(false);

        expect(await exporter.run()).toBe(true);
    });

    it('does not start a second file while one is being made', async () => {
        const viewer = await opened('loop.gpx', fixtureText('loop'));
        const { deps } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        const [first, second] = await Promise.all([exporter.run(), exporter.run()]);

        expect([first, second]).toEqual([true, false]);
        expect(deps.createObjectURL).toHaveBeenCalledTimes(1);
    });
});

/** What these tests read of a GeoJSON file. */
interface Collection {
    type: string;
    features: Array<{
        type: string;
        properties: Record<string, unknown>;
        geometry: { type: string; coordinates: any };
    }>;
}
const parsed = (text: string) => JSON.parse(text) as Collection;

// Written in the page from the trip's columns; position and height, no times.
describe('the trip as GeoJSON', () => {
    it('is one line for each segment, every point with its height', async () => {
        const track = await fixtureTrack('two-segments');

        const { type, features } = parsed(geojson(track));

        expect(type).toBe('FeatureCollection');
        expect(features.map((feature) => [feature.type, feature.geometry.type])).toEqual([
            ['Feature', 'LineString'],
            ['Feature', 'LineString'],
        ]);
        expect(features.flatMap((feature) => feature.geometry.coordinates)).toHaveLength(track.pointCount);
        expect(features[1]!.geometry.coordinates[0]).toEqual([track.lon[150], track.lat[150], track.ele[150]]);
    });

    it('makes a segment of one point a Point, and leaves an unknown height out, never null', async () => {
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.001, 61, null],
            ],
            [[8.01, 61.01, null]],
        ]);

        const text = geojson(track);

        expect(parsed(text).features.map((feature) => feature.geometry)).toEqual([
            {
                type: 'LineString',
                coordinates: [
                    [8, 61, 100],
                    [8.001, 61],
                ],
            },
            { type: 'Point', coordinates: [8.01, 61.01] },
        ]);
        expect(text).not.toContain('null');
    });

    it('has the waypoints as points and the planned routes beside a track as lines of their own, with their names', async () => {
        const track = await trackFromGpx(
            `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
               <wpt lat="61.6" lon="8.7"><ele>900</ele><name>Hytta</name><sym>Lodge</sym></wpt>
               <wpt lat="61.61" lon="8.71"/>
               <rte><name>Plan</name><rtept lat="61.5" lon="8.8"/><rtept lat="61.5009" lon="8.8"/></rte>
               <trk><name>Turen</name><trkseg><trkpt lat="61.7" lon="8.8"/><trkpt lat="61.7009" lon="8.8"/></trkseg></trk>
             </gpx>`,
        );

        expect(
            parsed(geojson(track)).features.map((f) => [f.geometry.type, f.properties, f.geometry.coordinates]),
        ).toEqual([
            [
                'LineString',
                { name: 'Turen' },
                [
                    [8.8, 61.7],
                    [8.8, 61.7009],
                ],
            ],
            [
                'LineString',
                { name: 'Plan' },
                [
                    [8.8, 61.5],
                    [8.8, 61.5009],
                ],
            ],
            ['Point', { name: 'Hytta', sym: 'Lodge' }, [8.7, 61.6, 900]],
            ['Point', {}, [8.71, 61.61]],
        ]);
    });

    it('is downloaded under the trip’s name as .geojson, with the edits still being made in it', async () => {
        const viewer = await opened('loop.gpx', fixtureText('loop'));
        const { deps, anchor, blobs } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        void viewer.edit({ op: 'trimEnd', at: 20 });
        expect(await exporter.run('geojson')).toBe(true);

        expect(anchor.download).toBe('loop-turlink.geojson');
        expect(blobs[0]!.type).toBe('application/geo+json');
        expect(parsed(await blobs[0]!.text()).features[0]!.geometry.coordinates).toHaveLength(21);
        expect(exporter.announcement.value).toBe('Lastet ned loop-turlink.geojson.');
    });

    it('refuses what the GPX file refuses: no file open, a route with no point', async () => {
        const viewer = createViewer(coreParser());
        const { deps } = fakeBrowser();
        const exporter = createExporter(viewer, i18n, deps);

        expect(await exporter.run('geojson')).toBe(false);
        expect(exporter.announcement.value).toBe(nb['gpx.export.failed']);

        await viewer.openDrawing('Tegnet rute');
        expect(await exporter.run('geojson')).toBe(false);
        expect(exporter.announcement.value).toBe(nb['gpx.export.empty']);
        expect(deps.createObjectURL).not.toHaveBeenCalled();
    });
});
