// The suggested fixes on the map: where the core thinks the track jumped away and straight back (a GPS spike).
//
// Every suggestion's points are drawn as orange rings, so the visitor sees at a glance that there are some and where.
// The one in focus (hovered or focused in the list, `editing.focusedSuggestion`) is drawn stronger and with its meaning:
// the track as it goes now, out to the points and back (solid orange), and the line that stays if they are removed
// (dashed teal). It is a source and three layers of GeoJSON, a handful of features at most (the core never suggests more
// than `MAX_SPIKES` runs of at most `MAX_RUN` points), so drawing them again at every change costs nothing.
//
// Nothing here changes the trip, and nothing listens to the pointer: accepting and turning down are buttons
// (`SuggestionList.vue`), so this works with editing on or off and in 2D and 3D alike. MapLibre appears only as the
// narrow `SuggestMap` below, so a test can run all of this with a fake map.
import type { GeoJSONSourceSpecification, LayerSpecification } from 'maplibre-gl';
import { watch, type ShallowRef } from 'vue';
import type { Suggestion, Track } from '../gpx/track';
import { EDIT_LEGS_LAYER, SUGGEST_LEGS_LAYER, SUGGEST_BRIDGE_LAYER, SUGGEST_POINTS_LAYER } from './trip-layers';

/** The map's own ids for the suggestions. */
export const SUGGEST_SOURCE = 'trip-suggest';
export { SUGGEST_LEGS_LAYER, SUGGEST_BRIDGE_LAYER, SUGGEST_POINTS_LAYER };

/** What the suggestion layer needs of MapLibre's map: a test gives it a fake. */
export interface SuggestMap {
    getStyle(): unknown;
    getSource(id: string): unknown;
    addSource(id: string, source: GeoJSONSourceSpecification): unknown;
    getLayer(id: string): unknown;
    addLayer(layer: LayerSpecification, beforeId?: string): unknown;
    removeLayer(id: string): unknown;
    removeSource(id: string): unknown;
}

/** The source's data, which a real map's source accepts through `setData`. */
interface Updatable {
    setData(data: GeoJSONSourceSpecification['data']): unknown;
}

type Feature = Extract<GeoJSONSourceSpecification['data'], { type: 'FeatureCollection' }>['features'][number];

/** What takes the suggestions away again. */
export interface SuggestLayer {
    /** The trip or its suggestions changed: draws `suggestions`, which belong to `track`. */
    set(track: Track, suggestions: readonly Suggestion[]): void;
    destroy(): void;
}

/**
 * Adds the source and layers, when they are not on the map already, and returns the source. They go under the
 * editing handles when those are on the map (`beforeId`), so that a handle on a suggested point is the one a pointer
 * grabs and sees; when the handles come later they are added on top anyway.
 */
function ensure(map: SuggestMap): Updatable {
    const beforeId = map.getLayer(EDIT_LEGS_LAYER) ? EDIT_LEGS_LAYER : undefined;
    if (!map.getSource(SUGGEST_SOURCE)) {
        map.addSource(SUGGEST_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    }
    if (!map.getLayer(SUGGEST_LEGS_LAYER)) {
        map.addLayer(
            {
                id: SUGGEST_LEGS_LAYER,
                type: 'line',
                source: SUGGEST_SOURCE,
                filter: ['==', ['get', 'kind'], 'legs'],
                paint: { 'line-color': '#d97706', 'line-width': 4, 'line-opacity': 0.85 },
            },
            beforeId,
        );
    }
    if (!map.getLayer(SUGGEST_BRIDGE_LAYER)) {
        map.addLayer(
            {
                id: SUGGEST_BRIDGE_LAYER,
                type: 'line',
                source: SUGGEST_SOURCE,
                filter: ['==', ['get', 'kind'], 'bridge'],
                paint: { 'line-color': '#0f766e', 'line-width': 3, 'line-dasharray': [2, 2] },
            },
            beforeId,
        );
    }
    if (!map.getLayer(SUGGEST_POINTS_LAYER)) {
        map.addLayer(
            {
                id: SUGGEST_POINTS_LAYER,
                type: 'circle',
                source: SUGGEST_SOURCE,
                filter: ['==', ['geometry-type'], 'Point'],
                paint: {
                    'circle-radius': ['case', ['==', ['get', 'focused'], 1], 9, 6],
                    'circle-color': '#d97706',
                    'circle-opacity': ['case', ['==', ['get', 'focused'], 1], 1, 0.8],
                    'circle-stroke-color': '#ffffff',
                    'circle-stroke-width': 2,
                },
            },
            beforeId,
        );
    }
    return map.getSource(SUGGEST_SOURCE) as Updatable;
}

/**
 * The suggestions as GeoJSON: a ring for each point of each run, and for the focused run its legs and the line that would stay.
 */
export function suggestionsData(
    track: Track,
    suggestions: readonly Suggestion[],
    focused: number | null,
): GeoJSONSourceSpecification['data'] {
    const features: Feature[] = [];
    const at = (index: number): [number, number] => [track.lon[index]!, track.lat[index]!];
    for (const suggestion of suggestions) {
        const { first, count } = suggestion;
        // A suggestion belongs to the trip it came with; one that does not fit this trip (a new trip is a moment
        // ahead of its suggestions) is not drawn.
        if (first < 1 || first + count >= track.pointCount) continue;
        const isFocused = suggestion.first === focused;
        for (let i = first; i < first + count; i++) {
            features.push({
                type: 'Feature',
                properties: { first, focused: isFocused ? 1 : 0 },
                geometry: { type: 'Point', coordinates: at(i) },
            });
        }
        if (isFocused) {
            const run = Array.from({ length: count + 2 }, (_, k) => at(first - 1 + k));
            features.push({
                type: 'Feature',
                properties: { kind: 'legs', first },
                geometry: { type: 'LineString', coordinates: run },
            });
            features.push({
                type: 'Feature',
                properties: { kind: 'bridge', first },
                geometry: { type: 'LineString', coordinates: [at(first - 1), at(first + count)] },
            });
        }
    }
    return { type: 'FeatureCollection', features };
}

/**
 * Puts the suggestions on `map` for `track`, drawing the one `focused` names (its `first`) stronger. Nothing stays
 * on the map when there are none.
 */
export function installSuggestLayer(
    map: SuggestMap,
    track: Track,
    suggestions: readonly Suggestion[],
    focused: ShallowRef<number | null>,
): SuggestLayer {
    let current = { track, suggestions };

    function draw() {
        if (current.suggestions.length === 0) {
            if (map.getSource(SUGGEST_SOURCE)) {
                (map.getSource(SUGGEST_SOURCE) as Updatable).setData({ type: 'FeatureCollection', features: [] });
            }
            return;
        }
        // During context recovery MapLibre would create an empty style for a new source.
        if (map.getSource(SUGGEST_SOURCE) || map.getStyle())
            ensure(map).setData(suggestionsData(current.track, current.suggestions, focused.value));
    }

    const stopWatching = watch(focused, draw, { flush: 'sync' });
    draw();

    return {
        set(next, nextSuggestions) {
            current = { track: next, suggestions: nextSuggestions };
            draw();
        },
        destroy() {
            stopWatching();
            for (const id of [SUGGEST_POINTS_LAYER, SUGGEST_BRIDGE_LAYER, SUGGEST_LEGS_LAYER]) {
                if (map.getLayer(id)) map.removeLayer(id);
            }
            if (map.getSource(SUGGEST_SOURCE)) map.removeSource(SUGGEST_SOURCE);
        },
    };
}
