<script setup vapor lang="ts">
// The places of the trip, in the inspector: an icon, the name and a figure, joined
// by a dashed line.
//
// First the key points of the trip itself (`along`: start, highest point, finish; `gpx/places.ts`). Each is a button
// with its distance along the trip, and pressing it asks the page to put the shared cursor there (`go`), so the map
// marks the place and the graph reads it. Then what the file holds besides the line: its waypoints (the places the
// map marks) and, beside a recorded track, its planned routes. A list is cut after `SHOWN` entries, because a file
// can hold thousands of waypoints and a page of thousands of rows helps nobody; the map marks them all.
import { computed } from 'vue';
import type { KeyPlace, KeyPlaceKind } from '../gpx/places';
import type { PlannedRoute, Waypoint } from '../gpx/track';
import { useI18n } from '../i18n';
import { formattersFor } from '../units';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ waypoints: Waypoint[]; routes: PlannedRoute[]; along: KeyPlace[]; canShow?: boolean }>();
const emit = defineEmits<{ go: [distanceM: number]; waypoint: [place: Waypoint, event: MouseEvent] }>();

// The icons the page already carries: a new one is bytes every visitor loads, for a row that is a word and a number.
const ICONS = { start: 'map-pinned', peak: 'mountain-snow', finish: 'map-pin' } as const satisfies Record<
    KeyPlaceKind,
    string
>;

/** A row's name. The highest point is named as the totals name it: one text for it, not two that say the same. */
const label = (kind: KeyPlaceKind) =>
    kind === 'start' ? t('gpx.places.start') : kind === 'peak' ? t('gpx.totals.highest') : t('gpx.places.finish');

/** How many entries of a list are written out. */
const SHOWN = 100;

const { t, number } = useI18n();
const units = formattersFor({ t, number });

const shownWaypoints = computed(() => props.waypoints.slice(0, SHOWN));
const shownRoutes = computed(() => props.routes.slice(0, SHOWN));
</script>

<template>
    <section
        v-if="along.length > 0 || shownWaypoints.length > 0 || shownRoutes.length > 0"
        class="places"
        data-places="section"
    >
        <div v-if="along.length > 0" data-places="along">
            <h2>{{ t('gpx.places.along') }}</h2>
            <ul>
                <li v-for="place in along" :key="place.kind">
                    <button type="button" :data-place="place.kind" @click="emit('go', place.distanceM)">
                        <AppIcon :name="ICONS[place.kind]" :size="17" />
                        <span>{{ label(place.kind) }}</span>
                        <small>{{ units.distance(place.distanceM) }}</small>
                    </button>
                </li>
            </ul>
        </div>
        <div v-if="shownRoutes.length > 0" data-places="routes">
            <h2>{{ t('gpx.places.routes') }}</h2>
            <ul>
                <li v-for="(route, i) in shownRoutes" :key="i">
                    <AppIcon name="route" :size="17" />
                    <span>{{ route.name ?? t('gpx.places.unnamed_route') }}</span>
                    <small>{{ units.distance(route.distanceM) }}</small>
                </li>
            </ul>
        </div>
        <div v-if="shownWaypoints.length > 0" data-places="waypoints">
            <h2>{{ t('gpx.places.waypoints') }}</h2>
            <ul>
                <li v-for="(waypoint, i) in shownWaypoints" :key="i">
                    <button
                        type="button"
                        :disabled="!canShow"
                        :title="t('gpx.places.show')"
                        :aria-description="t('gpx.places.show')"
                        @click="emit('waypoint', waypoint, $event)"
                    >
                        <AppIcon name="map-pinned" :size="17" />
                        <span>{{ waypoint.name ?? t('gpx.places.unnamed_waypoint') }}</span>
                        <small v-if="waypoint.ele !== null">{{ units.height(waypoint.ele) }}</small>
                    </button>
                    <small v-if="waypoint.desc" class="desc">{{ waypoint.desc }}</small>
                </li>
            </ul>
            <p v-if="props.waypoints.length > SHOWN" class="more">
                {{ t('gpx.places.more', { count: units.count(props.waypoints.length - SHOWN) }) }}
            </p>
        </div>
    </section>
</template>
