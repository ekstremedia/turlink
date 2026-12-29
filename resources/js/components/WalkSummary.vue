<script setup vapor lang="ts">
// The owner's walking legs, summed before the track is thinned. Absent sensor values are
// unknown. A measured zero is useful and stays visible, including on a short walk.
import { computed } from 'vue';
import { useI18n } from '../i18n';
import type { WalkSummary } from '../record/types';
import { formattersFor } from '../units';

const props = defineProps<{ walk: WalkSummary; compact?: boolean }>();
const { t, number } = useI18n();
const units = formattersFor({ t, number });
const readings = computed(() => {
    const w = props.walk;
    const values = [
        [t('stats.walked'), units.distance(w.distance_m)],
        [t('stats.time'), units.duration(w.moving_s)],
        [t('stats.steps'), w.steps == null ? t('stats.unknown') : units.count(w.steps)],
    ];
    if (w.ascent_m != null) values.push([t('stats.climb'), units.height(w.ascent_m)]);
    if (w.active_kcal != null) values.push([t('stats.calories'), t('stats.kcal', { value: number(w.active_kcal) })]);
    return values;
});
</script>

<template>
    <span class="walk-summary" :class="{ compact }">
        <span v-for="[label, value] in readings" :key="label">
            <span>{{ label }}</span>
            <strong>{{ value }}</strong>
        </span>
    </span>
</template>

<style>
.walk-summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 5.25rem), 1fr));
    gap: 10px 12px;
    width: 100%;
    text-align: start;
}
.walk-summary.compact {
    row-gap: 8px;
}
.walk-summary > span {
    display: grid;
    gap: 2px;
    align-content: end;
    min-width: 0;
    overflow-wrap: anywhere;
}
.walk-summary > span > span {
    color: var(--muted);
    font-size: 0.8125rem;
}
.walk-summary strong {
    color: var(--ink);
    font-size: 1rem;
    font-variant-numeric: tabular-nums;
}
</style>
