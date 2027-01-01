<script setup vapor lang="ts">
// The graph area of the open trip: one tab for each graph the trip has (height when the
// file has heights, and speed, heart rate, cadence and temperature only when the file has them), the reading at the
// cursor on the right of the tabs, and the chosen graph under them. A planned route, or a file with no times and no
// sensors, has the height tab alone; a file with nothing to plot says so where the graph would be.
//
// The cursor is the page's one (`gpx/cursor.ts`), shared with the map: moving it on a graph moves it on the map, and
// the graph that is switched to reads the same place. Only the graph in view is built, which is also less work than
// drawing five of them for a file with sensors. What the graphs have in common is said once here: how to read them
// (for assistive technology: the slider describes itself with it) and where the track is broken.
//
// Folded, the plot gives way to a native distance slider on the same cursor, which a file with nothing to plot has
// always. Keep the active tab here while its plot is unmounted so no path or axes are drawn for the miniature view.
//
// The tabs are the WAI-ARIA tabs pattern with automatic activation: one tab stop for the list (the chosen tab), the
// arrow keys, Home and End move between tabs and choose the one they land on.
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import '../../css/trip-graphs.css';
import type { TripCursor } from '../gpx/cursor';
import { moveOnGraph, useGraphReading } from '../gpx/graph-controls';
import { graphSpecs, readingAt } from '../gpx/series';
import { hasHeights, shownHeights, type Suggestion, type Track } from '../gpx/track';
import { useI18n } from '../i18n';
import { useLeaving } from '../motion';
import { formattersFor, type SpeedStyle } from '../units';
import TripGraph from './TripGraph.vue';
import AppIcon from './ui/AppIcon.vue';

// The likely GPS spikes are marked on every graph (see `TripGraph.vue`), the one in focus stronger. In the tool
// (`smoothNote`) one line says that the graphs are smoothed and that the file is not changed (R48).
const props = defineProps<{
    track: Track;
    cursor: TripCursor;
    speedStyle: SpeedStyle;
    suggestions: Suggestion[];
    focusedSuggestion: number | null;
    smoothNote?: boolean;
    collapsed?: boolean;
}>();
const emit = defineEmits<{ toggle: [] }>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });
const total = computed(() => props.track.totals?.distanceM ?? 0);
// One point can have a height, but there is no distance axis to draw until a leg exists.
const waiting = computed(() => props.track.edit.drawn && !props.track.totals?.distanceM);
const specs = computed(() => (waiting.value ? [] : graphSpecs(props.track, props.speedStyle)));
/** A file with a line and nothing to plot along it. The slider is then the way to a place for the keyboard. */
const flat = computed(() => !props.track.edit.drawn && !!total.value && !specs.value.length);
const toggle = useTemplateRef<HTMLButtonElement>('toggle');
const toggleLabel = computed(() => t(props.collapsed ? 'gpx.graph.expand' : 'gpx.graph.collapse'));
const { shown: full, leaving: folding } = useLeaving(
    () => !props.collapsed,
    useTemplateRef<HTMLElement>('full'),
    () => toggle.value,
);
const { shown: mini, leaving: unfolding } = useLeaving(
    () => props.collapsed || flat.value,
    useTemplateRef<HTMLElement>('mini'),
    () => toggle.value,
);
const distance = computed(() => Math.min(total.value, Math.max(0, props.cursor.distance.value ?? 0)));
const spoken = useGraphReading(props.cursor, () => (mini.value ? units.distance(distance.value) : ''));
const progress = computed(() => (total.value ? distance.value / total.value : 0));

/** The native range handles a finger, a mouse and keys. Only user input should pick a point in Edit. */
function scrub(event: Event) {
    props.cursor.fromGraph((event.target as HTMLInputElement).valueAsNumber);
}

const breaks = computed(() => props.track.starts.length - 1);

// The place of the chosen tab, not its name: reading a speed as a pace swaps the speed graph for the pace graph,
// and the visitor, who is looking at that graph, should still be looking at it.
const chosen = ref(0);
const index = computed(() => Math.min(chosen.value, specs.value.length - 1));
const current = computed(() => specs.value[index.value]);

/** Show the whole distance of a drawing until the cursor takes over. */
const readout = computed(() => {
    const track = props.track;
    if (waiting.value) {
        const height = track.pointCount === 1 ? shownHeights(track)[0] : undefined;
        return height !== undefined && Number.isFinite(height)
            ? `${units.distance(0)} · ${units.measure('height', height)}`
            : units.distance(0);
    }
    const spec = current.value;
    const at = spec ? readingAt(props.track, spec, props.cursor.distance.value) : null;
    if (!spec || !at) return track.edit.drawn && track.totals ? units.distance(track.totals.distanceM) : '';
    const value = Number.isNaN(at.value) ? t('gpx.graph.unknown') : units.measure(spec.measure, at.value);
    return `${units.distance(at.distanceM)} · ${value}`;
});

