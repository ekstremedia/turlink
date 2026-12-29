<script setup lang="ts">
// The same comparison opens from a pending review or its read-only history in the log.
import { useI18n } from '../i18n';
import AppIcon from '../components/ui/AppIcon.vue';
import PlaceIcon from '../components/PlaceIcon.vue';
import type { routeDifference } from './revision-diff';

type Difference = ReturnType<typeof routeDifference>;
defineProps<{ difference: Difference; comparing: boolean }>();
defineEmits<{ focus: []; place: [previous: boolean, index: number] }>();
const { t } = useI18n();
const sides = ['before', 'after'] as const;
function action({ before, after }: Difference['places'][number]) {
    if (!before) return t('admin.reviews.added');
    if (!after) return t('admin.reviews.removed');
    return before.place.lon !== after.place.lon || before.place.lat !== after.place.lat
        ? t('admin.reviews.moved')
        : t('admin.reviews.edited');
}
</script>

<template>
    <div class="review-diff" data-testid="review-diff">
        <div v-if="difference.line">
            <p class="case-note">{{ t(comparing ? 'admin.reviews.dashed_after' : 'admin.reviews.dashed_before') }}</p>
            <button type="button" class="btn outline" data-testid="review-focus-change" @click="$emit('focus')">
                <AppIcon name="scan" :size="17" />{{ t('admin.reviews.focus_change') }}
            </button>
        </div>
        <div v-for="(change, i) in difference.places" :key="i" data-testid="review-place-change">
            <strong>{{ action(change) }}</strong>
            <template v-for="side in sides" :key="side">
                <button
                    v-if="change[side]"
                    type="button"
                    class="review-place"
                    @click="$emit('place', side === 'before', change[side].index)"
                >
                    <PlaceIcon :kind="change[side].place.kind" badge />
                    <span>
                        <small v-if="change.before && change.after">{{ t(`admin.reviews.${side}`) }}</small>
                        {{ t(`trip.story.${change[side].place.kind}`) }}
                        <template v-if="change[side].place.name"> · {{ change[side].place.name }}</template>
                        <small v-if="change[side].place.note" class="review-prose">{{ change[side].place.note }}</small>
                    </span>
                    <AppIcon name="map-pinned" />
                </button>
            </template>
        </div>
        <div v-for="field in difference.fields" :key="field.label">
            <strong>{{ field.label }}</strong>
            <dl>
                <template v-for="side in sides" :key="side">
                    <dt>{{ t(`admin.reviews.${side}`) }}</dt>
                    <dd class="review-prose">{{ field[side] || '—' }}</dd>
                </template>
            </dl>
        </div>
    </div>
</template>
