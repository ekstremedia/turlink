// The saved walk has a route already. Hide its strokes during a cut so they cannot fill the gaps between the dashes.
import { watch } from 'vue';
import type { FrameClock } from '../../map/link';
import { installTrimLayers, type TrimLayers } from '../../map/trim-layers';
import {
    EDIT_HANDLES_LAYER,
    EDIT_LEGS_LAYER,
    SUGGEST_BRIDGE_LAYER,
    SUGGEST_LEGS_LAYER,
    SUGGEST_POINTS_LAYER,
} from '../../map/trip-layers';
import type { createWalkDraft } from './walk-draft';

const LINE = 'kart3d-route-line';
const CASING = 'kart3d-route-casing';
const START = 'kart3d-route-start';
const END = 'kart3d-route-end';
const CURSOR = 'kart3d-route-cursor-marker';
const covered = [
    LINE,
    CASING,
    START,
    END,
    'kart3d-route-walked-line',
    EDIT_LEGS_LAYER,
    EDIT_HANDLES_LAYER,
    SUGGEST_LEGS_LAYER,
    SUGGEST_BRIDGE_LAYER,
    SUGGEST_POINTS_LAYER,
];

/** Swap the ordinary walk for a trim preview while the inspector has a range. GPS spikes have their own bridge preview. */
export function useWalkPreview({ editing, range, ready }: ReturnType<typeof createWalkDraft>, frames?: FrameClock) {
    const active = () => {
        const cut = range.value;
        return (
            !!cut &&
            editing.focusedSuggestion.value === null &&
            cut.first >= 0 &&
            cut.first <= cut.last &&
            cut.last < (ready.value?.track.pointCount ?? 0)
        );
    };
    watch(
        // A shallowRef as a direct watch source would force a full reinstall on every change to the range.
        [() => editing.map.value, () => ready.value?.track, active],
        ([trip, track, showing], _, cleanup) => {
            if (!trip || !track || !showing) return;
            const { viewer } = trip;
            const restore = new Map<string, () => void>();
            let layers: TrimLayers | undefined;
            const update = () => {
                const cut = range.value;
                if (cut && active()) layers?.set(cut.first, cut.last, cut.trim);
            };
            const stopStyle = viewer.onStyleLoad(({ map }) => {
                for (const id of covered) {
                    if (!map.getLayer(id)) continue;
                    const visibility = map.getLayoutProperty(id, 'visibility');
                    if (visibility === 'none') continue;
                    restore.set(id, () => {
                        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
                    });
                    map.setLayoutProperty(id, 'visibility', 'none');
                }
                const colour = (id: string, property: 'line-color' | 'circle-color') => {
                    const value = map.getLayer(id) && map.getPaintProperty(id, property);
                    return typeof value === 'string' ? value : undefined;
                };
                // The viewer keeps the same map through a style reload. Reuse the sampled indices on each slider tick.
                layers ??= installTrimLayers(
                    map,
                    { length: track.pointCount, lat: track.lat, lon: track.lon, starts: new Set(track.starts) },
                    {
                        frames,
                        preview: {
                            track: colour(LINE, 'line-color'),
                            ring: colour(CASING, 'line-color'),
                            start: colour(START, 'circle-color'),
                            end: colour(END, 'circle-color'),
                            before: map.getLayer(CURSOR) ? CURSOR : undefined,
                            available: () => viewer.getMap() === map && !!map.getLayer(LINE),
                        },
                    },
                );
                update();
            });
            const stopRange = watch(range, update);
            cleanup(() => {
                stopRange();
                stopStyle();
                layers?.destroy();
                if (viewer.getMap()) for (const show of restore.values()) show();
            });
        },
        { immediate: true },
    );
}
