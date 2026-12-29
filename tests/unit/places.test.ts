// What a file holds besides its line, put on the map: waypoints and the planned routes beside a track.
import type { GeoJSONSourceSpecification, LayerSpecification } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vite-plus/test';
import { kinds } from '../../resources/js/components/trip-editor/place-changes';
import { EDIT_LEGS_LAYER } from '../../resources/js/map/edit-layer';
import {
    drawsLine,
    installPlaces,
    placeBounds,
    POINTS_LAYER,
    POINTS_SOURCE,
    ROUTES_LAYER,
    ROUTES_SOURCE,
    showPlaces,
    syncPoints,
    syncWaypoints,
    WAYPOINT_LABELS_LAYER,
    WAYPOINTS_LAYER,
    WAYPOINTS_SOURCE,
    type PlacesMap,
} from '../../resources/js/map/places';
import { fixtureTrack, openDrawn, trackFromGpx } from './support';

/** A map that records what is added to it. */
function fakeMap() {
    const sources = new Map<string, GeoJSONSourceSpecification>();
    const layers: LayerSpecification[] = [];
    const map: PlacesMap = {
        getStyle: () => ({}),
        getSource: (id) => sources.get(id),
        // A real GeoJSON source can be given new data; the specification stands in for it.
        addSource: (id, source) =>
            void sources.set(
                id,
                Object.assign(source as GeoJSONSourceSpecification, {
                    setData(data: GeoJSONSourceSpecification['data']) {
                        (source as GeoJSONSourceSpecification).data = data;
                    },
                }),
            ),
        getLayer: (id) => layers.find((layer) => layer.id === id),
        // As MapLibre does: under `before` when it is given, else on top.
        addLayer: (layer, before) =>
            void layers.splice(before ? layers.findIndex((other) => other.id === before) : layers.length, 0, layer),
    };
    return { map, sources, layers };
}

/** The part of a GeoJSON collection these tests read. */
interface Collection {
    features: Array<{ properties: Record<string, unknown>; geometry: { coordinates: unknown } }>;
}
const collectionOf = (source: GeoJSONSourceSpecification | undefined) => source!.data as unknown as Collection;

const gpx = (body: string) =>
    `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">${body}</gpx>`;

