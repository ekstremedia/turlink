<script setup vapor lang="ts">
// The walk being recorded (`map-controller`), in the place of the actions and as wide as they are: a dot, three numbers (R36:
// time, distance and ascent; the height and its profile are in the finish dialog), Share, Pause or Continue, and Stop, which
// opens the finish dialog and changes nothing else (R13). The numbers are the whole walk's, hidden stretches included (R19: they
// are computed on the device and never leave it).
//
// `on` is whether it is this bar's turn: while a route is followed `FollowPair.vue` has its place.
//
// The three states are told apart by the dot (an empty ring, red, the accent colour) and in words: "Waiting for GPS" stands where
// the numbers will be, and a paused walk says so in the label over its time. The status (`map-status`) is a live region in every
// state, so a screen reader hears "Paused"; the numbers change every second and are neither announced nor animated.
import { computed, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { numbersText } from '../../record/format';
import AppIcon from '../ui/AppIcon.vue';
import type { Sharing } from './screen';

const props = defineProps<{ ctl: Controller; now: number; on: boolean; sharing: Sharing | null }>();
const emit = defineEmits<{ share: [] }>();
const { t, number } = useI18n();

const root = useTemplateRef<HTMLElement>('root');
/**
 * The walk's numbers at the page's clock (the recorder's state is read first, so that a fix redraws them between two ticks), and
 * the last of them on the way out.
 */
const { shown: numbers, leaving } = useLeaving(() => {
    void props.ctl.state.recorder;
    return props.on && props.ctl.numbers(props.now);
}, root);
const text = computed(() => (numbers.value ? numbersText(numbers.value, number) : null));
const status = computed(() => numbers.value?.status ?? 'waiting');
const paused = computed(() => status.value === 'paused');
/** 100 hours, 100 km or 1000 m up: the row's type gives way, not its width. */
const long = computed(() => {
    const walk = numbers.value;
    return !!walk && (walk.timeMs >= 360_000_000 || walk.distanceM >= 100_000 || (walk.ascentM ?? 0) >= 1000);
});
</script>

<template>
    <section
        v-if="numbers && text"
        ref="root"
        class="map-walk comes from-below"
        :class="{ 'is-long': long }"
        :inert="leaving"
        :data-testid="leaving ? undefined : 'map-controller'"
        :data-state="status"
    >
        <i class="map-dot" aria-hidden="true" :data-state="status"></i>
        <div class="map-read" data-testid="map-numbers">
            <p
                class="map-status"
                :class="{ 'sr-only': status !== 'waiting' }"
                role="status"
                :data-testid="leaving ? undefined : 'map-status'"
                :data-state="status"
            >
                {{ t(`map.status.${status}`) }}
            </p>
            <dl v-if="status !== 'waiting'">
                <div>
                    <dt>{{ paused ? t('map.status.paused') : t('map.numbers.time') }}</dt>
                    <dd :data-testid="leaving ? undefined : 'map-time'">{{ text.time }}</dd>
                </div>
                <div>
                    <dt>{{ t('map.numbers.distance') }}</dt>
                    <dd :data-testid="leaving ? undefined : 'map-distance'">{{ text.distance }}</dd>
                </div>
                <div>
                    <dt>{{ t('map.numbers.ascent') }}</dt>
                    <dd :data-testid="leaving ? undefined : 'map-ascent'">{{ text.ascent }}</dd>
                </div>
            </dl>
        </div>
        <!-- Reuse the button when the sharing module recovers so Retry keeps keyboard focus. -->
        <button
            v-if="sharing?.open"
            type="button"
            class="map-walk-btn map-share"
            :data-testid="leaving ? undefined : sharing.live ? 'map-live-share' : 'map-live-model-retry'"
            :aria-label="sharing.open"
            :title="sharing.open"
            :aria-haspopup="sharing.live ? 'dialog' : undefined"
            @click="emit('share')"
        >
            <AppIcon :name="sharing.live ? 'share-2' : 'history'" />
        </button>
        <button
            type="button"
            class="map-walk-btn map-pause"
            :data-testid="leaving ? undefined : 'map-pause'"
            :data-state="paused ? 'paused' : 'recording'"
            :aria-label="paused ? t('map.pause.continue') : t('map.pause.pause')"
            :title="paused ? t('map.pause.continue') : t('map.pause.pause')"
            @click="props.ctl.pressPause()"
        >
            <AppIcon :name="paused ? 'play' : 'pause'" :size="20" />
        </button>
        <button
            type="button"
            class="map-walk-btn map-finish"
            :data-testid="leaving ? undefined : 'map-finish'"
            :aria-label="t('map.finish.open')"
            :title="t('map.finish.open')"
            @click="props.ctl.openFinish()"
        >
            <i class="map-stop-mark" aria-hidden="true"></i>
        </button>
    </section>
</template>
