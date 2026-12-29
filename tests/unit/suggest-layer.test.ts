// The suggested fixes on the map, with a fake map and the REAL core: what is drawn for all of them and for the one in
// focus, that nothing stays on the map when there are none, and that a suggestion of another trip draws nothing.
import { shallowRef } from 'vue';
import { describe, expect, it } from 'vite-plus/test';
import {
    installSuggestLayer,
    SUGGEST_BRIDGE_LAYER,
    SUGGEST_LEGS_LAYER,
    SUGGEST_POINTS_LAYER,
    SUGGEST_SOURCE,
    suggestionsData,
    type SuggestMap,
} from '../../resources/js/map/suggest-layer';
import type { Suggestion } from '../../resources/js/gpx/track';
import { EDIT_LEGS_LAYER } from '../../resources/js/map/edit-layer';
import { fixtureText, openForEditing } from './support';

/** A fake map that remembers its sources (with the last data) and its layers. */
function fakeMap() {
    const sources = new Map<string, { data: any; setData(data: any): void }>();
    const layers = new Set<string>();
    /** The layer each layer was put under (`beforeId`), as MapLibre was asked. */
    const under = new Map<string, string | undefined>();
    const map: SuggestMap = {
        getStyle: () => ({}),
        getSource: (id) => sources.get(id),
        addSource: (id, spec) => {
            sources.set(id, { data: (spec as any).data, setData: (data) => void (sources.get(id)!.data = data) });
        },
        removeSource: (id) => void sources.delete(id),
        getLayer: (id) => (layers.has(id) ? {} : undefined),
        addLayer: (layer, beforeId) => {
            layers.add(layer.id);
            under.set(layer.id, beforeId);
        },
        removeLayer: (id) => void layers.delete(id),
    };
    const features = () => sources.get(SUGGEST_SOURCE)?.data.features ?? [];
    return { map, sources, layers, under, features };
}

async function spiked() {
    const { viewer } = await openForEditing(fixtureText('spikes-timed'));
    const state = viewer.state.value;
    if (state.status !== 'ready') throw new Error('not ready');
    return { track: state.track, suggestions: state.suggestions };
}

const points = (features: any[]) => features.filter((feature) => feature.geometry.type === 'Point');
const kind = (features: any[], name: string) => features.filter((feature) => feature.properties.kind === name);

describe('what is drawn', () => {
    it('rings every point of every suggestion, and the legs and the bridge only for the one in focus', async () => {
        const { track, suggestions } = await spiked();
        const focused = shallowRef<number | null>(null);
        const { map, features, layers } = fakeMap();

        installSuggestLayer(map, track, suggestions, focused);

        expect(points(features())).toHaveLength(suggestions.reduce((sum, s) => sum + s.count, 0));
        expect(kind(features(), 'legs')).toHaveLength(0);
        expect(kind(features(), 'bridge')).toHaveLength(0);
        expect([...layers].sort()).toEqual([SUGGEST_BRIDGE_LAYER, SUGGEST_LEGS_LAYER, SUGGEST_POINTS_LAYER].sort());

        const two = suggestions.find((s) => s.count === 2)!;
        focused.value = two.first;

        const legs = kind(features(), 'legs');
        const bridge = kind(features(), 'bridge');
        // The track as it goes: from the point before the run through every point of it to the point after.
        expect(legs).toHaveLength(1);
        expect(legs[0].geometry.coordinates).toHaveLength(two.count + 2);
        expect(legs[0].geometry.coordinates[0]).toEqual([track.lon[two.first - 1], track.lat[two.first - 1]]);
        // What stays when the run is removed: one line straight from the point before to the point after.
        expect(bridge[0].geometry.coordinates).toEqual([
            [track.lon[two.first - 1], track.lat[two.first - 1]],
            [track.lon[two.first + two.count], track.lat[two.first + two.count]],
        ]);
        expect(points(features()).filter((feature) => feature.properties.focused === 1)).toHaveLength(two.count);

        focused.value = null;
        expect(kind(features(), 'legs')).toHaveLength(0);
    });

    it('draws what is given for a new trip, and nothing stays on the map when no suggestion is left', async () => {
        const { track, suggestions } = await spiked();
        const { map, features } = fakeMap();
        const layer = installSuggestLayer(map, track, suggestions, shallowRef(null));

        layer.set(track, suggestions.slice(1));
        expect(points(features()).length).toBe(suggestions.slice(1).reduce((sum, s) => sum + s.count, 0));

        layer.set(track, []);
        expect(features()).toEqual([]);
    });

    it('does not add a source and layers to a map for a trip with no suggestions', async () => {
        const { track } = await spiked();
        const { map, sources, layers } = fakeMap();

        installSuggestLayer(map, track, [], shallowRef(null));

        expect(sources.size).toBe(0);
        expect(layers.size).toBe(0);
    });

    it('goes under the editing handles when they are on the map, so a handle on a suggested point stays on top', async () => {
        const { track, suggestions } = await spiked();
        const withHandles = fakeMap();
        withHandles.map.addLayer({ id: EDIT_LEGS_LAYER, type: 'line', source: 'x' } as never);

        installSuggestLayer(withHandles.map, track, suggestions, shallowRef(null));

        for (const id of [SUGGEST_LEGS_LAYER, SUGGEST_BRIDGE_LAYER, SUGGEST_POINTS_LAYER]) {
            expect(withHandles.under.get(id), id).toBe(EDIT_LEGS_LAYER);
        }

        // Without handles there is nothing to go under: MapLibre is not given an id it does not know.
        const alone = fakeMap();
        installSuggestLayer(alone.map, track, suggestions, shallowRef(null));
        for (const id of [SUGGEST_LEGS_LAYER, SUGGEST_BRIDGE_LAYER, SUGGEST_POINTS_LAYER]) {
            expect(alone.under.get(id), id).toBeUndefined();
        }
    });

    it('draws no suggestion that does not fit the trip: a new trip is a moment ahead of its suggestions', async () => {
        const { track } = await spiked();
        const outside: Suggestion = {
            first: track.pointCount - 1,
            count: 3,
            offsetM: 1,
            basis: 'speed',
            distanceChangeM: -1,
            ascentChangeM: null,
            descentChangeM: null,
        };
        const atStart: Suggestion = { ...outside, first: 0, count: 1 };

        expect(suggestionsData(track, [outside, atStart], outside.first)).toEqual({
            type: 'FeatureCollection',
            features: [],
        });
    });

    it('takes its source and layers away again, and stops listening to the focus', async () => {
        const { track, suggestions } = await spiked();
        const focused = shallowRef<number | null>(null);
        const { map, sources, layers } = fakeMap();
        const layer = installSuggestLayer(map, track, suggestions, focused);

        layer.destroy();

        expect(sources.size).toBe(0);
        expect(layers.size).toBe(0);
        focused.value = suggestions[0]!.first; // must not draw into a map that has no source
        expect(sources.size).toBe(0);
    });
});
