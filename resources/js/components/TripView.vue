<script setup vapor lang="ts">
// Everything the tool shows once a trip is open: the map, the inspector and the graphs in one grid, and the dialog that
// gets the trip out. A visitor who has not opened a file needs none of it, so the page loads this file on demand
// (`createTripViewLoader` in `gpx/trip-view.ts`, started as soon as a file begins to open so that it travels while the file
// is read). It is also where the editing tools are: the inspector shows them, the map draws their handles.
//
// A phone stacks the panes, with the profile directly under the map while drawing. The inspector moves left at 920 px.
// Below that the page scrolls and a play row of our own stands under the map (R49, `css/trip-phone.css`), except while
// editing, and the rest of the inspector is a sheet that the details button lifts over the screen; the sheet belongs to the
// trip, so its state is here: Escape puts it down (unless a dialog is open and takes the key), and while it is up the
// map and the graphs behind it are inert, so that Tab and a screen reader's cursor stay in the sheet. While the trip is
// being edited there is no sheet: the tools are the inspector (`editing` in the grid's classes).
//
// Without `editing` the view is **read-only**: the trip pages of an account's own trip and of a share code (`/turer/{uuid}`,
// `/t/{code}`) show a trip the server holds, which is not a file to edit or keep on this device. Then there are no editing tools,
// no handles, no spike suggestions, no line about a kept copy and no export dialog (those pages offer the server's own GPX).
import { accountPlan } from '../gpx/account-plan';
import { inject, shallowRef, computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import '../../css/trip-phone.css';
import type { TripCursor } from '../gpx/cursor';
import type { Editing } from '../gpx/editing';
import { createExporter } from '../gpx/export';
import { createPlayback } from '../gpx/playback';
import type { SavedCopy } from '../gpx/saved';
import type { Viewer } from '../gpx/viewer';
import { useI18n } from '../i18n';
import { canMove, EASE, PANE_MS } from '../motion';
import { glide } from '../motion-places';
import type { SpeedStyle } from '../units';
import FileOutputHost from './FileOutputHost.vue';
import TripExport from './TripExport.vue';
import TripGraphs from './TripGraphs.vue';
import TripInspector from './TripInspector.vue';
import TripMap from './TripMap.vue';
import TripPlayRow from './TripPlayRow.vue';
import AppDialog from './ui/AppDialog.vue';

// `exportOpen`: the toolbar's export button was pressed; the page owns it, and is told when the dialog closes (`close`).
const props = defineProps<{
    viewer: Viewer;
    cursor: TripCursor;
    /** The editor of the tool's file; left out, the view is read-only. */
    editing?: Editing;
    panel?: typeof import('../gpx/file-editor').Panel;
    keep?: SavedCopy;
    tilesUrl: string;
    satelliteEnabled?: boolean;
    exportOpen?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();

const i18n = useI18n();
const { t } = i18n;

/** The open trip, or null while the next one loads over it (the grid stays, empty). */
const ready = computed(() => (props.viewer.state.value.status === 'ready' ? props.viewer.state.value : null));
// Keep the map and the first click in the same place, including after undoing the last point.
const showGraphs = computed(() => {
    const track = ready.value?.track;
    return track && (track.edit.drawn || (track.line !== 'none' && track.pointCount > 0));
});
const account = inject(accountPlan, null);
const exporter = createExporter(props.viewer, i18n, undefined, () => account?.plan.value?.route.credit);
const tripMap = shallowRef<import('../map/trip-map').TripMap | null>(null);
const extra = ref(false);
watch(
    () => props.exportOpen,
    () => (extra.value = false),
);
// What the map's flyover is doing, for the play row.
const playback = createPlayback();

// How a speed is read. Not stored: a new visit starts as a speed, like everything else on the page.
const speedStyle = ref<SpeedStyle>('speed');

// The sheet of details (below 920 px). A new file, or editing, starts with it down.
const detailsOpen = ref(false);
watch(
    () => (ready.value ? ready.value.file : -1),
    () => void (detailsOpen.value = false),
);
if (props.editing) watch(props.editing.on, () => void (detailsOpen.value = false));

const narrow = ref(false);
const sheetQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 919px)') : null;
const onNarrow = () => void (narrow.value = sheetQuery?.matches ?? false);
const covered = computed(() => detailsOpen.value && narrow.value);

// The sheet slides (R43): up from the row the inspector has under the map, and back to it before it is a row again. `lifted` is
// whether it is drawn as the sheet; the graphs, which it covers, fade by their own `inert` (studio.css).
const lifted = ref(false);
const grid = useTemplateRef<HTMLElement>('grid');
const on = props.editing?.on ?? ref(false);
// Start compact where a phone's recording tools would hide the graph. Turning the phone mid-edit
// keeps the current profile, so a second layout change cannot move the map under the next press.
const compactChoice = ref<boolean>();
const compactStart = ref(false);
watch(
    on,
    (editing) => {
        compactStart.value =
            editing &&
            !props.editing?.recorded &&
            !!window.matchMedia?.('(max-width: 679px), (max-width: 919px) and (max-height: 690px)').matches;
    },
    { immediate: true },
);
const compactGraph = computed(() => compactChoice.value ?? (compactStart.value && !ready.value?.track.edit.drawn));
watch(
    () => ready.value?.file,
    () => (compactChoice.value = undefined),
);

let mapMotion: Animation[] | undefined;

/** Keep the larger map behind the sliding profile. WebGL resizes just once, never on every frame. */
async function toggleGraph() {
    const work = grid.value!;
    const chart = work.querySelector<HTMLElement>('.chart')!;
    const host = work.querySelector<HTMLElement>('.map-host');
    const change = () => (compactChoice.value = !compactGraph.value);
    if (!host || !canMove(chart)) return change();

    const before = host.clientHeight;
    const oldChart = chart.offsetHeight;
    const moving = mapMotion;
    await glide(work.querySelectorAll('.chart, .inspector'), change);
    if (moving) {
        // A second key press during the slide turns the map back where it is.
        for (const animation of moving) animation.reverse();
        return;
    }
    const after = host.clientHeight;
    if (before === after) return;

    // The camera is centred while the controls are pinned to the lower edge.
    const offset = after - before;
    if (offset < 0) host.style.minHeight = before + 'px';
    if (offset > 0) chart.style.minHeight = oldChart + 'px';
    work.classList.add('folding-profile');
    const canvas = tripMap.value?.viewer.getMap()?.getCanvasContainer();
    const parts = [...host.querySelectorAll('.drawing-dock, .kart3d-bottom')];
    if (canvas) parts.push(canvas);
    mapMotion = parts.map((part) => {
        const shift = part === canvas ? offset / 2 : offset;
        const frames = [Math.min(0, -shift), Math.min(0, shift)].map((y) => ({ transform: `translateY(${y}px)` }));
        return part.animate(frames, { duration: PANE_MS, easing: EASE, fill: 'both' });
    });
    await Promise.allSettled(mapMotion.map((animation) => animation.finished));
    for (const animation of mapMotion) animation.cancel();
    mapMotion = undefined;
    host.style.minHeight = chart.style.minHeight = '';
    work.classList.remove('folding-profile');
}

let lowering: Animation | undefined;
watch(detailsOpen, async (open) => {
    // Wanted again on its way down, or the other way about: it turns round from where it is.
    if (lowering) return lowering.reverse();
    const sheet = narrow.value ? (grid.value?.querySelector<HTMLElement>('.inspector') ?? null) : null;
    // What the row was high keeps its place while the sheet is up, or the map would be drawn anew at another size, under a slide.
    if (open && sheet) grid.value!.style.setProperty('--row', `${sheet.getBoundingClientRect().height}px`);
    if (open || !sheet || !canMove(sheet)) return glide(sheet ? [sheet] : [], () => (lifted.value = open));
    // Where the row is, read with the sheet put down for the length of this line: nothing is painted between.
    const [at, scrolled] = [sheet.getBoundingClientRect().top, sheet.scrollTop];
    grid.value!.classList.remove('details');
    const down = sheet.getBoundingClientRect().top - at;
    grid.value!.classList.add('details');
    sheet.scrollTop = scrolled;
    const from = getComputedStyle(sheet).transform;
    lowering = sheet.animate([{ transform: from }, { transform: `translateY(${down}px)` }], {
        duration: PANE_MS,
        easing: EASE,
    });
    await lowering.finished.catch(() => {});
    lowering = undefined;
    lifted.value = detailsOpen.value;
});

/** Escape puts the sheet down, unless a dialog is open: that one takes the key. The focus goes to the button that lifts the
 * sheet, which is on screen in both states (what had it may be hidden once the sheet is down). */
const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !detailsOpen.value || document.querySelector('dialog[open]')) return;
    detailsOpen.value = false;
    void nextTick(() => document.querySelector<HTMLElement>('[data-trip="details"]')?.focus());
};