describe('installPlaces', () => {
    it('uses each picker icon once per style, also when a walk acquires a new kind of place', async () => {
        const { map, sources, layers } = fakeMap();
        const track = await fixtureTrack('waypoints-only');
        const at = (sym: string | null) => ({ ...track.waypoints[0]!, sym });
        const images = new Set<string>();
        const addImage = vi.fn((id: string) => images.add(id));
        const withIcons = { ...map, hasImage: (id: string) => images.has(id), addImage };
        const context = {
            arc: vi.fn(),
            fill: vi.fn(),
            stroke: vi.fn(),
            translate: vi.fn(),
            scale: vi.fn(),
            getImageData: vi.fn(() => ({ width: 64, height: 64 })),
        };
        const canvas = vi
            .spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue(context as unknown as CanvasRenderingContext2D);
        const paths = vi.fn();
        vi.stubGlobal('Path2D', paths);
        try {
            const first = { ...track, waypoints: [at('parking'), at('Parking'), at('toilet')] };
            installPlaces(withIcons, first);
            syncWaypoints(withIcons, first);
            expect(addImage).toHaveBeenCalledTimes(2);
            expect(addImage).toHaveBeenCalledWith('trip-place-parking', expect.anything(), { pixelRatio: 2 });
            expect(layers[0]).toMatchObject({
                id: WAYPOINTS_LAYER,
                type: 'symbol',
                layout: { 'icon-image': ['get', 'icon'], 'icon-allow-overlap': true },
            });
            const icons = () => collectionOf(sources.get(WAYPOINTS_SOURCE)).features.map((f) => f.properties.icon);
            expect(icons()).toEqual(['trip-place-parking', 'trip-place-parking', 'trip-place-toilet']);
            syncWaypoints(withIcons, { ...track, waypoints: kinds.map(at) });
            expect(icons()).toEqual(kinds.map((k) => 'trip-place-' + k));
            expect(new Set(paths.mock.calls.map(([path]) => path)).size).toBe(kinds.length);
            expect(addImage).toHaveBeenCalledTimes(kinds.length);
            images.clear();
            installPlaces(withIcons, first);
            expect([...images]).toEqual(['trip-place-parking', 'trip-place-toilet']);
        } finally {
            canvas.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it('recognises common GPX symbols and uses a fixed fallback for absent or arbitrary symbols', async () => {
        const { map, sources } = fakeMap();
        const track = await fixtureTrack('waypoints-only');
        const extra = ['__proto__', 'constructor', 'Other file symbol', 'Parking Area'].map((sym) => ({
            ...track.waypoints[0]!,
            sym,
        }));
        installPlaces(map, { ...track, waypoints: [...track.waypoints, ...extra] });
        expect(collectionOf(sources.get(WAYPOINTS_SOURCE)).features.map((f) => f.properties.icon)).toEqual(
            ['hut', 'bench', 'view', 'other', 'other', 'other', 'other', 'parking'].map((k) => 'trip-place-' + k),
        );
    });

    it('replaces saved markers including the last removal without duplicating the layers', async () => {
        const { map, sources, layers } = fakeMap();
        const track = await fixtureTrack('waypoints-only');
        syncWaypoints(map, track);
        const source = sources.get(WAYPOINTS_SOURCE);
        syncWaypoints(map, { ...track, waypoints: track.waypoints.slice(0, 1) });
        expect(collectionOf(source).features).toHaveLength(1);
        syncWaypoints(map, { ...track, waypoints: [] });
        expect(collectionOf(source).features).toHaveLength(0);
        expect(layers).toHaveLength(2);
    });

    it('adds a marker and a label for each waypoint, the label only for a place with a name', async () => {
        const { map, sources, layers } = fakeMap();
        const track = await fixtureTrack('waypoints-only');

        installPlaces(map, track);

        expect(layers.map((layer) => layer.id)).toEqual([WAYPOINTS_LAYER, WAYPOINT_LABELS_LAYER]);
        const data = collectionOf(sources.get(WAYPOINTS_SOURCE));
        expect(data.features).toHaveLength(4);
        expect(data.features.map((feature) => feature.properties.name)).toEqual([
            'Hytta',
            'Rast & mat',
            'Utsikt \u2013 \u00c5sen',
            '',
        ]);
        // The label layer skips the unnamed one.
        expect((layers[1] as { filter?: unknown }).filter).toEqual(['!=', ['get', 'name'], '']);
        expect(sources.has(ROUTES_SOURCE)).toBe(false);
    });

    it('adds a dashed line for each planned route beside a track, and none when the routes are the line', async () => {
        const beside = await trackFromGpx(
            gpx(
                `<rte><name>Plan</name><rtept lat="61.5" lon="8.8"/><rtept lat="61.5009" lon="8.8"/></rte>
                 <trk><trkseg><trkpt lat="61.7" lon="8.8"/><trkpt lat="61.7009" lon="8.8"/></trkseg></trk>`,
            ),
        );
        const { map, sources, layers } = fakeMap();

        installPlaces(map, beside);

        const data = collectionOf(sources.get(ROUTES_SOURCE));
        expect(data.features).toHaveLength(1);
        expect(data.features[0]!.properties).toEqual({ name: 'Plan' });
        expect(data.features[0]!.geometry.coordinates).toEqual([
            [8.8, 61.5],
            [8.8, 61.5009],
        ]);
        expect(layers.map((layer) => layer.id)).toEqual([ROUTES_LAYER]);
        expect((layers[0] as { paint: Record<string, unknown> }).paint['line-dasharray']).toBeDefined();

        const alone = fakeMap();
        installPlaces(alone.map, await fixtureTrack('route-only'));
        expect(alone.layers).toEqual([]);
    });

    it('adds nothing twice, as when the map’s context is restored', async () => {
        const { map, layers } = fakeMap();
        const track = await fixtureTrack('waypoints-only');

        installPlaces(map, track);
        installPlaces(map, track);

        expect(layers).toHaveLength(2);
    });

    it('adds nothing for a trip with neither', async () => {
        const { map, sources, layers } = fakeMap();

        installPlaces(map, await fixtureTrack('loop'));

        expect([sources.size, layers.length]).toEqual([0, 0]);
    });
});

/** A track whose segments are each a single point: kart3d has no line to draw for it. */
const singlePoints = () =>
    trackFromGpx(
        gpx(
            `<trk><trkseg><trkpt lat="61.50" lon="8.80"><ele>1000</ele></trkpt></trkseg>
                  <trkseg><trkpt lat="61.52" lon="8.85"><ele>1010</ele></trkpt></trkseg>
                  <trkseg><trkpt lat="61.51" lon="8.82"/></trkseg></trk>`,
        ),
    );

describe('a track of single points, which kart3d draws nothing for', () => {
    it('has no line, and the others have', async () => {
        expect(drawsLine(await singlePoints())).toBe(false);
        expect(drawsLine(await fixtureTrack('loop'))).toBe(true);
        expect(drawsLine(await fixtureTrack('route-only'))).toBe(true);
        expect(drawsLine(await fixtureTrack('waypoints-only'))).toBe(false);
        // One segment of two points is enough.
        expect(
            drawsLine(
                await trackFromGpx(
                    gpx(
                        '<trk><trkseg><trkpt lat="1" lon="1"/></trkseg><trkseg><trkpt lat="1" lon="1"/><trkpt lat="1" lon="2"/></trkseg></trk>',
                    ),
                ),
            ),
        ).toBe(true);
    });

    it('is drawn as one dot for each point, so the map is not empty', async () => {
        const { map, sources, layers } = fakeMap();

        installPlaces(map, await singlePoints());

        expect(layers.map((layer) => layer.id)).toEqual([POINTS_LAYER]);
        const geometry = (
            sources.get(POINTS_SOURCE)!.data as unknown as { geometry: { type: string; coordinates: unknown } }
        ).geometry;
        expect(geometry).toEqual({
            type: 'MultiPoint',
            coordinates: [
                [8.8, 61.5],
                [8.85, 61.52],
                [8.82, 61.51],
            ],
        });
    });

    it('is framed by the camera, and a track with a line has no dots and no camera move', async () => {
        const fitBounds = vi.fn();

        showPlaces({ fitBounds }, await singlePoints());

        expect(fitBounds).toHaveBeenCalledWith(
            [
                [8.8, 61.5],
                [8.85, 61.52],
            ],
            { padding: 60, maxZoom: 13, duration: 0 },
        );
        const { map, layers } = fakeMap();
        installPlaces(map, await fixtureTrack('loop'));
        expect(layers).toEqual([]);
    });
});

describe('the dots of a route being drawn (syncPoints)', () => {
    const geometryOf = (source: GeoJSONSourceSpecification | undefined) =>
        (source!.data as unknown as { geometry: { coordinates: unknown[] } }).geometry.coordinates;

    it('shows nothing for a route with no point, a dot for its first, and no dot once it has a line', async () => {
        const { map, sources, layers } = fakeMap();
        const { editing, track } = await openDrawn();

        syncPoints(map, track());
        expect(layers).toEqual([]);

        await editing.drawAt(8.8, 61.5);
        syncPoints(map, track());
        expect(layers.map((layer) => layer.id)).toEqual([POINTS_LAYER]);
        expect(geometryOf(sources.get(POINTS_SOURCE))).toEqual([[8.8, 61.5]]);

        await editing.drawAt(8.81, 61.5);
        syncPoints(map, track());
        expect(geometryOf(sources.get(POINTS_SOURCE))).toEqual([]);
        expect(layers).toHaveLength(1);
    });

    it('has a dot for a new part until its second point, beside the line of the others', async () => {
        const { map, sources } = fakeMap();
        const { editing, track } = await openDrawn();
        await editing.drawAt(8.8, 61.5);
        await editing.drawAt(8.81, 61.5);
        syncPoints(map, track());
        editing.breakNext.value = true;

        await editing.drawAt(8.82, 61.5);
        syncPoints(map, track());
        expect(geometryOf(sources.get(POINTS_SOURCE))).toEqual([[8.82, 61.5]]);

        await editing.drawAt(8.83, 61.5);
        syncPoints(map, track());
        expect(geometryOf(sources.get(POINTS_SOURCE))).toEqual([]);
    });

    it('has a dot for each part of one point in a file, which a split leaves too', async () => {
        const { map, sources, layers } = fakeMap();

        installPlaces(
            map,
            await trackFromGpx(
                gpx(
                    `<trk><trkseg><trkpt lat="61.50" lon="8.80"/></trkseg>
                          <trkseg><trkpt lat="61.51" lon="8.81"/><trkpt lat="61.52" lon="8.82"/></trkseg>
                          <trkseg><trkpt lat="61.53" lon="8.83"/></trkseg></trk>`,
                ),
            ),
        );

        expect(layers.map((layer) => layer.id)).toEqual([POINTS_LAYER]);
        expect(geometryOf(sources.get(POINTS_SOURCE))).toEqual([
            [8.8, 61.5],
            [8.83, 61.53],
        ]);
    });

    // A dot added after the edit handles must not lie over the selected one.
    it('goes under the edit handles, whether they were there before the dot or come after it', async () => {
        const layerIds = (layers: LayerSpecification[]) => layers.map((layer) => layer.id);
        const handles: LayerSpecification = { id: EDIT_LEGS_LAYER, type: 'background' };
        const { editing, track } = await openDrawn();
        await editing.drawAt(8.8, 61.5);

        const after = fakeMap();
        after.map.addLayer(handles);
        syncPoints(after.map, track());
        expect(layerIds(after.layers)).toEqual([POINTS_LAYER, EDIT_LEGS_LAYER]);

        const before = fakeMap();
        syncPoints(before.map, track());
        before.map.addLayer(handles);
        expect(layerIds(before.layers)).toEqual([POINTS_LAYER, EDIT_LEGS_LAYER]);
    });

    it('brings the dot back when an undo leaves a single point, in the layer it already has', async () => {
        const { map, sources, layers } = fakeMap();
        const { editing, track } = await openDrawn();
        await editing.drawAt(8.8, 61.5);
        await editing.drawAt(8.81, 61.5);
        syncPoints(map, track());

        await editing.undo();
        syncPoints(map, track());

        expect(geometryOf(sources.get(POINTS_SOURCE))).toEqual([[8.8, 61.5]]);
        expect(layers).toHaveLength(1);
    });
});

describe('the camera for a file with no line', () => {
    it('is the box around the places the file has', async () => {
        const places = await fixtureTrack('waypoints-only');
        const [[west, south], [east, north]] = placeBounds(places)!;

        expect(west).toBeLessThanOrEqual(Math.min(...places.waypoints.map((p) => p.lon)));
        expect(east).toBeGreaterThanOrEqual(Math.max(...places.waypoints.map((p) => p.lon)));
        expect(south).toBeLessThan(north);
        // A trip with a line is framed by its points as well: the box of the loop holds all of them.
        const loop = await fixtureTrack('loop');
        const [[w, s], [e, n]] = placeBounds(loop)!;
        expect(w).toBe(Math.min(...loop.lon));
        expect([e, s, n]).toEqual([Math.max(...loop.lon), Math.min(...loop.lat), Math.max(...loop.lat)]);
    });

    it('is moved only when there is no line: kart3d frames the route otherwise, and a single place is not zoomed to the limit', async () => {
        const fitBounds = vi.fn();

        showPlaces({ fitBounds }, await fixtureTrack('waypoints'));
        expect(fitBounds).not.toHaveBeenCalled();

        showPlaces({ fitBounds }, await fixtureTrack('waypoints-only'));
        expect(fitBounds).toHaveBeenCalledWith(expect.any(Array), { padding: 60, maxZoom: 13, duration: 0 });
    });
});
