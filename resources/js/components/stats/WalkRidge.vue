<script setup lang="ts">
// One slider is the whole target. On a phone the readout, outside the drawing, opens the chosen date.
import { computed, ref } from 'vue';
import { useLeaving } from '../../motion';
import type { Measure, Peak } from '../../stats/calendar';

const props = defineProps<{
    peaks: Peak[];
    measure: Measure;
    label: string;
    description: string;
    day: string;
    names: string[];
    ticks: { i: number; text: string }[];
    values: string[];
}>();
const selected = defineModel<number>({ required: true });
const emit = defineEmits<{ open: [index: number] }>();
const plot = ref<HTMLElement>();
const step = computed(() => 1000 / props.peaks.length);
const active = computed(() => props.peaks.flatMap((p, i) => (p.values ? [i] : [])));
const mountains = computed(() => {
    const max = Math.max(1, ...props.peaks.map((p) => p.values?.[props.measure] ?? 0));
    return active.value
        .map((i) => {
            const value = props.peaks[i]!.values![props.measure];
            const x = step.value * (i + 0.5);
            const height = value ? 8 + (164 * value) / max : 0;
            const y = 192 - height;
            const w = Math.min(214, step.value * 1.15 + height * 0.91);
            const left = x - w * (1 + 0.13 * Math.sin(i)),
                right = x + w * 0.94;
            // Both silhouettes meet exactly at the reading. Smaller peaks are drawn in front.
            const path = `M${left},192 L${x - w * 0.52},${y + height * 0.62} ${x - w * 0.39},${y + height * 0.55} ${x - w * 0.21},${y + height * 0.23} ${x - w * 0.13},${y + height * 0.18} ${x},${y} ${x + w * 0.24},${y + height * 0.32} ${x + w * 0.32},${y + height * 0.36} ${x + w * 0.58},${y + height * 0.72} ${right},192`;
            const shade = `M${x},${y} l${-w * 0.08},${height * 0.36} ${w * 0.11},${height * 0.1} ${-w * 0.21},${height * 0.54} H${right} L${x + w * 0.58},${y + height * 0.72} ${x + w * 0.32},${y + height * 0.36} ${x + w * 0.24},${y + height * 0.32} Z`;
            return { i, x, y, path, shade, value };
        })
        .sort((a, b) => a.y - b.y);
});
const selector = ref<HTMLElement | null>(null);
const { shown: marker, leaving } = useLeaving(() => mountains.value.find((p) => p.i === selected.value), selector);
const index = computed(() => Math.max(0, active.value.indexOf(selected.value)));
const reading = (i: number) => props.names[i] + ' · ' + props.values[i];
const daylight = computed(() => {
    if (!props.day) return 25;
    // A seasonal illustration at 60° N, independent of any location or recording.
    const n = (Date.parse(props.day) - Date.parse(props.day.slice(0, 4) + '-01-01')) / 86400000;
    return 25 + 12 * Math.cos((2 * Math.PI * (n - 355)) / 365);
});
function point(e: PointerEvent) {
    if (!plot.value || !active.value.length) return;
    if (e.pointerType !== 'mouse' && e.type === 'pointermove' && !e.buttons) return;
    const box = plot.value.getBoundingClientRect();
    const at = ((e.clientX - box.left) * props.peaks.length) / box.width - 0.5;
    selected.value = active.value.reduce((best, i) => (Math.abs(i - at) < Math.abs(best - at) ? i : best));
}
function key(e: KeyboardEvent) {
    const last = active.value.length - 1;
    if (last < 0) return;
    const delta = ['ArrowRight', 'ArrowUp'].includes(e.key) ? 1 : ['ArrowLeft', 'ArrowDown'].includes(e.key) ? -1 : 0;
    if (delta) {
        const next = selected.value < 0 ? (delta < 0 ? last : 0) : Math.max(0, Math.min(last, index.value + delta));
        selected.value = active.value[next]!;
    } else if (e.key === 'Home' || e.key === 'End') selected.value = active.value[e.key === 'Home' ? 0 : last]!;
    else if (e.key === 'Escape') selected.value = -1;
    else if (e.key === 'Enter' && selected.value >= 0) emit('open', selected.value);
    else return;
    e.preventDefault();
}
</script>
<template>
    <div
        class="walk-ridge"
        data-testid="stats-ridge"
        ref="plot"
        role="slider"
        tabindex="0"
        :aria-label="label"
        aria-describedby="ridge-help"
        aria-valuemin="0"
        :aria-valuemax="Math.max(0, active.length - 1)"
        :aria-valuenow="index"
        :aria-valuetext="selected < 0 ? description : reading(selected)"
        @keydown="key"
        @pointerdown="point"
        @pointermove="point"
        @pointerleave="
            (e) => {
                if (e.pointerType === 'mouse') selected = -1;
            }
        "
        @pointerup="
            (e) => {
                if (e.pointerType === 'mouse' && selected >= 0 && e.button === 0) emit('open', selected);
            }
        "
    >
        <svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
            <defs>
                <linearGradient id="ridge-haze" x2="0" y2="1">
                    <stop stop-color="var(--dawn)" stop-opacity="0" />
                    <stop offset=".55" stop-color="var(--dawn)" stop-opacity=".18" />
                    <stop offset="1" stop-color="var(--dawn)" stop-opacity=".65" />
                </linearGradient>
                <linearGradient id="ridge-rock" x2=".2" y2="1">
                    <stop stop-color="var(--summit)" />
                    <stop offset="1" stop-color="var(--foothills)" />
                </linearGradient>
                <linearGradient id="ridge-sky">
                    <stop stop-color="var(--night)" />
                    <stop :offset="daylight / 100" stop-color="var(--dawn)" />
                    <stop offset=".5" stop-color="var(--noon)" />
                    <stop :offset="1 - daylight / 100" stop-color="var(--dawn)" />
                    <stop offset="1" stop-color="var(--night)" />
                </linearGradient>
            </defs>
            <rect width="1000" height="192" :fill="day ? 'url(#ridge-sky)' : 'url(#ridge-haze)'" />
            <g v-for="m in mountains" :key="m.i">
                <path
                    v-if="m.y < 192"
                    :d="m.path"
                    fill="url(#ridge-rock)"
                    stroke="var(--rim)"
                    stroke-width="1.2"
                    vector-effect="non-scaling-stroke"
                />
                <path v-if="m.y < 192" :d="m.shade" fill="var(--base)" opacity=".3" />
                <path
                    v-else
                    :d="`M${m.x - 5},190h10`"
                    :stroke="m.value === null ? 'var(--muted)' : 'var(--accent)'"
                    stroke-width="4"
                />
            </g>
            <path d="M0 192H1000" stroke="var(--edge)" vector-effect="non-scaling-stroke" />
        </svg>
        <span
            ref="selector"
            :inert="leaving"
            v-if="marker"
            class="ridge-selector comes"
            :style="{ left: marker.x / 10 + '%', top: marker.y / 2 + '%' }"
        ></span>
    </div>
    <div class="ridge-ticks" aria-hidden="true">
        <span v-for="tick in ticks" :key="tick.i" :style="{ left: ((tick.i + 0.5) * step) / 10 + '%' }">{{
            tick.text
        }}</span>
    </div>
    <p class="sr-only" id="ridge-help">{{ description }}</p>
    <div class="sr-only">
        <table>
            <caption>
                {{ label }}
            </caption>
            <tbody>
                <tr v-for="(name, i) in names" :key="i">
                    <th scope="row">{{ name }}</th>
                    <td>{{ values[i] }}</td>
                </tr>
            </tbody>
        </table>
    </div>
</template>
