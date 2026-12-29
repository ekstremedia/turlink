<script setup lang="ts">
// A reader's ordered stops. The server has already removed hidden positions.
import PlaceIcon from './PlaceIcon.vue';
import { inject, watch } from 'vue';
import { useI18n } from '../i18n';
import { drivingDirections } from '../map/directions';
import { storyKey, type WalkPlace } from '../trips/story';

import '../../css/trip-story.css';
import AppToast from './ui/AppToast.vue';
import { useClipboardFeedback } from './ui/clipboard';
import { useToasts } from './ui/toast';

const { trip, cursor, map, manage } = inject(storyKey)!;
const i18n = useI18n();
const { t } = i18n;
defineProps<{ distance: (metres: number) => string }>();
const toasts = useToasts();
const { copy, manualCopy, resetCopy } = useClipboardFeedback(
    () => toasts.show({ text: t('trip.story.copied'), icon: 'check', testid: 'trip-position-copied-toast' }),
    toasts.dismiss,
);
watch(trip, resetCopy);

function go(place: WalkPlace, event: MouseEvent) {
    cursor.fromGraph(place.along_m);
    map.value?.focusPlace(place, event);
}
</script>

<template>
    <section v-if="trip?.description || trip?.places?.length" class="walk-story" data-testid="trip-story">
        <AppToast class="page-toasts" :messages="toasts.messages" />
        <p v-if="trip.description" class="walk-description">{{ trip.description }}</p>
        <h2 v-if="trip.places?.length">{{ t('trip.story.heading') }}</h2>
        <div v-for="p in trip.places" :key="p.uuid" class="walk-stop">
            <div class="walk-stop-head">
                <button type="button" class="walk-point" @click="go(p, $event)">
                    <PlaceIcon :kind="p.kind" />
                    <span>{{ p.name || t(`trip.story.${p.kind}`) }}</span>
                    <small>{{ p.along_m < 1 ? t('trip.story.start') : distance(p.along_m) }}</small>
                </button>
                <button
                    v-if="manage"
                    type="button"
                    class="walk-manage"
                    :aria-label="t('trip.page.place') + ' · ' + (p.name || t(`trip.story.${p.kind}`))"
                    :data-testid="'manage-' + p.kind"
                    @click="manage(p)"
                >
                    •••
                </button>
            </div>
            <small v-if="manage && p.only_for_me">{{ t('trip.page.private') }}</small>
            <p v-if="p.note" class="walk-description">{{ p.note }}</p>
            <div v-if="p.kind === 'parking'" class="walk-links">
                <button type="button" @click="drivingDirections(p)">{{ t('trip.story.drive') }}</button>
                <button type="button" @click="copy([p.lat, p.lon].join(', '))">{{ t('trip.story.copy') }}</button>
            </div>
        </div>
        <p v-if="manualCopy" role="status" data-testid="trip-position-copy-note">{{ manualCopy }}</p>
    </section>
</template>
