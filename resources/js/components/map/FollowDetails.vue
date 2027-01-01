<script setup lang="ts">
// The title opens these facts even while recording. They belong to the followed line alone, so the finder and trip
// reader stay closed. Only public paths use map terrain. A private or cut track never supplies a terrain lookup.
// Like RouteHost, use the virtual DOM here to keep Vapor's dynamic component helpers off every page.
import { computed, shallowRef, useTemplateRef, watch, type Component } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import { distanceKmText, metresText, profileState, runningTimeText, wholeMetres } from '../../record/format';
import type { Controller } from '../../record/controller';
import type { Follow } from '../../trips/types';
import AppIcon from '../ui/AppIcon.vue';
import HeightProfile from './HeightProfile.vue';
import { routeFinderSource } from './route-finder-source';
import { focusTestId } from './screen';

const props = defineProps<{ open: boolean; ctl: Controller; follow: Follow; view: MapView }>();
const emit = defineEmits<{ close: [] }>();
const { t, date, number } = useI18n();
const { shown, leaving } = useLeaving(() => props.open && props.follow, useTemplateRef<HTMLElement>('content'));
// Only the current device recording supplies capture times. The route in the catalogue has none.
function photoRoute() {
    const ctl = props.ctl;
    const walk = ctl.state.recorder.trip;
    const lines = props.follow.segments;
    if (!walk || walk.owner !== ctl.trimming.owner()) return { lines };
    const current = () =>
        walk.uuid === ctl.state.recorder.trip?.uuid &&
        walk.owner === ctl.trimming.owner() &&
        ctl.state.recorder.phase === 'recording';
    return {
        lines,
        async getFixes() {
            if (!current()) return [];
            const fixes = await ctl.trimming.store.fixes(walk.uuid);
            return current() ? fixes : [];
        },
    };
}
const facts = computed(() => shown.value?.facts);
const distance = computed(() => facts.value?.distanceM ?? shown.value?.way?.lengthM);

// The public preview has already loaded the interactive chart. Keep its code off the initial map and private walks.
const chart = shallowRef<Component>();
// A walk can be followed offline, even when the online photo tools are unavailable.
const PhotoButton = shallowRef<typeof import('../../route-photos/PhotoButton.vue').default>();
watch(
    () => props.open,
    (open) => {
        if (!open) return;
        focusTestId('map-follow-details-title');
        if (!PhotoButton.value && (props.follow.outing || props.follow.onServer)) {
            void import('../../route-photos/PhotoButton.vue')
                .then((module) => (PhotoButton.value = module.default))
                .catch(() => {});
        }
        if (props.follow.facts?.profile && !chart.value) {
            // Even without the optional chart module the retained heights still draw offline.
            void routeFinderSource
                .component()
                .then(({ Profile }) => (chart.value = Profile))
                .catch(() => {});
        }
    },
    { immediate: true },
);

// Only a single catalogue path needs terrain. Never replace the heights a walker chose to publish.
const catalogue = computed(() => props.follow.source === 'outing' && !props.follow.facts?.byline);
const terrain = shallowRef<number[]>();
let measured: Follow['segments'] | undefined;
watch(
    () => props.open && catalogue.value && props.follow.way && props.follow.segments,
    async (segments, _, cleanup) => {
        if (!segments || measured === segments) return;
        let closed = false;
        cleanup(() => (closed = true));
        terrain.value = undefined;
        const tiles = props.view.live()?.fetchTerrain;
        const returns = !!props.follow.outing?.returns;
        const heights = tiles
            ? await import('../../routes/follow-profile')
                  .then(({ terrainProfile }) => terrainProfile(segments, returns, () => closed, tiles))
                  .catch(() => [])
            : [];
        if (closed) return;
        terrain.value = heights;
        if (heights.length) measured = segments;
    },
);
const profile = computed(() =>
    profileState(facts.value?.profile?.map(([, h]) => h) ?? facts.value?.heights ?? terrain.value ?? []),
);
</script>

<template>
    <aside
        v-if="shown"
        id="map-follow-details"
        ref="content"
        class="map-finder map-follow-details"
        data-testid="map-follow-details"
        :inert="leaving"
        aria-labelledby="map-follow-details-title"
    >
        <header class="map-finder-title">
            <h2 id="map-follow-details-title" tabindex="-1" data-testid="map-follow-details-title">{{ shown.name }}</h2>
            <button
                type="button"
                class="square"
                data-testid="map-follow-details-close"
                :aria-label="t('nav.close')"
                @click="emit('close')"
            >
                <AppIcon name="x" :size="22" />
            </button>
        </header>
        <div class="map-finder-scroll">
            <strong v-if="facts?.byline">{{ facts.byline }}</strong>
            <dl class="map-stats map-stats-dialog">
                <div v-if="distance != null">
                    <dt>{{ facts?.mapped ?? t('map.numbers.distance') }}</dt>
                    <dd>{{ distanceKmText(distance, number) }}</dd>
                </div>
                <div v-if="facts?.ascentM != null">
                    <dt>{{ t('map.numbers.ascent') }}</dt>
                    <dd>{{ metresText(facts.ascentM, number) }}</dd>
                </div>
                <div v-if="facts?.durationS != null">
                    <dt>{{ t('map.numbers.time') }}</dt>
                    <dd>{{ runningTimeText(facts.durationS * 1000) }}</dd>
                </div>
                <div v-if="profile.state === 'drawn'">
                    <dt>{{ t('map.numbers.height') }}</dt>
                    <dd>
                        {{ number(wholeMetres(Math.min(...profile.samples))) }}–{{
                            metresText(Math.max(...profile.samples), number)
                        }}
                    </dd>
                </div>
            </dl>
            <component
                v-if="chart && facts?.profile && shown.way && shown.segments[0]"
                :is="chart"
                :samples="facts.profile"
                :line="shown.segments[0]"
                :total="facts.distanceM ?? shown.way.lengthM"
                :returns="!!shown.outing?.returns"
                :view="view"
            />
            <template v-else-if="shown.way">
                <p v-if="profile.state === 'drawn'">
                    {{ catalogue ? t('map.follow.terrain') : t('map.profile.label') }}
                </p>
                <HeightProfile v-if="profile.state === 'drawn' || (catalogue && !terrain)" :profile="profile" />
                <p v-else>{{ t('map.follow.no_profile') }}</p>
            </template>
            <PhotoButton
                v-if="PhotoButton && open && (shown.outing || shown.onServer)"
                :target="
                    shown.outing
                        ? { kind: 'route', id: shown.outing.id, revision: shown.outing.revision }
                        : { kind: 'trip', id: shown.uuid, revision: '' }
                "
                :route="photoRoute"
                :title="shown.name"
                :view="view"
            />
            <p v-if="facts?.description" :lang="facts.lang">{{ facts.description }}</p>
            <ul v-if="facts?.places?.length">
                <li v-for="(place, i) in facts.places" :key="i">
                    <AppIcon name="map-pin" :size="18" />
                    <span
                        >{{ place.label }}<small v-if="place.note" :lang="facts.lang"> · {{ place.note }}</small></span
                    >
                </li>
            </ul>
            <p v-if="facts?.startedAtMs">
                {{ t('map.follow.recorded', { date: date(facts.startedAtMs, { dateStyle: 'long' }) }) }}
            </p>
            <p v-if="facts?.changes" class="map-small" :lang="facts.lang">{{ facts.changes }}</p>
            <p class="map-small" v-for="(note, i) in facts?.notes" :key="i">{{ note }}</p>
        </div>
    </aside>
</template>
