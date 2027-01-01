<script setup vapor lang="ts">
// The bar while a route is followed (`map-pair`, R27), in the place of the actions and of the walk's own bar: two halves, each a
// button with a small sign drawn like its line on the map, so that the bar is the legend too. The left half is the route
// (`map-pair-route`): on it, or how far it is to its nearest point with an arrow that points there on the map as it is turned,
// or, once a goal is chosen, how far that is along the route. The right half is the walk (`map-pair-walk`: time and distance), or
// Record trip before there is one. A press on a half opens its sheet, and the same press closes it
// (`RouteSheet.vue`, `WalkSheet.vue`).
//
// A long name is cut, a number never: each half says how long its text is, and the type is as large as
// that leaves room for (`map.css`).
//
// "Tell me if I leave the route" is said in the toast, with two pulses where the browser vibrates, and one on coming back.
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { numbersText, wayText } from '../../record/format';
import { bearingTo, eighthOf } from '../../trips/drawn';
import AppIcon from '../ui/AppIcon.vue';
import { followNews, type ScreenUi } from './screen';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    view: MapView;
    on: boolean;
    now: number;
    shared: string | null;
}>();
const { t, number } = useI18n();

const follow = computed(() => props.ctl.trips.state.follow);
const walk = computed(() => {
    void props.ctl.state.recorder;
    return props.ctl.numbers(props.now);
});

/** What the route's half says: beside its name, or in its place once a goal has the line under it. */
const route = computed(() => {
    const { name = '', seen = null, goal = null, toGoal = null, way = null } = follow.value ?? {};
    if (followNews(props.ctl).lost) return { name, value: t('map.follow.no_position') };
    if (!seen) return { name, value: t('map.status.waiting') };
    if (seen.off) {
        const distance = wayText(seen.awayM, number);
        return {
            name,
            value: walk.value ? t('map.follow.from_route', { distance }) : t('map.follow.to_route', { distance }),
            points: true,
        };
    }
    if (toGoal) {
        const left = { distance: wayText(toGoal.leftM, number) };
        const value =
            goal === 'place'
                ? t('map.follow.to_goal', left)
                : goal === 'end' && !way?.closed
                  ? t('map.follow.to_end', left)
                  : t('map.follow.to_start', left);
        return { name: t('map.follow.on_route'), value };
    }
    return { name, value: t('map.follow.on_route') };
});
/** Which way the nearest place of the route is, from north; `null` while that is not known. */
const bearing = computed(() => {
    const here = props.ctl.state.position;
    const to = follow.value?.seen?.nearest;
    return here && to ? bearingTo(here, to) : null;
});
/** Where the arrow points: there, on the map as it is turned. */
const turn = ref(0);
watch(
    () => (bearing.value === null ? 0 : Math.round(bearing.value - props.view.bearing)),
    // The short way round: past north it goes on, and not back all the way.
    (to) => (turn.value += ((((to - turn.value + 180) % 360) + 360) % 360) - 180),
    { immediate: true },
);
const mine = computed(() => {
    const numbers = walk.value;
    if (!numbers) return null;
    const { time, distance } = numbersText(numbers, number);
    const label = numbers.status === 'paused' ? t('map.status.paused') : t('map.walk.mine');
    return {
        label,
        status: numbers.status,
        value: numbers.status === 'waiting' ? t('map.status.waiting') : `${time} · ${distance}`,
    };
});

const root = useTemplateRef<HTMLElement>('root');
const { shown, leaving } = useLeaving(() => props.on && { route: route.value, mine: mine.value }, root);
// Record trip and the walk's half trade places in the right half (R43), so both are in it for a moment.
const { shown: walked, leaving: walkedLeaves } = useLeaving(
    () => shown.value?.mine,
    useTemplateRef<HTMLElement>('walkHalf'),
);
const { shown: recordable, leaving: recordLeaves } = useLeaving(
    () => !!shown.value && !shown.value.mine,
    useTemplateRef<HTMLElement>('recordHalf'),
);

function press(half: 'route' | 'walk') {
    // In full screen the bar is in for its news alone, and a sheet is no part of that.
    props.ui.fullscreen = false;
    const active = props.ui.pair === 'details' ? 'route' : props.ui.pair;
    props.ui.pair = active === half ? null : half;
}

/** A short buzz where the browser has one (not iOS Safari). */
function buzz(pattern: number | number[]) {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
}
// Each event is a count that went up, so the same event twice is told twice.
const told = (count: 'strays' | 'returns', tell: () => void) =>
    watch(
        () => follow.value?.[count],
        (now, before) => {
            if (now !== undefined && before !== undefined && now > before) tell();
        },
    );
told('strays', () => {
    props.ui.say(t('map.follow.off_route'), 'map-follow-off');
    buzz([200, 100, 200]);
});
told('returns', () => {
    props.ui.say(t('map.follow.back_on_route'));
    buzz(120);
});
onBeforeUnmount(() => props.ctl.trips.stopFollow());
</script>

<template>
    <section v-if="shown" ref="root" class="map-pair comes from-below" :inert="leaving" data-testid="map-pair">
        <button
            type="button"
            class="map-half"
            data-testid="map-pair-route"
            :data-long="shown.route.value.length > 10 ? '' : undefined"
            :aria-expanded="ui.pair === 'route' || ui.pair === 'details'"
            :aria-controls="ui.pair === 'details' ? 'map-follow-details' : 'map-route-sheet'"
            :style="{ '--chars': shown.route.value.length + (shown.route.points ? 2 : 0) }"
            @click="press('route')"
        >
            <span class="map-half-name"
                ><i class="map-sign" data-line="route" aria-hidden="true"></i><span>{{ shown.route.name }}</span></span
            >
            <strong data-testid="map-follow-state"
                ><svg
                    v-if="shown.route.points"
                    class="map-half-arrow"
                    viewBox="0 0 12 16"
                    aria-hidden="true"
                    :style="{ rotate: `${turn}deg` }"
                >
                    <path d="M6 0 12 16 6 12 0 16Z" /></svg
                >{{ shown.route.value }}</strong
            ><!-- What the arrow shows, for who does not see it: by the compass, however the map is turned. -->
            <span v-if="shown.route.points && bearing !== null" class="sr-only">{{
                t(`map.follow.towards.${eighthOf(bearing)}`)
            }}</span>
        </button>
        <button
            v-if="walked"
            ref="walkHalf"
            type="button"
            class="map-half map-half-walk comes from-below"
            :inert="walkedLeaves"
            :data-state="walked.status"
            data-testid="map-pair-walk"
            :aria-expanded="ui.pair === 'walk'"
            aria-controls="map-walk-sheet"
            :style="{ '--chars': walked.value.length }"
            @click="press('walk')"
        >
            <span class="map-half-name"
                ><i class="map-sign" data-line="walk" aria-hidden="true"></i><span>{{ walked.label }}</span
                ><template v-if="shared"
                    ><AppIcon name="users" :size="14" /><span class="sr-only">{{ shared }}</span></template
                ></span
            >
            <strong data-testid="map-pair-numbers">{{ walked.value }}</strong>
        </button>
        <button
            v-if="recordable"
            ref="recordHalf"
            type="button"
            class="map-record comes from-below"
            :inert="recordLeaves"
            :data-testid="leaving || recordLeaves ? undefined : 'map-record'"
            @click="props.ctl.pressRecord()"
        >
            <i class="map-record-mark" aria-hidden="true"></i><span>{{ t('map.record.start') }}</span>
        </button>
    </section>
</template>
