<script setup vapor lang="ts">
// A distance scale over the selected public route. The cursor moves independently of the map camera.
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { distanceKmText, metresText } from '../../record/format';
import { profileLevel } from '../../record/profile';
import type { ProfileSample } from '../../routes/contract';
import { profileLine } from '../../routes/profile-line';
import HeightProfile from '../map/HeightProfile.vue';

const props = defineProps<{
    samples: ProfileSample[];
    line: [number, number][];
    total: number;
    returns: boolean;
    view: MapView;
    /** Span the route card, marking the heights of its endpoints and summit. */
    edge?: boolean;
}>();
const { t, number } = useI18n();
const distance = (m: number) => (m < 1000 ? metresText(m, number) : distanceKmText(m, number));
const plot = computed(() => {
    const samples = props.samples.map(([, height]) => height);
    const start = props.samples[0]![0];
    const end = props.samples.at(-1)![0];
    const fractions = props.samples.map(([at]) => (at - start) / (end - start));
    const high = Math.max(...samples);
    return {
        profile: { state: 'drawn' as const, samples },
        fractions,
        start,
        end,
        low: Math.min(...samples),
        high,
        summit: fractions[samples.indexOf(high)]!,
    };
});

const active = ref(false);
const position = ref(0);
const handle = useTemplateRef<HTMLInputElement>('handle');
// A tap leaves the reading visible. Some touch browsers never focus the range, so blur alone cannot dismiss it.
watch(active, (visible, _, cleanup) => {
    if (!visible) return;
    const away = (event: PointerEvent) => {
        if (event.target !== handle.value) active.value = false;
    };
    document.addEventListener('pointerdown', away, true);
    cleanup(() => document.removeEventListener('pointerdown', away, true));
});

function point(event: PointerEvent) {
    const { left, width } = (event.currentTarget as HTMLElement).getBoundingClientRect();
    if (width <= 0) return;
    position.value = Math.min(1, Math.max(0, (event.clientX - left) / width));
    active.value = true;
}

// The map follows every bend of the displayed line, even when the chart needs fewer samples.
const path = computed(() => profileLine(props.line));
const reading = computed(() => {
    const { start, end, low, high, fractions } = plot.value;
    const x = position.value;
    const i = Math.max(
        1,
        fractions.findIndex((at) => at >= x),
    );
    const a = props.samples[i - 1]!;
    const b = props.samples[i]!;
    const fraction = (x - fractions[i - 1]!) / (fractions[i]! - fractions[i - 1]!);
    const height = a[1] + (b[1] - a[1]) * fraction;
    const at = start + x * (end - start);
    const progress = at / props.total;
    return {
        progress: props.returns ? 2 * Math.min(progress, 1 - progress) : progress,
        level: profileLevel(height, low, high),
        text: distance(at) + ' · ' + metresText(height, number),
    };
});

// Only one marker and one camera listener for an entire pass across the graph.
watch(
    () => (active.value ? props.view.live()?.map : null),
    (map, _, cleanup) => {
        if (!map?.project || !map.getContainer) return;
        const dot = document.createElement('span');
        dot.className = 'route-profile-point';
        dot.dataset.testid = 'route-profile-point';
        dot.ariaHidden = 'true';
        map.getContainer().append(dot);
        const move = () => {
            const location = path.value?.at(reading.value.progress);
            dot.hidden = !location;
            if (!location) return;
            const { x, y } = map.project(location);
            dot.style.transform = `translate(${x}px, ${y}px)`;
        };
        const stop = watch([reading, path], move, { immediate: true });
        map.on('move', move);
        cleanup(() => {
            stop();
            map.off('move', move);
            dot.remove();
        });
    },
);
</script>

<template>
    <div class="route-profile" :class="{ 'route-terrain': edge }" data-testid="route-profile">
        <div v-if="!edge" class="route-profile-top">
            <strong>{{ t('map.profile.label') }}</strong>
            <span data-testid="route-profile-readout">{{
                active ? reading.text : number(Math.round(plot.low)) + '–' + metresText(plot.high, number)
            }}</span>
        </div>
        <div class="route-plot">
            <HeightProfile :profile="plot.profile" :fractions="plot.fractions" />
            <i
                v-show="active"
                aria-hidden="true"
                :style="{ left: position * 100 + '%', '--level': reading.level * 100 + '%' }"
            ></i>
            <input
                ref="handle"
                type="range"
                data-testid="route-profile-handle"
                min="0"
                max="1000"
                step="1"
                :aria-label="t('map.profile.label')"
                :aria-valuetext="reading.text"
                :value="Math.round(position * 1000)"
                @pointerdown="point"
                @pointermove="point"
                @pointerleave="$event.pointerType !== 'touch' && (active = false)"
                @pointercancel="active = false"
                @focus="active = true"
                @blur="active = false"
                @input="
                    position = ($event.target as HTMLInputElement).valueAsNumber / 1000;
                    active = true;
                "
            />
        </div>
        <template v-if="edge">
            <span
                class="route-altitude"
                :class="{ reading: active }"
                data-testid="route-profile-readout"
                :style="{ '--at': (active ? position : plot.summit) * 100 + '%' }"
                >{{ active ? reading.text : metresText(plot.high, number) }}</span
            >
            <div class="route-axis" aria-hidden="true" v-show="!active">
                <span>{{ metresText(samples[0]![1], number) }}</span>
                <span>{{ metresText(samples.at(-1)![1], number) }}</span>
            </div>
        </template>
        <div v-else class="route-axis" aria-hidden="true">
            <span>{{ distance(plot.start) }}</span>
            <span>{{ distance((plot.start + plot.end) / 2) }}</span>
            <span>{{ distance(plot.end) }}</span>
        </div>
    </div>
</template>