const tabs = useTemplateRef<HTMLElement>('tabs');

// Reopening a narrow tab strip must reveal its selection without scrolling the whole page.
watch(
    tabs,
    (strip) => {
        const selected = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
        if (strip && selected && chosen.value > 0 && strip.scrollWidth > strip.clientWidth) {
            strip.scrollLeft += selected.getBoundingClientRect().right - strip.getBoundingClientRect().right;
        }
    },
    { flush: 'post' },
);

/** The arrow keys, Home and End choose another tab and move the focus onto it. */
function key(event: KeyboardEvent) {
    const last = specs.value.length - 1;
    const to: Record<string, number> = {
        ArrowRight: index.value === last ? 0 : index.value + 1,
        ArrowLeft: index.value === 0 ? last : index.value - 1,
        Home: 0,
        End: last,
    };
    const next = to[event.key];
    if (next === undefined) return;
    event.preventDefault();
    chosen.value = next;
    // The tab that was chosen is the one with `tabindex="0"`, but a button can be focused whatever its tabindex.
    void nextTick(() => tabs.value?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus());
}
</script>

<template>
    <div class="chart" data-graphs="chart">
        <div v-if="mini" ref="mini" class="profile-slider comes from-above" :inert="unfolding">
            <span>{{ units.distance(distance) }}</span>
            <input
                type="range"
                data-graph="slider"
                min="0"
                :max="total"
                step="any"
                :disabled="!total"
                :value="distance"
                :aria-label="t('gpx.totals.distance')"
                :aria-valuetext="spoken"
                @keydown="moveOnGraph($event, cursor, total)"
                :style="{ '--progress': progress * 100 + '%' }"
                @input="scrub"
            />
            <span>{{ units.distance(total) }}</span>
        </div>
        <div v-if="full" ref="full" class="profile-body comes from-below" :inert="folding">
            <div v-if="!flat" class="chart-head">
                <div
                    v-if="specs.length > 0"
                    ref="tabs"
                    role="tablist"
                    :aria-label="t('gpx.graph.tabs')"
                    class="tabs"
                    @keydown="key"
                >
                    <button
                        v-for="(spec, i) in specs"
                        :id="`gpx-graph-tab-${spec.id}`"
                        :key="spec.id"
                        type="button"
                        role="tab"
                        aria-controls="gpx-graph-panel"
                        :aria-selected="i === index"
                        :tabindex="i === index ? 0 : -1"
                        :data-graph-tab="spec.id"
                        @click="chosen = i"
                    >
                        {{
                            track.edit.drawn && spec.id === 'elevation'
                                ? t('gpx.draw.profile')
                                : t(`gpx.graph.${spec.id}.heading`)
                        }}
                    </button>
                </div>
                <h2 v-else-if="track.edit.drawn" class="profile-heading">{{ t('gpx.draw.profile') }}</h2>
                <p class="readout" data-graph="readout">{{ readout }}</p>
            </div>
            <div v-if="waiting" class="profile-guide" data-graph="guide">
                <p>{{ track.pointCount ? t('gpx.draw.profile_next') : t('gpx.draw.profile_empty') }}</p>
            </div>
            <TripGraph
                v-if="current"
                :track="track"
                :cursor="cursor"
                :spec="current"
                :suggestions="suggestions"
                :focused-suggestion="focusedSuggestion"
            />
            <p
                v-if="!waiting && track.line !== 'none' && !hasHeights(track)"
                :class="specs.length > 0 ? 'graph-note' : 'no-data'"
                data-graph="no-heights"
            >
                <template v-if="track.edit.drawn">{{ t('gpx.graph.no_heights_drawn') }}</template>
                <template v-else>{{ t('gpx.graph.no_heights') }}</template>
            </p>
            <template v-if="specs.length > 0">
                <!-- What the slider says about itself: a tip for the pointer is the crosshair, so this
                     one is for assistive technology. -->
                <p id="gpx-graph-hint" class="sr-only">{{ t('gpx.graph.hint') }}</p>
                <p v-if="breaks > 0" class="graph-note">{{ t('gpx.graph.breaks', { count: units.count(breaks) }) }}</p>
            </template>
            <!-- A file with times has speeds: only a recording is smoothed, a planned or drawn line is shown as it is. -->
            <p v-if="smoothNote && track.speed" class="graph-note" data-testid="gpx-smooth-note">
                {{ t('gpx.smooth_note') }}
            </p>
        </div>
        <button
            ref="toggle"
            class="square profile-toggle"
            type="button"
            data-graph="toggle"
            :aria-expanded="!collapsed"
            :aria-label="toggleLabel"
            :title="toggleLabel"
            @click="emit('toggle')"
        >
            <AppIcon name="chevron-down" />
        </button>
    </div>
</template>
