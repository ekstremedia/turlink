<script setup vapor lang="ts">
// The route's sheet (`map-route-sheet`, R27), which a press on the route's half of the bar opens: over the bar on a phone, under
// the navbar from 744 px. The route as a bar with the person on it, how far it is along it to each end, and what they may want of
// it: a goal (an end or a place on the bar here, or a press on the route on the map while this is open; the same press again takes
// it away), to be told
// when they leave the route, the whole of it on the map, and to stop following. One that branches has no ends, and nothing of
// them or of a goal. "About the trip" opens its panel, and is not there during a walk: nothing is asked of the catalogue then
// (R39). The route's name opens what was kept of it when following began (`FollowDetails.vue`).
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import { holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { wayText } from '../../record/format';
import { placeAlong } from '../../routes/profile-line';
import AppIcon from '../ui/AppIcon.vue';
import FollowDetails from './FollowDetails.vue';
import { focusTestId, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; open: boolean }>();
const emit = defineEmits<{ about: []; hide: []; stop: [] }>();
const { t, number } = useI18n();

const root = useTemplateRef<HTMLElement>('root');
const { shown, leaving } = useLeaving(() => props.open && props.ctl.trips.state.follow, root);

const details = computed(() => props.open && props.ui.pair === 'details');
function inspect() {
    // The desktop finder can be open beside the route sheet. Its column is needed for the retained facts.
    if (props.ctl.state.panel === 'finder') props.ctl.openPanel('none');
    props.ui.pair = 'details';
}

const percent = (metres: number, lengthM: number) => `${Math.min(100, Math.max(0, (metres / lengthM) * 100))}%`;
/** Its two ends: of a round trip they are one place, and the two are the ways round to it. */
const ends = computed(() => {
    const along = shown.value?.seen?.along;
    return [
        { end: 'start', text: t('map.follow.end_start'), metres: along?.toStartM },
        {
            end: 'end',
            text: shown.value?.way?.closed ? t('map.follow.end_start') : t('map.follow.end_finish'),
            metres: along?.toEndM,
        },
    ] as const;
});
/** Even stops include both ends, at most 100 m apart, with intermediate goals even on a short walk. */
const lengthM = computed(() => shown.value?.way?.lengthM ?? 0);
const steps = computed(() => Math.max(10, Math.ceil(lengthM.value / 100)));
/**
 * The place last chosen on the bar, and where the core has put it. A way out and back passes each place twice, and the core takes
 * the nearer pass, while the bar stays where it was put.
 */
const picked = ref<{ metres: number; atM?: number }>();
/** How far along the route the goal is, if there is one. */
const goalM = computed(() => {
    const { goal, toGoal, way } = shown.value ?? {};
    if (!goal || !way) return null;
    if (goal !== 'place') return goal === 'start' ? 0 : way.lengthM;
    return picked.value?.atM === toGoal?.atM ? (picked.value?.metres ?? null) : (toGoal?.atM ?? null);
});
/** What the bar says where a goal is, and before one is chosen, how far along the person is. */
const along = computed(() => {
    const here = shown.value?.seen?.along?.alongM;
    const distance = (metres: number) => ({ distance: wayText(metres, number) });
    const value = lengthM.value ? Math.round(((goalM.value ?? here ?? 0) / lengthM.value) * steps.value) : 0;
    if (goalM.value !== null) return { value, text: t('map.follow.from_start', distance(goalM.value)) };
    const none = t('map.follow.goal_none');
    return { value, text: here === undefined ? none : `${none}. ${t('map.follow.you_at', distance(here))}` };
});
/** A goal at a step of the bar. */
function pick(step: number) {
    const { way, segments, outing } = props.ctl.trips.state.follow ?? {};
    if (!way || !segments) return;
    if (step <= 0 || step >= steps.value) return props.ctl.trips.aimFollow(step <= 0 ? 'start' : 'end');
    const metres = (step / steps.value) * way.lengthM;
    const place = placeAlong(segments, metres / way.lengthM, outing?.returns ?? false);
    if (!place) return;
    props.ctl.trips.aimFollow({ lat: place[1], lon: place[0] });
    picked.value = { metres, atM: props.ctl.trips.state.follow?.toGoal?.atM };
}
const canTell = computed(() => shown.value?.source !== 'link' && props.ctl.state.recorder.phase === 'idle');
const said = computed(() => {
    const goal = shown.value?.goal;
    if (!goal) return t('map.follow.goal_pick');
    return goal === 'place' ? t('map.follow.goal_point') : t('map.follow.goal_end');
});
const aim = (end: 'start' | 'end') =>
    props.ctl.trips.aimFollow(props.ctl.trips.state.follow?.goal === end ? null : end);
/** The button goes with the goal: the focus is then on the end that was chosen, or on the first. */
function clear(event: Event) {
    const end = props.ctl.trips.state.follow?.goal === 'end' ? 'end' : 'start';
    props.ctl.trips.aimFollow(null);
    void holdFocus(event.target, nextTick(), [`[data-testid=map-goal-${end}]`]);
}
function whole() {
    const { segments } = props.ctl.trips.state.follow ?? {};
    props.ui.pair = null;
    if (segments) props.view.fit(segments);
    focusTestId('map-pair-route');
}
</script>

<template>
    <section
        v-if="shown && !details"
        id="map-route-sheet"
        ref="root"
        class="map-sheet map-sheet-route comes from-below"
        :inert="leaving"
        data-testid="map-route-sheet"
        :aria-label="shown.name"
    >
        <div class="map-sheet-head">
            <h2>
                <button
                    type="button"
                    class="map-follow-name map-info-name"
                    data-testid="map-follow-name"
                    :title="t('map.follow.about')"
                    @click="inspect"
                >
                    <span>{{ shown.name }}</span><AppIcon name="info" :size="17" />
                </button>
            </h2>
            <button
                v-if="canTell"
                type="button"
                class="map-sheet-link"
                data-testid="map-follow-about"
                @click="emit('about')"
            >
                {{ t('map.follow.about') }}
            </button>
            <button
                type="button"
                class="square map-follow-hide"
                data-testid="map-follow-hide"
                :aria-label="t('map.follow.hide')"
                :title="t('map.follow.hide')"
                @click="emit('hide')"
            >
                <AppIcon name="chevron-down" :size="22" />
            </button>
        </div>
        <div v-if="shown.way" class="map-along">
            <i
                v-if="goalM !== null"
                class="map-along-goal"
                aria-hidden="true"
                :style="{ left: percent(goalM, shown.way.lengthM) }"
            ></i>
            <i
                v-if="shown.seen?.along"
                class="map-along-here"
                aria-hidden="true"
                :style="{ left: percent(shown.seen.along.alongM, shown.way.lengthM) }"
            ></i>
            <input
                type="range"
                data-testid="map-goal-along"
                min="0"
                :max="steps"
                :value="along.value"
                :aria-label="t('map.follow.goal_along')"
                :aria-valuetext="along.text"
                @input="pick(($event.target as HTMLInputElement).valueAsNumber)"
            />
        </div>
        <div v-if="shown.way" class="map-ends" role="group" :aria-label="t('map.follow.goal')">
            <button
                v-for="{ end, text, metres } in ends"
                :key="end"
                type="button"
                :data-testid="`map-goal-${end}`"
                :aria-pressed="shown.goal === end"
                @click="aim(end)"
            >
                <strong>{{ metres === undefined ? '–' : wayText(metres, number) }}</strong><span>{{ text }}</span>
                <span v-if="shown.way.closed" class="sr-only">{{
                    end === 'start' ? t('map.follow.way_back') : t('map.follow.way_on')
                }}</span>
            </button>
        </div>
        <div v-if="shown.way" class="map-goal-line">
            <p role="status">{{ said }}</p>
            <button v-if="shown.goal" type="button" class="map-sheet-link" data-testid="map-goal-clear" @click="clear">
                {{ t('map.follow.goal_clear') }}
            </button>
        </div>
        <button
            type="button"
            class="map-layer map-tell"
            role="switch"
            data-testid="map-follow-tell"
            :data-state="shown.tell ? 'on' : 'off'"
            :aria-checked="shown.tell"
            @click="props.ctl.trips.tellFollow(!shown.tell)"
        >
            <span>{{ t('map.follow.tell') }}</span><i aria-hidden="true"></i>
        </button>
        <div class="map-sheet-actions">
            <button type="button" class="btn outline" data-testid="map-follow-whole" @click="whole">
                {{ t('map.follow.whole') }}
            </button>
            <button type="button" class="btn outline" data-testid="map-follow-stop" @click="emit('stop')">
                <AppIcon name="x" :size="19" />{{ t('map.follow.stop') }}
            </button>
        </div>
    </section>
    <FollowDetails v-if="shown" :ctl="ctl" :open="details" :follow="shown" :view="view" @close="emit('hide')" />
</template>
