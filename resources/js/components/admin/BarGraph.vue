<script setup vapor lang="ts">
// One series over days or months as bars of plain SVG (no chart library): a number for each, an axis from zero and the
// same numbers as a table under it, which is the text alternative.
//
// The plot is one `slider` for assistive technology, like the trip graphs: a single tab stop whose arrow keys move from
// bar to bar and whose value text is the reading, so thirty bars are not thirty stops and none is a target too small for a
// finger. Escape takes the reading away. A pointer reads the bar under it. The drawing is measured and laid out in pixels, so that the corners stay
// round and a bar never grows wider than 24 px.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from '../../i18n';

export interface Point {
    /** The day or month in words, for the reading and the table. */
    label: string;
    /** The same, short enough to stand under the axis. */
    tick: string;
    value: number;
    /** The value as the language writes it. */
    text: string;
}

const props = defineProps<{ title: string; total: string; points: Point[] }>();

const { t, number } = useI18n();

const HEIGHT = 120;
/** How large the reader's letters are beside the browser's usual 16 px. What holds words grows with them. */
const letters = ref(1);
/** Room above the plot for the top label, at its left for the value axis, and below for the dates. */
const TOP = 8;
const left = computed(() => 40 * letters.value);
const below = computed(() => 22 * letters.value);
/** How wide a date under the axis may be. */
const tickWidth = computed(() => 64 * letters.value);

const plot = ref<HTMLElement>();
const width = ref(600);
let observer: ResizeObserver | undefined;

onMounted(() => {
    if (typeof ResizeObserver === 'undefined') return;
    observer = new ResizeObserver(([entry]) => {
        width.value = entry!.contentRect.width || width.value;
        letters.value = Math.max(1, parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1);
    });
    observer.observe(plot.value!);
});
onBeforeUnmount(() => observer?.disconnect());

/** The top of the axis: the first of 2, 4, 10, 20, 40, 100 ... that holds every value, so that half of it is whole. */
const top = computed(() => {
    const highest = Math.max(0, ...props.points.map((point) => point.value));
    for (let unit = 1; ; unit *= 10) {
        const found = [2, 4, 10].map((step) => step * unit).find((step) => step >= highest);
        if (found) return found;
    }
});

const slot = computed(() => (width.value - left.value) / props.points.length);

/** The bars: rounded at the value, square on the baseline, 2 px of air between neighbours. */
const bars = computed(() => {
    const wide = Math.max(1, Math.min(24, slot.value - 2));
    return props.points.map((point, index) => {
        const x = left.value + index * slot.value + (slot.value - wide) / 2;
        // Something is always seen, however small beside the highest.
        const high = point.value > 0 ? Math.max(2, (point.value / top.value) * HEIGHT) : 0;
        const radius = Math.min(4, wide / 2, high);
        const path = high
            ? `M${x} ${TOP + HEIGHT}v${radius - high}q0 ${-radius} ${radius} ${-radius}h${wide - 2 * radius}` +
              `q${radius} 0 ${radius} ${radius}v${high - radius}z`
            : '';
        return { key: index, middle: x + wide / 2, path };
    });
});

/** Every how many bars a date is written, counted back from the last so that today always has one. */
const every = computed(() => Math.max(1, Math.ceil(tickWidth.value / slot.value)));
const ticks = computed(() => {
    const last = props.points.length - 1;
    return bars.value
        .map((bar, index) => ({
            key: bar.key,
            // The last date ends at the plot's edge, not centred on its bar, where half of it would be outside the card.
            x: index === last ? width.value : bar.middle,
            anchor: index === last ? 'end' : 'middle',
            text: props.points[index]!.tick,
        }))
        .filter((_, index) => (last - index) % every.value === 0);
});

/** The bar the keyboard or the pointer is on. */
const at = ref<number | null>(null);
const current = computed(() => at.value ?? props.points.length - 1);
const reading = computed(() => {
    const point = props.points[current.value];
    return point ? `${point.label}: ${point.text}` : '';
});
/** Where the reading stands, as a share of the width: it leans inwards at the ends, so that it never leaves the card. */
const tip = computed(() => {
    const share = ((bars.value[current.value]?.middle ?? 0) / width.value) * 100;
    return { left: `${share}%`, transform: `translateX(-${share}%)` };
});
/** The longest reading. Drawn unseen, it keeps the room that any of them needs over the bars, also where it takes two lines. */
const longest = computed(() =>
    props.points.map((point) => `${point.label}: ${point.text}`).reduce((a, b) => (b.length > a.length ? b : a), ''),
);
const shown = ref(false);

// Another series (months for days, or newly counted totals) has other bars: the place kept is not one of them, so the
// reading goes back to the newest.
watch(
    () => props.points,
    () => {
        at.value = null;
        shown.value = false;
    },
);

function move(to: number) {
    at.value = Math.min(props.points.length - 1, Math.max(0, to));
    shown.value = true;
}

const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };

function key(event: KeyboardEvent) {
    if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(props.points.length - 1);
    else if (event.key in STEPS) move(current.value + STEPS[event.key]!);
    else if (event.key === 'Escape') shown.value = false;
    else return;
    // The arrows would scroll the page; here they move along the graph.
    event.preventDefault();
}

function point(event: PointerEvent) {
    const box = plot.value!.getBoundingClientRect();
    move(Math.floor((event.clientX - box.left - left.value) / slot.value));
}
</script>

<template>
    <section class="admin-graph">
        <h2>{{ title }}</h2>
        <p class="case-note">{{ total }}</p>
        <div
            ref="plot"
            class="graph-plot"
            role="slider"
            tabindex="0"
            aria-orientation="horizontal"
            :aria-label="title"
            aria-valuemin="1"
            :aria-valuemax="points.length"
            :aria-valuenow="current + 1"
            :aria-valuetext="reading"
            @focus="move(current)"
            @blur="shown = false"
            @keydown="key"
            @pointermove="point"
            @pointerdown="point"
            @pointerleave="shown = false"
        >
            <p class="graph-room" aria-hidden="true"><span>{{ longest }}</span></p>
            <svg :height="TOP + HEIGHT + below" width="100%" aria-hidden="true" focusable="false">
                <g v-for="share in [1, 0.5, 0]" :key="share">
                    <line
                        class="graph-line"
                        :x1="left"
                        x2="100%"
                        :y1="TOP + HEIGHT * (1 - share)"
                        :y2="TOP + HEIGHT * (1 - share)"
                    />
                    <text :x="left - 6" :y="TOP + HEIGHT * (1 - share) + 4" text-anchor="end">
                        {{ number(top * share) }}
                    </text>
                </g>
                <path
                    v-for="(bar, index) in bars"
                    :key="bar.key"
                    class="graph-bar"
                    :data-on="(shown && index === current) || undefined"
                    :d="bar.path"
                />
                <text
                    v-for="tick in ticks"
                    :key="tick.key"
                    :x="tick.x"
                    :y="TOP + HEIGHT + 16 * letters"
                    :text-anchor="tick.anchor"
                >
                    {{ tick.text }}
                </text>
            </svg>
            <p v-if="shown" class="graph-tip" :style="tip" aria-hidden="true">{{ reading }}</p>
        </div>
        <details>
            <summary>{{ t('admin.graph.table') }}</summary>
            <table>
                <thead>
                    <tr>
                        <th scope="col">{{ t('admin.graph.date') }}</th>
                        <th scope="col">{{ title }}</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="(item, index) in points" :key="index">
                        <th scope="row">{{ item.label }}</th>
                        <td>{{ item.text }}</td>
                    </tr>
                </tbody>
            </table>
        </details>
    </section>
</template>
