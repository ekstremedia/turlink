// A cut shown on the editor's map, for a file (`TrimTool.vue`) and a saved walk. The map has the route already. Hide its
// strokes during a cut so they cannot fill the gaps between the dashes.
import { watch } from 'vue';
import type { Track } from '../gpx/track';
import type { FrameClock } from './link';
import { installTrimLayers, type TrimLayers } from './trim-layers';
import {
    EDIT_HANDLES_LAYER,
    EDIT_LEGS_LAYER,
    SUGGEST_BRIDGE_LAYER,
    SUGGEST_LEGS_LAYER,
    SUGGEST_POINTS_LAYER,
} from './trip-layers';
import type { TripMap } from './trip-map';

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

/** The points `first` to `last`, which are kept when it is a `trim` and taken out otherwise. */
interface Cut {
    first: number;
    last: number;
    trim: boolean;
}

/** What the preview follows. */
interface CutSource {
    map: () => TripMap | null;
    track: () => Track | undefined;
    /** `null` while the ordinary line is to be seen. */
    cut: () => Cut | null;
}

/** Swaps the ordinary line for a preview of the cut while there is one. The camera is left alone. */
export function useCutPreview(source: CutSource, frames?: FrameClock) {
    const shown = () => {
        const cut = source.cut();
        return cut && cut.first >= 0 && cut.first <= cut.last && cut.last < (source.track()?.pointCount ?? 0)
            ? cut
            : null;
    };
    watch(
        // Whether there is a cut, and not the cut itself: a new range must not install the layers again.
        [source.map, source.track, () => shown() !== null],
        ([trip, track, showing], _, cleanup) => {
            if (!trip || !track || !showing) return;
            const { viewer } = trip;
            const restore = new Map<string, () => void>();
            let layers: TrimLayers | undefined;
            const update = () => {
                const cut = shown();
                if (cut) layers?.set(cut.first, cut.last, cut.trim);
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
            const stopRange = watch(source.cut, update);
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
