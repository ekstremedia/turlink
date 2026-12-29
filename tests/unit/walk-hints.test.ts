// The offer must be a measured rest or a parking symbol that is already in this view.
import { expect, it, vi } from 'vite-plus/test';
import { nearestParking, parking, rest } from '../../resources/js/components/trip-editor/hints';
import { haversine } from './record-support';
import { fixtureTrack } from './support';

it('only suggests a real five-minute pause on the full track', async () => {
    const track = await fixtureTrack('loop');
    expect(rest({ ...track, longestPause: [2, 299999] })).toBeUndefined();
    expect(rest({ ...track, longestPause: [2, 300000] }, track.pointCount + 1)).toBeUndefined();
    expect(rest({ ...track, longestPause: [2, 300000] })).toEqual({
        kind: 'other',
        lat: track.lat[2],
        lon: track.lon[2],
        minutes: 5,
    });
});
it('ignores other features and distant parking without requesting a tile', () => {
    const start = { lat: 60, lon: 10 };
    const query = vi.fn(() =>
        ['bench', 'parking', 'parking'].map((subclass, i) => ({
            properties: { subclass },
            geometry: { type: 'Point', coordinates: [10, 60 + i * 0.0006] },
        })),
    );
    const map = {
        getLayer: () => true,
        getZoom: () => 14,
        project: () => ({ x: 130, y: 125 }),
        queryRenderedFeatures: query,
    } as unknown as Parameters<typeof parking>[0];
    const candidates = parking(map, start);
    expect(query).toHaveBeenCalledOnce();
    expect(candidates).toHaveLength(2);
    expect(nearestParking(start, candidates, haversine)?.lat).toBe(60.0006);
    expect(nearestParking(start, candidates.slice(1), haversine)).toBeUndefined();
});
