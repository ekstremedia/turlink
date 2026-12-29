<script setup vapor lang="ts">
// The title opens these facts even while recording. They belong to the followed line alone, so the finder and trip
// reader stay closed. Only public paths use map terrain. A private or cut track never supplies a terrain lookup.
import { computed, shallowRef, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import { distanceKmText, metresText, profileState, runningTimeText, wholeMetres } from '../../record/format';
import type { Follow } from '../../trips/types';
import AppDialog from '../ui/AppDialog.vue';
import HeightProfile from './HeightProfile.vue';

const props = defineProps<{ open: boolean; follow: Follow; view: MapView }>();
const emit = defineEmits<{ close: [] }>();
const { t, date, number } = useI18n();
const { shown } = useLeaving(() => props.open && props.follow, useTemplateRef<HTMLElement>('content'));
const facts = computed(() => shown.value?.facts);
const distance = computed(() => facts.value?.distanceM ?? shown.value?.way?.lengthM);

// Only a single path has a direction for a graph. Ignore a late result when the dialog or this follow has ended.
const terrain = shallowRef<number[]>();
let measured: Follow['segments'] | undefined;
watch(
    () => props.open && props.follow.source === 'outing' && props.follow.way && props.follow.segments,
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
const profile = computed(() => profileState(facts.value?.heights ?? terrain.value ?? []));
</script>

<template>
    <AppDialog :open="open" :title="follow.name" @close="emit('close')">
        <div v-if="shown" ref="content" class="map-dialog map-follow-details" data-testid="map-follow-details">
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
            <template v-if="shown.way">
                <p v-if="profile.state === 'drawn'">
                    {{ shown.outing ? t('map.follow.terrain') : t('map.profile.label') }}
                </p>
                <HeightProfile v-if="profile.state === 'drawn' || (shown.outing && !terrain)" :profile="profile" />
                <p v-else>{{ t('map.follow.no_profile') }}</p>
            </template>
            <p v-if="facts?.startedAtMs">
                {{ t('map.follow.recorded', { date: date(facts.startedAtMs, { dateStyle: 'long' }) }) }}
            </p>
            <p v-for="(note, i) in facts?.notes" :key="i">{{ note }}</p>
        </div>
    </AppDialog>
</template>
