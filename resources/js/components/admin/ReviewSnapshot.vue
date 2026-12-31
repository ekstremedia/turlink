<script setup lang="ts">
// Review only the proposed public snapshot. A toggle shows the published version in the same space.
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { distanceKmText, metresText } from '../../record/format';
import RouteDiff from '../../route-library/RouteDiff.vue';
import { amendmentSummary, historyLines, routeDifference, type Proposal } from '../../route-library/revision-diff';
import PlaceIcon from '../PlaceIcon.vue';
import AppIcon from '../ui/AppIcon.vue';
import ReviewMap from './ReviewMap.vue';

const props = defineProps<{
    proposed: Proposal;
    previous: Proposal | null;
    baseRevision?: number | null;
    tilesUrl: string;
}>();
const i18n = useI18n();
const { t, date, number } = i18n;
const expanded = ref(false);
const difference = computed(() => props.previous && routeDifference(props.previous, props.proposed, i18n));
const comparing = ref(false);
const route = computed(() => (comparing.value && props.previous) || props.proposed);
const map = useTemplateRef<InstanceType<typeof ReviewMap>>('map');
const moves = computed(() => difference.value?.moves ?? []);
const distances = ref<number[]>([]);
// A single relocation is usually invisible at the scale of the whole route.
const onlyMove = moves.value.length === 1 && difference.value?.places.length === 1 && !difference.value.fields.length;
const place = ref<number | null>(onlyMove ? moves.value[0]!.after.index : null);
const summary = computed(() => {
    const text = props.proposed.changes;
    const diff = difference.value;
    if (!props.previous || !diff?.places.length) return { text, items: [] };
    const { items } = amendmentSummary(props.previous, props.proposed, !!diff.line, i18n);
    // Replace only an exact, locally generated summary. Older notes and other languages stay verbatim.
    const [prefix, ...rest] = text.split('\n\n');
    const note = rest.join('\n\n');
    if (prefix !== historyLines(items, note, i18n).lines.join('\n')) return { text, items };
    const fields = items.slice(diff.places.length).map((item) => '• ' + item);
    return { text: [fields.join('\n'), note].filter(Boolean).join('\n\n'), items };
});
const groups = computed(() => {
    // Each shortcut knows which version contains its pin, even when the other version reuses that index.
    const rows = (difference.value?.places ?? []).map(({ before, after }, i) => {
        const previous = !after || (comparing.value && !!before);
        const pin = previous ? before! : after!;
        const move = moves.value.findIndex((pair) => pair.after.index === after?.index);
        const kind = !before ? 'new' : !after ? 'removed' : 'edited';
        return { ...pin, previous, move, kind, label: summary.value.items[i] };
    });
    return [
        { heading: t('admin.reviews.new_places'), rows: rows.filter((row) => row.kind === 'new') },
        { heading: t('admin.reviews.changed_places'), rows: rows.filter((row) => row.kind === 'edited') },
        { heading: t('admin.reviews.removed_places'), rows: rows.filter((row) => row.kind === 'removed') },
    ].filter((group) => group.rows.length);
});
const existing = computed(() => {
    const side = comparing.value ? 'before' : 'after';
    const changed = new Set(difference.value?.places.map((change) => change[side]?.index));
    return route.value.places.map((pin, i) => ({ pin, i })).filter(({ i }) => !changed.has(i));
});
function moveTitle(index: number) {
    const pin = moves.value[index]!.after.place;
    const name = pin.name || t(`trip.story.${pin.kind}`);
    const metres = distances.value[index];
    if (metres === undefined) return name;
    const distance =
        metres < 1
            ? number(metres, { style: 'unit', unit: 'meter', maximumFractionDigits: 2 })
            : metresText(metres, number);
    return t('admin.reviews.move_distance', { name, distance });
}
const showPlaceLabel = (pin: Proposal['places'][number]) =>
    t('admin.reviews.show_place', { name: pin.name || t(`trip.story.${pin.kind}`) });
const month = (n: number) => date(new Date(2024, n - 1, 1), { month: 'short' });

function switchVersion(previous: boolean, index: number | null = null) {
    // A new viewer focuses the chosen place after its style loads. Repeated presses keep the same viewer.
    if (comparing.value === previous && index !== null) map.value?.showPlace(index);
    else {
        // Retain the comparison across version switches, even if the marker order changed.
        const selected = difference.value?.places.find(
            (change) => change[comparing.value ? 'before' : 'after']?.index === place.value,
        );
        comparing.value = previous;
        place.value = index ?? selected?.[previous ? 'before' : 'after']?.index ?? null;
        if (index !== null) void nextTick(() => map.value?.$el.scrollIntoView?.({ block: 'nearest' }));
    }
}
</script>

