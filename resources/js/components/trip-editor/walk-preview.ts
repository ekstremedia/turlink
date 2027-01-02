// A saved walk's cut on the map, while the inspector has a range.
import type { FrameClock } from '../../map/link';
import { useCutPreview } from '../../map/cut-preview';
import type { createWalkDraft } from './walk-draft';

/** Swap the ordinary walk for a preview of the range. GPS spikes have their own bridge preview. */
export function useWalkPreview({ editing, range, ready }: ReturnType<typeof createWalkDraft>, frames?: FrameClock) {
    useCutPreview(
        {
            map: () => editing.map.value,
            track: () => ready.value?.track,
            cut: () => (editing.focusedSuggestion.value === null ? range.value : null),
        },
        frames,
    );
}
