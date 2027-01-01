// Read the same response bodies that the HTTP tests in tests/fixtures/api/README.md check against the server.
import { expect, it } from 'vite-plus/test';
import { previewAnswer, searchAnswer, walkerMap } from '../../resources/js/routes/contract';
import { parseHeat, parseSharedListed } from '../../resources/js/trips/api';
import { parseServerTrip } from '../../resources/js/trips/server-trip';
import heat from '../fixtures/api/heat-lines.json';
import sharedLink from '../fixtures/api/shared-link-empty.json';
import sharedList from '../fixtures/api/shared-list-empty.json';
import uploadConflict from '../fixtures/api/upload-conflict.json';
import map from '../fixtures/api/walker-map.json';
import preview from '../fixtures/api/walker-preview.json';
import search from '../fixtures/api/walker-search.json';
import { T0, fakeServer, fixAt } from './record-support';

it('offers both walks on either side of a heatmap gap', () => {
    const [trail] = parseHeat(heat)!;
    expect(trail!.walks.map((walk) => walk.name)).toEqual(['Pine', 'Birch']);
    for (const walk of trail!.walks) expect(walk.lines).toEqual(heat.trails[0]!.parts.map((part) => part.line));
});

it('keeps a new share in the finder when the hidden ends leave no visible start or line', () => {
    expect(parseSharedListed(sharedList)).toEqual([
        {
            uuid: sharedLink.trip.uuid,
            name: sharedLink.trip.name,
            owner: sharedLink.trip.owner.name,
            startedAtMs: null,
            utcOffsetS: 0,
            distanceM: null,
            isNew: true,
            picture: null,
        },
    ]);
});

it('opens the same empty trip by link without exposing a date, a line or a GPX download', () => {
    const trip = parseServerTrip(sharedLink);
    expect(trip).toMatchObject({
        name: sharedList.trips[0]!.name,
        pointCount: 0,
        gpx: false,
        track: { count: 0, t: [], lat: [], lon: [], ele: [], starts: [] },
    });
    expect(trip).not.toHaveProperty('startedAtMs');
});

it('shows the same approved route on the map, in the finder and in the whole preview', () => {
    expect(walkerMap(map)).toBe(true);
    expect(searchAnswer(search)).toBe(true);
    expect(previewAnswer(preview)).toBe(true);
    const row = search.results[0]!;
    expect(row).toMatchObject(map.routes[0]!);
    expect(row.id).toBe(row.route_id);
    expect(preview.result).toMatchObject({ id: row.id, route_id: row.route_id, covers_route: true });
    expect(preview.revision).toBe(row.community_revision);
    expect(preview.preview.lines).toEqual([row.walker_path]);
});

it('answers a late upload with the reason and the new checkpoint', async () => {
    const { api } = fakeServer();
    await api.put('walk', { started_at_ms: T0, activity: 'walking', utc_offset_s: 0, fence_upload: true });
    expect(await api.points('walk', [{ ...fixAt(0, 0), seq: 0 }])).toEqual({ status: 409, body: uploadConflict });
});
