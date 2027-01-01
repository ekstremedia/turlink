<script setup vapor lang="ts">
// The radar's next two hours in the forecast panel (`map-weather-nowcast`), under the weather now: one sentence
// (`weather/rain.ts`) and a bar with the times under it. A step's height says dry, light, moderate or heavy;
// where no step is, only the bar's ground shows, which is not dry. The bar is hidden from a screen reader: the sentence
// says it, and one more, for it alone, how heavy it gets and when. Reserve the bar while waiting. A phone gives the space back to the days if there is no chart to draw.
// `rain` is absent while it is not yet known, and `null` where it is not to be had.
//
// Beside the sentence stands a switch for the precipitation radar on the map (`map-weather-radar`, R54), where the map's code has
// found something for it to show. Its room is there on every site that has the radar, so that nothing moves when it comes.
import { computed, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import { foldSection } from '../../motion-places';
import { weatherFormat } from '../../weather/format';
import { AHEAD_MS, bars, outlook, panelSentence, peakSentence, type Rain } from '../../weather/rain';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{ rain?: Rain | null; now: number; radar?: { on: boolean; offer: boolean } }>();
const emit = defineEmits<{ radar: [] }>();
const i18n = useI18n();
const { clock } = weatherFormat(i18n);

const words = computed(() => (props.rain === undefined ? '' : panelSentence(i18n, props.rain, props.now)));
/** What the bar's heights say. */
const peak = computed(() => peakSentence(i18n, props.rain ?? null, props.now));

/** The half hours under the bar, clear of "Now" at its start and of its end. */
function halfHours(now: number) {
    const half = 30 * 60_000;
    const marks = [];
    for (let at = Math.ceil(now / half) * half; at < now + AHEAD_MS; at += half) {
        const share = (at - now) / AHEAD_MS;
        if (share >= 0.2 && share <= 0.92) marks.push({ share, time: clock(at) });
    }
    return marks;
}

const plot = useTemplateRef<HTMLElement>('plot');
const { shown, leaving } = useLeaving(() => {
    const { rain, now } = props;
    if (!rain || ['unseen', 'unavailable'].includes(outlook(rain, now).says)) return null;
    return { steps: bars(rain, now), marks: halfHours(now) };
}, plot);

// A late answer can change the room below the header inside the fixed-height phone sheet.
const row = useTemplateRef<HTMLElement>('row');
const empty = computed(() => props.rain !== undefined && !shown.value);
watch(empty, () => {
    if (matchMedia('(max-width: 743.98px)').matches) void foldSection(row.value?.closest('.wx-head'), () => {});
});

const button = useTemplateRef<HTMLElement>('button');
const { shown: offered, leaving: withdrawn } = useLeaving(() => props.radar?.offer, button);

const percent = (share: number) => `${(share * 100).toFixed(2)}%`;
</script>

<template>
    <div class="wx-nowcast" data-testid="map-weather-nowcast">
        <div :class="['wx-nowcast-head', { 'has-radar': radar }]">
            <p class="wx-nowcast-words" data-testid="map-weather-nowcast-words">{{ words }}</p>
            <button
                v-if="offered"
                ref="button"
                type="button"
                class="map-layer wx-radar comes"
                role="switch"
                :aria-checked="!!radar?.on"
                :aria-label="i18n.t('weather.box.radar_label')"
                :title="i18n.t('weather.box.radar_label')"
                :inert="withdrawn"
                data-testid="map-weather-radar"
                @click="emit('radar')"
            >
                <AppIcon name="cloud-rain" /><span>{{ i18n.t('weather.box.radar') }}</span><i aria-hidden="true"></i>
            </button>
        </div>
        <p v-if="peak" class="sr-only" data-testid="map-weather-nowcast-peak">{{ peak }}</p>
        <div ref="row" class="wx-nowcast-row" :class="{ 'is-empty': empty }" aria-hidden="true">
            <div v-if="shown" ref="plot" class="wx-nowcast-plot comes" :inert="leaving">
                <div class="wx-nowcast-bar">
                    <span
                        v-for="(step, i) in shown.steps"
                        :key="i"
                        :data-level="step.level"
                        :style="{ left: percent(step.from), width: percent(step.to - step.from) }"
                    />
                </div>
                <div class="wx-nowcast-times">
                    <span>{{ i18n.t('weather.box.now') }}</span>
                    <span
                        v-for="mark in shown.marks"
                        :key="mark.time"
                        class="wx-at"
                        :style="{ left: percent(mark.share) }"
                        >{{ mark.time }}</span
                    >
                </div>
            </div>
        </div>
    </div>
</template>
