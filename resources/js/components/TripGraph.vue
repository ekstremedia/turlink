<script setup vapor lang="ts">
// One graph of a value along the trip (height, speed, heart rate, ...), drawn as plain SVG (no chart
// library) from the geometry in `gpx/graph.ts`. A pointer, a finger or the arrow keys move a cursor along
// the track; what the graph says there is the slider's value text, and `TripGraphs` writes it beside the tabs.
//
// The drawing is stretched to the size of its box, so everything that must keep its shape
// (the axis labels, the cursor's dot) is HTML laid over it. The graph is one `slider` for assistive
// technology: it is focusable, its value is the distance and its value text is the reading, so a
// screen reader announces "Height 1 651 m at 5.2 km" on every key press without a live region. While the map plays,
// it is told once a second.
//
// It is the panel of the tab that names it (`TripGraphs`): one graph is shown at a time, and the cursor is the
// page's one (`gpx/cursor.ts`), so a graph that is switched to reads the same distance the last one did and the
// map marks. Moving it here moves it on the map, and the map's playback moves it here, once per animation frame,
// through the same signal.
import { storyKey } from '../trips/story';
import { computed, inject, ref } from 'vue';
import type { TripCursor } from '../gpx/cursor';
import { moveOnGraph, useGraphReading } from '../gpx/graph-controls';
import { GRAPH_HEIGHT, GRAPH_WIDTH, computedPaths, graphOf, pointInGraph, suggestionSpan } from '../gpx/graph';
import { readingAt, type GraphSpec } from '../gpx/series';
import type { Suggestion, Track } from '../gpx/track';
import { useI18n } from '../i18n';
import { formattersFor } from '../units';

// `suggestions` are the likely GPS spikes of this trip (`SuggestionList.vue` offers to remove them): each is marked on
// the graph as a band, stronger for the one the visitor is looking at (`focusedSuggestion`, the `first` of it).
const props = defineProps<{
    track: Track;
    cursor: TripCursor;
    spec: GraphSpec;
    suggestions: Suggestion[];
    focusedSuggestion: number | null;
}>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });

const story = inject(storyKey, null);
const stops = computed(() =>
    props.spec.id === 'elevation'
        ? (story?.trip.value?.places ?? []).map(
              (p) => Math.min(1, p.along_m / Math.max(1, props.track.totals?.distanceM ?? 1)) * GRAPH_WIDTH,
          )
        : [],
);
const graph = computed(() => graphOf(props.track, props.spec.series));
/** The stretches of the height line that are computed heights, for the height graph alone (no other value is ever computed). */
const computedLines = computed(() =>
    props.spec.id === 'elevation' ? computedPaths(props.track, graph.value, props.spec.series) : [],
);
/** The suggestions' stretches of the graph, in the graph's own units. */
const bands = computed(() =>
    props.suggestions.map((suggestion) => {
        const { from, to } = suggestionSpan(props.track, suggestion, graph.value);
        return { first: suggestion.first, x: from * GRAPH_WIDTH, width: (to - from) * GRAPH_WIDTH };
    }),
);

const plot = ref<HTMLElement>();
const shared = props.cursor;
/** Metres along the track the cursor is at; null until the visitor first points or presses a key. */
const cursor = shared.distance;

const reading = computed(() => readingAt(props.track, props.spec, cursor.value));
const point = computed(() => {
    const at = reading.value;
    return at ? { index: at.index, ...pointInGraph(props.track, graph.value, props.spec.series, at.index) } : null;
});
/** What the graph says at the cursor, in words, for a screen reader. Empty before there is a cursor. */
const sentence = computed(() => {
    const at = reading.value;
    if (!at) return '';
    const distance = units.distance(at.distanceM);
    const name = t(`gpx.graph.${props.spec.id}.name`);
    return Number.isNaN(at.value)
        ? t('gpx.graph.readout_unknown', { name, distance })
        : t('gpx.graph.readout', { name, value: units.measure(props.spec.measure, at.value), distance });
});

const heard = useGraphReading(shared, () => ({
    at: Math.round(cursor.value ?? 0),
    words: sentence.value || undefined,
}));

const percent = (fraction: number) => `${(fraction * 100).toFixed(2)}%`;

function setCursor(fraction: number, chosen: boolean) {
    shared.fromGraph(Math.min(1, Math.max(0, fraction)) * graph.value.distanceM, chosen);
}

/**
 * Points the cursor at the place under the pointer. It is a pick (what editing selects a point for) when the
 * pointer is pressed, a press or a finger's drag, and only a pass-over when no button is down.
 */
function moveToPointer(event: PointerEvent, pressed = event.buttons !== 0) {
    const box = plot.value!.getBoundingClientRect();
    if (box.width > 0) setCursor((event.clientX - box.left) / box.width, pressed);
}

function press(event: PointerEvent) {
    // A finger that starts on the graph keeps its drag even when it slides off the edge.
    plot.value!.setPointerCapture?.(event.pointerId);
    moveToPointer(event, true);
}

function focused() {
    // Tabbing in puts the cursor at the start, so the readout appears with the focus.
    // Focus alone picks nothing: a keyboard visitor tabbing past the graph must not select the first point.
    if (cursor.value === null) shared.fromGraph(0, false);
}
</script>

