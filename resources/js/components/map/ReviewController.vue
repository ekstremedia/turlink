<script setup vapor lang="ts">
// The review's controller (`map-review-controller`, R41), inside the card on a wide map and at the foot otherwise.
// Full screen slides it out and it plays on (R38). The height profile with a handle: a range input laid over it, so a keyboard
// and a screen reader move it as a finger does, and the dot on the trip's line on the map goes with it. Under it play (the whole
// trip in 30 s, a pause button while it plays), "{done} / {total} km", Follow, the pencil for a synced walk and Record trip.
// While the trip is being cut ("Trim turen") the trimmer takes all of that (`TrimHost.vue`).
import { computed, useTemplateRef } from 'vue';
import { editOffer } from './review-actions';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { MapView } from '../../map/view';
import type { Controller } from '../../record/controller';
import { profileState } from '../../record/format';
import { pointAt } from '../../trips/play';
import AppIcon from '../ui/AppIcon.vue';
import HeightProfile from './HeightProfile.vue';
import { focusTestId, type ScreenUi } from './screen';
import TrimHost from './TrimHost.vue';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    view: MapView;
    /** The foot stays mounted for trimming even as the window turns, so the cut in progress is kept. */
    place: 'card' | 'foot' | 'trim';
}>();
const { t, number, path } = useI18n();

const review = computed(() => props.ctl.trips.state.review);
const root = useTemplateRef<HTMLElement>('root');
/** The trip and how far the handle has come, and the last of both until the pane has gone. */
const { shown, leaving } = useLeaving(() => {
    const now = review.value;
    if (now?.status !== 'ready' || !now.trip) return null;
    if (props.place === 'trim' && !now.trimming) return null;
    if (props.place === 'card' && now.trimming && now.trimming !== 'loading') return null;
    return { trip: now.trip, playing: now.playing, progress: now.progress, trimming: now.trimming };
}, root);
const trip = computed(() => shown.value?.trip ?? null);
/** The review's own controls stay until the trimmer has the track. Then the two trade places, and so they do on the way back. */
const { shown: own, leaving: ownLeaves } = useLeaving(
    () => props.place !== 'trim' && shown.value && (!shown.value.trimming || shown.value.trimming === 'loading'),
    useTemplateRef<HTMLElement>('ownPart'),
);
/**
 * Each time it is asked for, and for each trip, the trimmer is a new one, also while the last is on its way out. It keeps the
 * trip it was opened for: what it holds is that one's points, and what it is still waiting for is an answer about that one.
 */
let asked = 0;
const cuts = computed(() => (props.place !== 'card' && shown.value?.trimming ? shown.value.trip.uuid : null));
const { shown: trimmer, leaving: trimmerLeaves } = useLeaving(
    () => cuts.value && { uuid: cuts.value, asked: ++asked },
    useTemplateRef<HTMLElement>('trimPart'),
);
const editable = computed(() => editOffer(props.ctl, trip.value) === 'offer');
const playing = computed(() => shown.value?.playing === true);
const progress = computed(() => shown.value?.progress ?? 0);

/** The profile's heights: a place with no height takes the last known one (the first known one before there is any). */
const profile = computed(() => {
    const samples = trip.value?.samples ?? [];
    const known = samples.find((sample) => sample.ele !== null)?.ele ?? null;
    if (known === null) return profileState([]);
    let last = known;
    return profileState(samples.map((sample) => (last = sample.ele ?? last)));
});

const here = computed(() => (trip.value ? pointAt(trip.value.samples, progress.value) : null));
const totalM = computed(() => trip.value?.samples.at(-1)?.alongM ?? trip.value?.distanceM ?? 0);
/** "1,20 / 2,96 km" (R41): the two numbers with two decimals, the unit once. */
const progressText = computed(() => {
    const km = (metres: number) => number(metres / 1000, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return t('map.review.progress', { done: km(here.value?.alongM ?? 0), total: km(totalM.value) });
});

/**
 * Follow: the review closes and the bar takes over, with the focus on the route's half, whose name tells what happened. A trip
 * with no line to follow says so and the review stays. A start that the person has called off (Stop, another route) answers
 * `undefined` and says nothing.
 */
async function follow() {
    const uuid = review.value?.uuid;
    if (!uuid) return;
    const started = await props.ctl.trips.startFollow(uuid);
    if (started) focusTestId('map-pair-route');
    else if (started === false) props.ui.say(t('map.follow.failed'));
}
</script>

<template>
    <section
        v-if="trip"
        ref="root"
        class="map-review-controller comes"
        :class="{ 'glass from-below': place !== 'card' }"
        :inert="leaving || ui.fullscreen"
        data-testid="map-review-controller"
    >
        <div v-if="trimmer" ref="trimPart" class="comes from-below" :inert="trimmerLeaves">
            <TrimHost :key="trimmer.asked" :ctl="ctl" :ui="ui" :view="view" :uuid="trimmer.uuid" />
        </div>
        <div v-if="own" ref="ownPart" class="map-review-own comes from-below" :inert="ownLeaves">
            <div class="map-review-profile" data-testid="map-review-profile">
                <HeightProfile :profile="profile" />
                <i class="map-review-line" aria-hidden="true" :style="{ left: `${progress * 100}%` }"></i>
                <input
                    type="range"
                    class="map-review-handle"
                    data-testid="map-review-handle"
                    min="0"
                    max="1000"
                    step="1"
                    :value="Math.round(progress * 1000)"
                    :aria-label="t('map.profile.label')"
                    :aria-valuetext="progressText"
                    @input="props.ctl.trips.setProgress(Number(($event.target as HTMLInputElement).value) / 1000)"
                />
            </div>
            <div class="map-review-play">
                <button
                    type="button"
                    class="square"
                    data-testid="map-review-play"
                    :data-state="playing ? 'playing' : 'idle'"
                    :aria-label="playing ? t('map.review.pause') : t('map.review.play')"
                    :title="playing ? t('map.review.pause') : t('map.review.play')"
                    @click="props.ctl.trips.togglePlay()"
                >
                    <AppIcon :name="playing ? 'pause' : 'play'" />
                </button>
                <span class="map-review-progress" data-testid="map-review-progress">{{ progressText }}</span>
            </div>
            <div class="map-controls">
                <button type="button" class="btn outline" data-testid="map-review-follow" @click="follow">
                    <AppIcon name="route" :size="19" />{{ t('map.follow.start') }}
                </button>
                <a
                    v-if="editable"
                    :href="path(`/turer/${trip.uuid}`) + '#edit'"
                    class="btn outline map-review-edit"
                    data-testid="map-review-edit"
                    :aria-label="t('map.review.edit')"
                    :title="t('map.review.edit')"
                >
                    <AppIcon name="pencil" :size="19" />
                </a>
                <button
                    type="button"
                    class="map-record"
                    data-testid="map-review-record"
                    @click="props.ctl.pressRecord()"
                >
                    <i class="map-record-mark" aria-hidden="true"></i>{{ t('map.record.start') }}
                </button>
            </div>
        </div>
    </section>
</template>
