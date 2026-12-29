<script setup vapor lang="ts">
// Before and after: the numbers of the file as it was opened beside those of the trip as edited, and the
// difference. The original is the core's (it measured the untouched file when it was opened and kept it),
// so the comparison is between two measurements made the same way, not between a measurement and an estimate.
// Shown only while at least one edit stands; undoing every step takes it away again.
import { computed } from 'vue';
import type { Totals } from '../gpx/track';
import { useI18n } from '../i18n';
import { formattersFor } from '../units';

const props = defineProps<{ original: Totals; edited: Totals }>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });

type Kind = 'distance' | 'height' | 'duration';

/** The figures compared: the three the visitor decides by, and the two a trim or a deletion also changes. */
const rows: Array<{ key: 'distance' | 'ascent' | 'descent' | 'duration' | 'moving'; field: keyof Totals; kind: Kind }> =
    [
        { key: 'distance', field: 'distanceM', kind: 'distance' },
        { key: 'ascent', field: 'ascentM', kind: 'height' },
        { key: 'descent', field: 'descentM', kind: 'height' },
        { key: 'duration', field: 'elapsedS', kind: 'duration' },
        { key: 'moving', field: 'movingTimeS', kind: 'duration' },
    ];

/** How a kind of figure is written, and how a change in it is. */
const writers = {
    distance: [units.distance, units.distanceChange],
    height: [units.height, units.heightChange],
    duration: [units.duration, units.durationChange],
} satisfies Record<Kind, unknown>;

/** The compared figures: what each was, what it is, and the difference written with its sign (or "unchanged"). */
const entries = computed(() =>
    rows.map(({ key, field, kind }) => {
        const before = props.original[field];
        const after = props.edited[field];
        const [write, writeChange] = writers[kind];
        // A change too small to show is written as nothing is, and is not shown as one.
        const change = before === null || after === null ? null : writeChange(after - before);
        return {
            key,
            before: before === null ? null : write(before),
            after: after === null ? null : write(after),
            change: change === write(0) ? t('gpx.edit.compare.unchanged') : change,
        };
    }),
);
const unknown = computed(() => t('gpx.edit.compare.unknown'));
</script>

<template>
    <section aria-labelledby="gpx-compare-heading" data-edit="compare">
        <h2 id="gpx-compare-heading" class="panel-h">{{ t('gpx.edit.compare.heading') }}</h2>
        <table class="w-full text-sm">
            <thead>
                <tr class="text-left text-xs text-muted">
                    <th scope="col" class="py-1 pr-3 font-normal">
                        <span class="sr-only">{{ t('gpx.edit.compare.figure') }}</span>
                    </th>
                    <th scope="col" class="py-1 pr-3 text-right font-normal">{{ t('gpx.edit.compare.original') }}</th>
                    <th scope="col" class="py-1 pr-3 text-right font-normal">{{ t('gpx.edit.compare.edited') }}</th>
                    <th scope="col" class="py-1 text-right font-normal">{{ t('gpx.edit.compare.change') }}</th>
                </tr>
            </thead>
            <tbody>
                <tr v-for="entry in entries" :key="entry.key" :data-compare="entry.key" class="border-t border-line">
                    <th scope="row" class="py-1 pr-3 text-left font-normal text-muted">
                        {{ t(`gpx.totals.${entry.key}`) }}
                    </th>
                    <td class="py-1 pr-3 text-right" data-compare-cell="original">{{ entry.before ?? unknown }}</td>
                    <td class="py-1 pr-3 text-right font-medium" data-compare-cell="edited">
                        {{ entry.after ?? unknown }}
                    </td>
                    <td class="py-1 text-right" data-compare-cell="change">{{ entry.change ?? unknown }}</td>
                </tr>
            </tbody>
        </table>
    </section>
</template>