<template>
    <section
        id="gpx-graph-panel"
        role="tabpanel"
        class="graph"
        :aria-labelledby="`gpx-graph-tab-${spec.id}`"
        :data-graph-id="spec.id"
    >
        <div class="plot-wrap">
            <div class="y-axis" aria-hidden="true">
                <span v-for="tick in graph.valueTicks" :key="tick.value" :style="{ top: percent(tick.at) }">
                    {{ units.measure(spec.measure, tick.value) }}
                </span>
            </div>
            <div
                ref="plot"
                role="slider"
                tabindex="0"
                aria-orientation="horizontal"
                aria-describedby="gpx-graph-hint"
                data-graph="plot"
                :aria-label="
                    t('gpx.graph.label', {
                        name:
                            track.edit.drawn && spec.id === 'elevation'
                                ? t('gpx.draw.profile')
                                : t(`gpx.graph.${spec.id}.heading`),
                    })
                "
                aria-valuemin="0"
                :aria-valuemax="Math.round(graph.distanceM)"
                :aria-valuenow="heard.at"
                :aria-valuetext="heard.words"
                class="plot"
                @pointerdown="press"
                @pointermove="moveToPointer"
                @keydown="moveOnGraph($event, shared, graph.distanceM)"
                @focus="focused"
            >
                <svg
                    :viewBox="`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                    focusable="false"
                >
                    <defs>
                        <linearGradient id="gpx-graph-area" x1="0" x2="0" y1="0" y2="1">
                            <stop stop-color="currentColor" stop-opacity=".43" />
                            <stop offset="1" stop-color="currentColor" stop-opacity=".035" />
                        </linearGradient>
                    </defs>
                    <line
                        v-for="tick in graph.valueTicks"
                        :key="tick.value"
                        class="grid-line"
                        x1="0"
                        :x2="GRAPH_WIDTH"
                        :y1="tick.at * GRAPH_HEIGHT"
                        :y2="tick.at * GRAPH_HEIGHT"
                        vector-effect="non-scaling-stroke"
                    />
                    <!-- A likely GPS spike: the stretch it takes, and a line at its start that stays visible when the
                         stretch is thinner than a pixel. -->
                    <g v-for="band in bands" :key="`s${band.first}`" data-suggestion="" :data-first="band.first">
                        <rect
                            class="band"
                            :x="band.x"
                            y="0"
                            :width="band.width"
                            :height="GRAPH_HEIGHT"
                            :fill-opacity="focusedSuggestion === band.first ? 0.4 : 0.15"
                        />
                        <line
                            class="band-edge"
                            :x1="band.x"
                            :x2="band.x"
                            y1="0"
                            :y2="GRAPH_HEIGHT"
                            :stroke-width="focusedSuggestion === band.first ? 4 : 2"
                            vector-effect="non-scaling-stroke"
                        />
                    </g>
                    <path v-for="(area, i) in graph.areas" :key="`a${i}`" :d="area" fill="url(#gpx-graph-area)" />
                    <path
                        v-for="(line, i) in graph.lines"
                        :key="`l${i}`"
                        :d="line"
                        class="line"
                        data-run=""
                        stroke-width="2"
                        vector-effect="non-scaling-stroke"
                    />
                    <!-- Stretches whose heights were worked out and not recorded (a drawn route's, the terrain's)
                         are drawn over the line, dashed. -->
                    <path
                        v-for="(line, i) in computedLines"
                        :key="`k${i}`"
                        :d="line"
                        class="computed"
                        data-computed=""
                        stroke-width="3"
                        stroke-dasharray="6 4"
                        vector-effect="non-scaling-stroke"
                    />
                    <line
                        v-for="(x, index) in stops"
                        :key="'stop' + index"
                        :x1="x"
                        :x2="x"
                        y1="0"
                        :y2="GRAPH_HEIGHT * 0.12"
                        stroke="currentColor"
                        stroke-width="2"
                        vector-effect="non-scaling-stroke"
                        data-stop=""
                    />
                    <!-- A value off the axis leaves the box: a short mark on the edge it left by says the line was cut. -->
                    <line
                        v-for="(mark, i) in graph.clipped"
                        :key="`c${i}`"
                        class="clipped"
                        data-clipped=""
                        :data-edge="mark.edge"
                        :x1="mark.at * GRAPH_WIDTH"
                        :x2="mark.at * GRAPH_WIDTH"
                        :y1="mark.edge === 'top' ? 0 : GRAPH_HEIGHT"
                        :y2="mark.edge === 'top' ? 10 : GRAPH_HEIGHT - 10"
                        stroke-width="3"
                        vector-effect="non-scaling-stroke"
                    />
                    <line
                        v-for="(at, i) in graph.breaks"
                        :key="i"
                        class="break"
                        data-break=""
                        :x1="at * GRAPH_WIDTH"
                        :x2="at * GRAPH_WIDTH"
                        y1="0"
                        :y2="GRAPH_HEIGHT"
                        stroke-dasharray="4 4"
                        vector-effect="non-scaling-stroke"
                    />
                </svg>
                <template v-if="point">
                    <div data-graph="cursor" class="marker" :style="{ left: percent(point.x) }"></div>
                    <div
                        v-if="point.y !== null"
                        data-graph="dot"
                        class="marker-dot"
                        :style="{ left: percent(point.x), top: percent(point.y) }"
                    ></div>
                </template>
            </div>
            <div class="x-axis" aria-hidden="true">
                <span v-for="tick in graph.distanceTicks" :key="tick.value" :style="{ left: percent(tick.at) }">
                    {{ units.distance(tick.value) }}
                </span>
            </div>
        </div>
        <p v-if="computedLines.length > 0" class="graph-note warn" data-graph="computed-note">
            <template v-if="track.edit.drawn">{{ t('gpx.graph.computed_drawn') }}</template>
            <template v-else>{{ t('gpx.graph.computed') }}</template>
        </p>
    </section>
</template>
