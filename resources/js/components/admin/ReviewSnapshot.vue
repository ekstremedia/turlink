<script setup lang="ts">
// Review only the proposed public snapshot. A toggle shows the published version in the same space.
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { distanceKmText, metresText } from '../../record/format';
import type { Snapshot } from '../../route-library/route';
import PlaceIcon from '../PlaceIcon.vue';
import AppIcon from '../ui/AppIcon.vue';
import ReviewMap from './ReviewMap.vue';

/** Only the proposed public fields and the checks generated for the review queue. */
export interface Proposal extends Snapshot {
    distance_m: number;
    ascent_m: number | null;
    checks: string[];
}

const props = defineProps<{ proposed: Proposal; previous: Proposal | null; tilesUrl: string }>();
const { t, date, number } = useI18n();
const comparing = ref(false);
const route = computed(() => (comparing.value && props.previous) || props.proposed);
const map = useTemplateRef<InstanceType<typeof ReviewMap>>('map');
const place = ref<number | null>(null);
const showPlaceLabel = (pin: Proposal['places'][number]) =>
    t('admin.reviews.show_place', { name: pin.name || t(`trip.story.${pin.kind}`) });
watch(comparing, () => {
    place.value = null;
});
const month = (n: number) => date(new Date(2024, n - 1, 1), { month: 'short' });

/** Compare once per proposal, independently of the open tab. */
const differences = computed(() => {
    const old = props.previous;
    if (!old) return [];
    const groups: [string, (keyof Proposal)[]][] = [
        [t('admin.reviews.line'), ['segments', 'finish']],
        [t('community.editor.places'), ['places']],
        [t('community.editor.title'), ['title']],
        [t('community.editor.description'), ['description', 'access']],
        [t('admin.reviews.conditions'), ['activity', 'grade', 'months', 'suitable']],
        [t('community.editor.date'), ['walked_on', 'month']],
        [t('admin.reviews.credit'), ['credit', 'author', 'licence', 'changes', 'duration_s']],
    ];
    return groups
        .filter(([, fields]) =>
            fields.some((key) => JSON.stringify(old[key] ?? null) !== JSON.stringify(props.proposed[key] ?? null)),
        )
        .map(([label]) => label);
});
</script>

<template>
    <div class="review-snapshot">
        <ReviewMap
            ref="map"
            :key="Number(comparing)"
            :route="route"
            :tiles-url="tilesUrl"
            :place="place"
            @place="place = $event"
        />
        <div class="review-description">
            <template v-if="previous">
                <div class="admin-choices" role="group" :aria-label="t('admin.reviews.compare')">
                    <button type="button" :aria-pressed="!comparing" @click="comparing = false">
                        {{ t('admin.reviews.proposed') }}
                    </button>
                    <button type="button" :aria-pressed="comparing" @click="comparing = true">
                        {{ t('admin.reviews.previous') }}
                    </button>
                </div>
                <p class="case-note">
                    {{
                        differences.length
                            ? t('admin.reviews.changed', { fields: differences.join(', ') })
                            : t('admin.reviews.identical')
                    }}
                </p>
                <strong>{{ route.title }}</strong>
            </template>
            <div class="review-totals">
                <strong><AppIcon name="route" />{{ distanceKmText(route.distance_m, number) }}</strong>
                <span v-if="route.ascent_m !== null">
                    <AppIcon name="trending-up" />{{ t('admin.reviews.ascent') }}
                    {{ metresText(route.ascent_m, number) }}
                </span>
            </div>
            <ul v-if="proposed.checks.length" class="review-checks">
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
            <div v-if="route.places.length" class="review-places">
                <h3>{{ t('community.editor.places') }}</h3>
                <button
                    v-for="(pin, i) in route.places"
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
                        {{ t(`trip.story.${pin.kind}`) }}<template v-if="pin.name"> · {{ pin.name }}</template>
                        <small v-if="pin.note" class="review-prose">{{ pin.note }}</small>
                    </span>
                    <AppIcon name="map-pinned" />
                </button>
            </div>
            <div class="review-source">
                <p>
                    {{ t(`admin.reviews.source.${route.source}`) }} · {{ route.licence
                    }}<template v-if="route.author"> · @{{ route.author }}</template>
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
                <p v-if="route.changes" class="review-prose">{{ route.changes }}</p>
                <slot />
            </div>
        </div>
    </div>
</template>