<template>
    <div class="review-snapshot">
        <ReviewMap
            ref="map"
            :key="Number(comparing)"
            :route="route"
            :tiles-url="tilesUrl"
            :place="place"
            :comparison="expanded ? difference?.line : null"
            :previous="comparing"
            :moves="moves"
            @distances="distances = $event"
            @place="place = $event"
        />
        <div class="review-description">
            <div v-if="proposed.editor || (previous && summary.text)" class="review-edit">
                <strong v-if="proposed.editor">{{ t('admin.reviews.editor', { name: '@' + proposed.editor }) }}</strong>
                <p v-if="previous && summary.text" class="review-prose">{{ summary.text }}</p>
            </div>
            <template v-if="previous && difference">
                <div class="admin-choices" role="group" :aria-label="t('admin.reviews.compare')">
                    <button type="button" :aria-pressed="!comparing" @click="switchVersion(false)">
                        {{ t('admin.reviews.proposed') }}
                    </button>
                    <button type="button" :aria-pressed="comparing" @click="switchVersion(true)">
                        {{
                            baseRevision
                                ? t('admin.reviews.base_version', { n: number(baseRevision) })
                                : t('admin.reviews.previous')
                        }}
                    </button>
                </div>
                <div v-for="group in groups" :key="group.heading" class="review-places review-place-changes">
                    <h3>{{ group.heading }}</h3>
                    <button
                        v-for="row in group.rows"
                        :key="row.index"
                        type="button"
                        :data-testid="row.move >= 0 ? 'review-move' : 'review-' + row.kind + '-place'"
                        class="review-place"
                        :title="showPlaceLabel(row.place)"
                        :aria-pressed="row.previous === comparing && place === row.index"
                        @click="row.move >= 0 ? map?.showMove(row.move) : switchVersion(row.previous, row.index)"
                    >
                        <PlaceIcon :kind="row.place.kind" badge />
                        <span>
                            <strong>{{ row.move >= 0 ? moveTitle(row.move) : row.label }}</strong>
                            <small v-if="row.place.note" class="review-prose">{{ row.place.note }}</small>
                            <small v-else-if="row.move >= 0">{{ t('admin.reviews.move_focus') }}</small>
                        </span>
                        <AppIcon :name="row.move >= 0 ? 'scan' : 'map-pinned'" />
                    </button>
                </div>
                <details
                    v-if="difference.labels.length"
                    class="review-changes"
                    @toggle="expanded = ($event.target as HTMLDetailsElement).open"
                >
                    <summary data-testid="review-compare">
                        {{ t('admin.reviews.changed', { fields: difference.labels.join(', ') }) }}
                    </summary>
                    <RouteDiff
                        v-if="expanded"
                        :difference="difference"
                        :comparing="comparing"
                        @focus="map?.showChanges()"
                        @place="switchVersion"
                    />
                </details>
                <p v-else class="case-note">{{ t('admin.reviews.identical') }}</p>
                <strong>{{ route.title }}</strong>
            </template>
            <div class="review-totals">
                <strong><AppIcon name="route" />{{ distanceKmText(route.distance_m, number) }}</strong>
                <span v-if="route.ascent_m !== null">
                    <AppIcon name="trending-up" />{{ t('admin.reviews.ascent') }}
                    {{ metresText(route.ascent_m, number) }}
                </span>
            </div>
            <ul v-if="proposed.checks?.length" class="review-checks">
                <li v-for="code in proposed.checks" :key="code">{{ t(`admin.reviews.check.${code}`) }}</li>
            </ul>
            <div>
                <strong>
                    {{ t(`community.editor.activity.${route.activity}`) }} ·
                    {{ t(`community.editor.grade.${route.grade}`) }} ·
                    {{ t(`community.editor.finish.${route.finish}`) }}
                </strong>
                <p v-if="route.months.length">{{ route.months.map(month).join(' · ') }}</p>
                <p v-if="route.suitable.length">
                    {{ route.suitable.map((option) => t(`community.editor.suitable.${option}`)).join(' · ') }}
                </p>
            </div>
            <div>
                <p class="review-prose">{{ route.description }}</p>
                <p v-if="route.access" class="review-prose">{{ route.access }}</p>
            </div>
            <div v-if="existing.length" class="review-places">
                <h3>{{ t(groups.length ? 'admin.reviews.existing_places' : 'community.editor.places') }}</h3>
                <button
                    v-for="{ pin, i } in existing"
                    :key="i"
                    class="review-place"
                    type="button"
                    :aria-label="showPlaceLabel(pin)"
                    :title="showPlaceLabel(pin)"
                    :aria-pressed="place === i"
                    data-testid="review-place"
                    @click="map?.showPlace(i)"
                >
                    <PlaceIcon :kind="pin.kind" badge />
                    <span>
                        {{ t(`trip.story.${pin.kind}`)
                        }}<template v-if="pin.name && pin.name !== t(`trip.story.${pin.kind}`)">
                            · {{ pin.name }}</template
                        >
                        <small v-if="pin.note" class="review-prose">{{ pin.note }}</small>
                    </span>
                    <AppIcon name="map-pinned" />
                </button>
            </div>
            <div class="review-source">
                <p>
                    {{ t(`admin.reviews.source.${route.source}`) }} · {{ route.licence
                    }}<template v-if="route.author">
                        · {{ t('admin.reviews.owner', { name: '@' + route.author }) }}</template
                    >
                </p>
                <p v-if="route.walked_on || route.month">
                    {{ t('community.editor.date') }} ·
                    <time v-if="route.walked_on" :datetime="route.walked_on">{{
                        date(route.walked_on, { dateStyle: 'long', timeZone: 'UTC' })
                    }}</time>
                    <time v-else :datetime="route.month ?? undefined">{{
                        date(route.month + '-01', { month: 'long', year: 'numeric', timeZone: 'UTC' })
                    }}</time>
                </p>
                <p v-if="route.duration_s">
                    {{ t('community.editor.time') }} · {{ number(Math.round(route.duration_s / 60)) }}
                </p>
                <p v-if="route.credit">
                    {{ t('admin.reviews.credit') }} · {{ route.credit.title }} · {{ route.credit.licence
                    }}<template v-if="route.credit.author"> · @{{ route.credit.author }}</template>
                </p>
                <p v-if="route.changes && !previous" class="review-prose">{{ route.changes }}</p>
                <slot />
            </div>
        </div>
    </div>
</template>
