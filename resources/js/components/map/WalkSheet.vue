<script setup vapor lang="ts">
// The walk's own sheet (`map-walk-sheet`, R27 and R36), which a press on the walk's half of the bar opens while a route is
// followed: the time without the pauses, the distance, the ascent, the height now and the profile so far, sharing it live, Pause
// and Finish. Nothing in it depends on the route. That the page has to stay open stands here too, and not over the map. Pausing
// takes two presses: the half, and Pause. What changes is said by `MapReminder.vue`, which is there before the sheet.
import { computed, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { numbersText } from '../../record/format';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import HeightProfile from './HeightProfile.vue';
import type { Sharing } from './screen';

const props = defineProps<{ ctl: Controller; open: boolean; now: number; sharing: Sharing | null }>();
const emit = defineEmits<{ share: []; unshare: [] }>();
const { t, number } = useI18n();

const root = useTemplateRef<HTMLElement>('root');
const { shown, leaving } = useLeaving(() => {
    void props.ctl.state.recorder;
    return props.open && props.ctl.numbers(props.now);
}, root);
const text = computed(() => (shown.value ? numbersText(shown.value, number) : null));
const paused = computed(() => shown.value?.status === 'paused');
const profile = computed(() => (shown.value?.profile.state === 'drawn' ? shown.value.profile : null));
</script>

<template>
    <section
        v-if="shown && text"
        id="map-walk-sheet"
        ref="root"
        class="map-sheet map-sheet-walk comes from-below"
        :inert="leaving"
        data-testid="map-walk-sheet"
        :aria-label="t('map.walk.mine')"
    >
        <div class="map-sheet-head">
            <h2>{{ t('map.walk.mine') }}</h2>
            <p class="map-status" data-testid="map-status" :data-state="shown.status">
                <template v-if="shown.status !== 'recording'">{{ t(`map.status.${shown.status}`) }}</template>
            </p>
            <button
                v-if="sharing?.open"
                type="button"
                class="map-sheet-link comes from-above"
                :data-testid="sharing.live ? 'map-live-share' : 'map-live-model-retry'"
                @click="emit('share')"
            >
                <AppIcon name="share-2" :size="18" />{{ sharing.open }}
            </button>
        </div>
        <SaidLine :text="sharing?.note" class="map-small" />
        <p class="map-sheet-time">
            <strong data-testid="map-time">{{ text.time }}</strong> <span>{{ t('map.walk.no_pauses') }}</span>
        </p>
        <dl class="map-sheet-numbers">
            <div>
                <dt>{{ t('map.numbers.distance') }}</dt>
                <dd data-testid="map-distance">{{ text.distance }}</dd>
            </div>
            <div>
                <dt>{{ t('map.numbers.ascent') }}</dt>
                <dd data-testid="map-ascent">{{ text.ascent }}</dd>
            </div>
            <div>
                <dt>{{ t('map.walk.height_now') }}</dt>
                <dd data-testid="map-height-now">{{ text.height }}</dd>
            </div>
        </dl>
        <HeightProfile v-if="profile" :profile="profile" />
        <div class="map-sheet-actions">
            <button
                type="button"
                class="btn outline"
                data-testid="map-pause"
                :data-state="paused ? 'paused' : 'recording'"
                @click="props.ctl.pressPause()"
            >
                <AppIcon :name="paused ? 'play' : 'pause'" :size="19" />{{
                    paused ? t('map.pause.continue') : t('map.pause.pause')
                }}
            </button>
            <button type="button" class="btn map-sheet-finish" data-testid="map-finish" @click="props.ctl.openFinish()">
                <i class="map-stop-mark" aria-hidden="true"></i>{{ t('map.finish.open') }}
            </button>
        </div>
        <button
            v-if="sharing?.stop"
            type="button"
            class="btn danger full comes from-above"
            data-testid="map-live-stop"
            @click="emit('unshare')"
        >
            {{ t('map.live.stop') }}
        </button>
        <p class="map-small" data-testid="map-browser-note">{{ t('map.note.browser_only_open') }}</p>
    </section>
</template>
