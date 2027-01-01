<script setup lang="ts">
// The inspector of an open trip: the trip's name and how many points it has, its metrics
// with their icons, what else the file holds (places), and the line that says the trip stays on this device. It is the
// side panel from 920 px, and under the map below that, where only the name and the first metrics show and the
// details button lifts the rest into a sheet over the map (`open`, the page's `.details` class: studio.css).
//
// The speed or pace choice and the before-and-after figures sit below the metrics in Overview.
// The suggested GPS fixes and history controls belong to Edit.
//
// With editing on (the toolbar's Overview/Edit switch) the inspector is the "Edit track" panel instead
// (`EditToolbar`), at every width: the trip's name stays for screen readers, the metrics, places and the sheet
// are gone, and the before-and-after and the suggestions go inside the panel, above "Done". The panel is under the map
// on a phone and a tablet, not behind the sheet: the tools and the map are used together.
import { accountPlan } from '../gpx/account-plan';
import { storyKey } from '../trips/story';
import { computed, inject, nextTick, ref } from 'vue';
import { holdFocus } from '../focus';
import type { Editing } from '../gpx/editing';
import { keyPlaces } from '../gpx/places';
import type { SavedCopy } from '../gpx/saved';
import type { Suggestion, Track, Waypoint } from '../gpx/track';
import type { TripMap } from '../map/trip-map';
import { useI18n } from '../i18n';
import { formattersFor, type SpeedStyle } from '../units';
import SpeedSwitch from './SpeedSwitch.vue';
import TrackTotals from './TrackTotals.vue';
import TripKeepLine from './TripKeepLine.vue';
import TripPlaces from './TripPlaces.vue';
import AppIcon from './ui/AppIcon.vue';

const story = inject(storyKey, null);
const account = inject(accountPlan, null);
const props = defineProps<{
    name: string;
    track: Track;
    map?: TripMap | null;
    suggestions: Suggestion[];
    moreSuggestions: boolean;
    speedStyle: SpeedStyle;
    /** The editor of the tool's file; left out, the inspector is read-only (no tools, no spike suggestions, no kept copy). */
    editing?: Editing;
    panel?: typeof import('../gpx/file-editor').Panel;
    keep?: SavedCopy;
    /** The sheet of details is up (below 920 px). */
    open: boolean;
}>();
// `place`: a key place was pressed; the page puts the shared cursor `distanceM` metres along the trip.
const emit = defineEmits<{ toggle: []; speed: [style: SpeedStyle]; place: [distanceM: number] }>();

const { t, number } = useI18n();
const units = formattersFor({ t, number });
const along = computed(() => keyPlaces(props.track));
const on = props.editing?.on ?? ref(false);

/** On a phone the list covers the map. Restore focus to the sheet handle when it closes. */
function showWaypoint(waypoint: Waypoint, event: MouseEvent) {
    if (!props.map?.focusPlace(waypoint, event) || !props.open) return;
    emit('toggle');
    void nextTick(() => document.querySelector<HTMLElement>('[data-trip="details"]')?.focus({ preventScroll: true }));
}
</script>

<template>
    <section class="inspector" :class="{ editing: on }" aria-labelledby="gpx-trip-title">
        <!-- While editing the name is for screen readers (the page's one heading 1) and the details
             button is gone with the sheet. -->
        <div class="trip-title" :class="{ 'sr-only': on }">
            <div>
                <h1 id="gpx-trip-title">
                    {{ story?.trip.value?.name || (track.edit.renamed && track.title) || name }}
                </h1>
                <p class="muted-line">
                    <AppIcon name="route" :size="16" />
                    <!-- One of them is written in the singular: "1 point", not "1 points". -->
                    <template v-if="track.line === 'none'">
                        {{
                            track.waypoints.length === 1
                                ? t('gpx.trip.waypoints_one', { count: units.count(1) })
                                : t('gpx.trip.waypoints', { count: units.count(track.waypoints.length) })
                        }}
                    </template>
                    <template v-else>{{
                        track.pointCount === 1
                            ? t('gpx.trip.points_one', { count: units.count(1) })
                            : t('gpx.trip.points', { count: units.count(track.pointCount) })
                    }}</template>
                </p>
            </div>
            <button
                v-if="!on"
                type="button"
                class="square phone-detail"
                :aria-expanded="open"
                aria-controls="gpx-trip-more"
                :aria-label="t('gpx.details.toggle')"
                data-trip="details"
                @click="emit('toggle')"
            >
                <AppIcon name="chevron-up" />
            </button>
        </div>

        <p v-if="!story && !on && track.description" class="trip-description">{{ track.description }}</p>
        <TrackTotals
            v-if="!on && track.totals"
            :totals="track.totals"
            :planned="track.line === 'route'"
            :drawn="track.edit.drawn"
            :speed-style="speedStyle"
        />

        <component v-if="story?.actions" :is="story.actions" :track="track" />
        <component v-if="story?.panel.value" :is="story.panel.value" :distance="units.distance" />
        <div v-else-if="story?.panelFailed.value" class="story-lost comes" data-testid="trip-story-lost">
            <p role="alert">{{ t('trip.story.failed') }}</p>
            <button
                type="button"
                class="btn outline"
                data-testid="trip-story-retry"
                @click="holdFocus($event.target, story.loadPanel(), ['[data-testid=trip-story]'])"
            >
                {{ t('trip.page.retry') }}
            </button>
        </div>

        <!-- The same box in both views: the editing tools' live region is in it, and a region that is made anew when
             editing is switched on would not be read. -->
        <div id="gpx-trip-more" class="rest">
            <SpeedSwitch
                v-if="!on && track.speed"
                :current="speedStyle"
                @choose="(style: SpeedStyle) => emit('speed', style)"
            />
            <component
                :is="panel"
                v-if="editing && panel"
                :editing="editing"
                :track="track"
                :suggestions="suggestions"
                :more-suggestions="moreSuggestions"
            />
            <TripPlaces
                v-if="!on && (story?.panelFailed.value || !story?.trip.value?.places?.length)"
                :waypoints="track.waypoints"
                :routes="track.routes"
                :along="along"
                :can-show="!!map"
                @waypoint="showWaypoint"
                @go="(distanceM: number) => emit('place', distanceM)"
            />
        </div>

        <div class="sidebar-end">
            <!-- "Stays on this device" is true of a file opened in the tool and not of a trip the server holds. -->
            <p v-if="!on && keep && !account?.plan.value" class="muted-line">
                <AppIcon name="lock-keyhole" :size="15" />{{ t('gpx.open.privacy') }}
            </p>
            <template v-if="account?.plan.value">
                <p v-if="account.plan.value.amendment" class="keep-line" data-testid="amendment-status">
                    {{ t('gpx.community.amending', { revision: account.plan.value.revision }) }}
                </p>
                <p v-else class="keep-line">
                    {{
                        account.dirty.value
                            ? t('gpx.menu.unsaved', { name: account.plan.value.route.title })
                            : t('gpx.community.saved')
                    }}
                </p>
                <p v-if="account.plan.value.route.credit" class="keep-line">
                    {{ account.plan.value.route.credit.title }} ·
                    <template v-if="account.plan.value.route.credit.author">
                        {{ account.plan.value.route.credit.author }} ·
                    </template>
                    {{ account.plan.value.route.credit.licence }}
                </p>
            </template>
            <TripKeepLine v-else-if="keep" :keep="keep" />
        </div>
    </section>
</template>
