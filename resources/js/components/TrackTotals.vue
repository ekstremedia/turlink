<script setup vapor lang="ts">
// The totals of a trip, as the inspector's metrics: an icon, a label and a figure with its unit set small. A figure the
// file cannot give is written as unknown, in the visitor's language: never as zero, which would be a claim about the
// trip. A time says why it is unknown; a height is a dash, and the reason is said once, by the graph's note
// (`TripGraphs.vue`), so that three columns of a phone do not each wrap it over four lines. Every number is the Rust
// core's (`gpx/core.ts`); this component only chooses which to show and how to write them (`units.ts`).
//
// A recorded track has eight: distance, duration, ascent, descent, highest point and the average moving speed, or pace,
// as the visitor chose, and then moving and pause time. A planned route has no times, so it has the first four and
// nothing that would say "unknown" about a time nobody recorded.
import { computed } from 'vue';
import type { Totals } from '../gpx/track';
import { useI18n } from '../i18n';
import type { IconName } from '../icons';
import { figureParts, formattersFor, type SpeedStyle } from '../units';
import AppIcon from './ui/AppIcon.vue';

// `drawn` is a route the visitor draws: like a planned route it has no times, so none are shown.
const props = defineProps<{ totals: Totals; planned: boolean; drawn?: boolean; speedStyle: SpeedStyle }>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });

/** One total: `value` is null when the file cannot say, and `unknown` then says why (a height's reason is the graph's). */
interface Entry {
    key: string;
    icon: IconName;
    value: string | null;
    unknown?: string;
}

/** One entry per total, in reading order. */
const entries = computed((): Entry[] => {
    const { distanceM, ascentM, descentM, highestM, elapsedS, movingTimeS, pauseTimeS, averageMovingSpeedMs } =
        props.totals;
    const noTimes = t('gpx.totals.unknown_no_times');
    const distance: Entry = { key: 'distance', icon: 'route', value: units.distance(distanceM) };
    const height: Entry[] = [
        { key: 'ascent', icon: 'trending-up', value: ascentM === null ? null : units.height(ascentM) },
        { key: 'descent', icon: 'trending-down', value: descentM === null ? null : units.height(descentM) },
        { key: 'highest', icon: 'mountain-snow', value: highestM === null ? null : units.height(highestM) },
    ];
    if (props.planned || props.drawn) return [distance, ...height];
    return [
        distance,
        // The duration is first to last, a break between segments included: how long the trip took. Moving and
        // pause time are the core's, measured inside the segments, so with a break they add up to less.
        {
            key: 'duration',
            icon: 'clock-3',
            value: elapsedS === null ? null : units.duration(elapsedS),
            unknown: noTimes,
        },
        ...height,
        {
            key: 'speed',
            icon: 'gauge',
            value: averageMovingSpeedMs === null ? null : units.speed(averageMovingSpeedMs, props.speedStyle),
            unknown: noTimes,
        },
        {
            key: 'moving',
            icon: 'timer',
            value: movingTimeS === null ? null : units.duration(movingTimeS),
            unknown: noTimes,
        },
        {
            key: 'pause',
            icon: 'pause',
            value: pauseTimeS === null ? null : units.duration(pauseTimeS),
            unknown: noTimes,
        },
    ];
});

/** The label of a total; the average is a speed or a pace, as read. */
const label = (key: string) => t(key === 'speed' ? `gpx.totals.speed_${props.speedStyle}` : `gpx.totals.${key}`);
</script>

<template>
    <section aria-labelledby="gpx-totals-heading">
        <h2 id="gpx-totals-heading" class="sr-only">
            {{ planned || drawn ? t('gpx.totals.heading_planned') : t('gpx.totals.heading') }}
        </h2>
        <dl class="metrics">
            <div v-for="entry in entries" :key="entry.key" class="metric" :data-total="entry.key">
                <dt>
                    <AppIcon :name="entry.icon" :size="16" />
                    {{ label(entry.key) }}
                </dt>
                <dd v-if="entry.value !== null">
                    <template v-for="(part, i) in figureParts(entry.value)" :key="i">
                        <small v-if="part.unit">{{ part.text }}</small>
                        <template v-else>{{ part.text }}</template>
                    </template>
                </dd>
                <dd v-else class="unknown">
                    <small v-if="entry.unknown">{{ entry.unknown }}</small>
                    <!-- The dash is for the eye; a screen reader is told the word. -->
                    <template v-else>
                        <span aria-hidden="true">–</span><span class="sr-only">{{ t('gpx.graph.unknown') }}</span>
                    </template>
                </dd>
            </div>
        </dl>
    </section>
</template>