onMounted(() => {
    onNarrow();
    sheetQuery?.addEventListener('change', onNarrow);
    window.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
    sheetQuery?.removeEventListener('change', onNarrow);
    window.removeEventListener('keydown', onKey);
});
</script>

<template>
    <div
        ref="grid"
        class="work"
        :class="{
            details: lifted,
            editing: on,
            // A phone has no room for the slider and the map beside the panels.
            'map-only': on && (editing?.mapOnly.value || (narrow && editing?.trimming.value)),
            drawn: ready?.track.edit.drawn,
            'no-chart': !showGraphs,
            'compact-graph': showGraphs && compactGraph,
        }"
    >
        <template v-if="ready">
            <TripMap
                @mounted="tripMap = $event"
                :track="ready.track"
                :suggestions="editing ? ready.suggestions : []"
                :cursor="cursor"
                :editing="editing"
                :tiles-url="tilesUrl"
                :satellite-enabled="satelliteEnabled"
                :playback="playback"
                :inert="covered ? '' : undefined"
            />
            <TripPlayRow v-if="!on" :playback="playback" :inert="covered ? '' : undefined" />
            <TripInspector
                :panel="panel"
                :map="tripMap"
                :name="ready.name"
                :track="ready.track"
                :suggestions="editing ? ready.suggestions : []"
                :more-suggestions="editing ? ready.moreSuggestions : false"
                :speed-style="speedStyle"
                :editing="editing"
                :keep="keep"
                :open="detailsOpen"
                @toggle="detailsOpen = !detailsOpen"
                @speed="(style: SpeedStyle) => (speedStyle = style)"
                @place="(metres: number) => cursor.fromGraph(metres)"
            />
            <TripGraphs
                v-if="showGraphs"
                :collapsed="compactGraph"
                @toggle="toggleGraph"
                :track="ready.track"
                :suggestions="editing ? ready.suggestions : []"
                :focused-suggestion="editing?.focusedSuggestion.value ?? null"
                :cursor="cursor"
                :speed-style="speedStyle"
                :smooth-note="editing !== undefined && !editing.recorded"
                :inert="covered ? '' : undefined"
            />
        </template>
    </div>

    <!-- A kept copy that is deleted closes the dialog, so that the note about it (`RestoreNotes`) is read where it says. -->
    <AppDialog v-if="ready && keep" :open="exportOpen ?? false" :title="t('gpx.export.heading')" @close="emit('close')">
        <FileOutputHost
            v-if="extra"
            :map="tripMap"
            :track="ready.track"
            :name="ready.name"
            :original="ready.track.edit.undo ? ready.original : undefined"
        />
        <TripExport
            v-else
            @more="extra = true"
            :has-original="!!ready.original && ready.track.edit.undo > 0"
            :keep="keep"
            :exporter="exporter"
            :name="ready.name"
            :distance-m="ready.track.totals?.distanceM ?? null"
            @removed="emit('close')"
        />
    </AppDialog>
</template>
