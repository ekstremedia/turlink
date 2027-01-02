<script setup vapor lang="ts">
// The editor's Trim tool: the slider of saved trips (`TrimStrip.vue`) over the open route, the cut shown on the map, and Use
// and Cancel. Use is one step of undo, so nothing is asked first. It comes on demand (`TripMap.vue`) in place of the
// toolbars, and any change to the trip closes it (`gpx/editing.ts`): the handles stand at the numbers of its points.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue';
import '../../css/edit-trim.css';
import type { Editing } from '../gpx/editing';
import { focusFirst, giveFocus } from '../focus';
import type { Track } from '../gpx/track';
import { useI18n } from '../i18n';
import { useCutPreview } from '../map/cut-preview';
import { PANE_MS } from '../motion';
import type { TrimFix } from '../record/trim';
import TrimStrip from './TrimStrip.vue';

const props = defineProps<{ editing: Editing; track: Track }>();
const { t } = useI18n();
const { trimming, busy } = props.editing;

/** The track this opened with. It eases out after a cut, over the numbers it had. */
const { track } = props;
const known = (value: number | undefined) => (value === undefined || Number.isNaN(value) ? null : value);
const starts = new Set(track.starts);
const fixes = Array.from({ length: track.pointCount }, (_, i): TrimFix => ({
    lat: track.lat[i]!,
    lon: track.lon[i]!,
    ele: known(track.ele[i]),
    t: known(track.timeMs?.[i]),
    speed: known(track.speed?.[i]),
    gap: i > 0 && starts.has(i),
}));

const from = ref<number | null>(null);
const to = ref<number | null>(null);
const root = useTemplateRef<HTMLElement>('root');
const strip = useTemplateRef<{ measured: unknown }>('strip');
const ready = computed(() => (from.value !== null || to.value !== null) && !!strip.value?.measured && !busy.value);

useCutPreview({
    map: () => props.editing.map.value,
    track: () => track,
    cut: () => (trimming.value ? { first: from.value ?? 0, last: to.value ?? fixes.length - 1, trim: true } : null),
});

/** The whole route beside or above this card: both ends are to be seen before one is moved. */
function frame() {
    const map = props.editing.map.value?.viewer.getMap();
    if (!map || !root.value || !trimming.value) return;
    const [west, east] = [track.lon.reduce((a, b) => Math.min(a, b)), track.lon.reduce((a, b) => Math.max(a, b))];
    const [south, north] = [track.lat.reduce((a, b) => Math.min(a, b)), track.lat.reduce((a, b) => Math.max(a, b))];
    const box = map.getContainer().getBoundingClientRect();
    const card = root.value.getBoundingClientRect();
    const beside = box.right - card.right > box.width / 3;
    const [left, bottom] = beside ? [card.right - box.left, 0] : [0, box.bottom - card.top];
    // A low map leaves little above the card: the edges give way before the route does.
    const edge = Math.min(48, Math.max(8, (box.height - bottom) / 6));
    map.fitBounds(
        [
            [west, south],
            [east, north],
        ],
        {
            padding: { top: edge, left: left + edge, right: edge, bottom: bottom + edge },
            bearing: map.getBearing(),
            pitch: map.getPitch(),
            maxZoom: 17,
            duration: PANE_MS,
        },
    );
}

/** The button is off while the cut is made. The map takes the focus once it is (`TripMap.vue`); refused, it comes back here. */
async function use(event: MouseEvent) {
    const button = event.currentTarget as HTMLElement;
    if (await props.editing.trimTo(from.value, to.value)) return;
    await nextTick();
    giveFocus([() => button]);
}
function cancel() {
    props.editing.endTrim();
}
/** Escape, wherever the focus is, unless something that is open over the map takes it. */
function key(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !trimming.value || document.querySelector('dialog[open], :popover-open')) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
}

let framing = 0;
onMounted(() => {
    window.addEventListener('keydown', key, true);
    focusFirst(['[data-testid="trim-handle-from"]'], { preventScroll: true });
    // On a phone the map takes the stage with this card, and has its new size a frame later.
    framing = requestAnimationFrame(() => (framing = requestAnimationFrame(frame)));
});
onBeforeUnmount(() => {
    window.removeEventListener('keydown', key, true);
    cancelAnimationFrame(framing);
});
</script>

<template>
    <div ref="root" class="edit-trim" role="group" :aria-label="t('gpx.edit.trim')" data-edit="trim-card">
        <TrimStrip ref="strip" v-model:from="from" v-model:to="to" :fixes="fixes" />
        <div class="edit-trim-end">
            <button type="button" class="btn outline" data-edit="trim-cancel" @click="cancel">
                {{ t('trim.cancel') }}
            </button>
            <button type="button" class="btn primary" data-edit="trim-use" :disabled="!ready" @click="use">
                {{ t('gpx.edit.trim_use') }}
            </button>
        </div>
    </div>
</template>
