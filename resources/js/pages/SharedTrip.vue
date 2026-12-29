<script setup lang="ts">
// The page of a share code, `/t/{code}` (`src/http/handlers/shared_page.rs`), for anyone with the link: no session, no cookie,
// `private, no-store` and `noindex`. It shows the sharer's name, how much of each end the share hides and, read-only, the trip's
// numbers, graphs, map and 3D flyover, and offers "Walk the same trip" and, only where the share allows it, the GPX.
//
// **The server sends the page no point and no number of the trip**: the sharer's name, the trip's name, the hidden metres,
// whether the GPX is allowed and whether nothing is left to show once the ends are cut. The browser reads the CUT track from
// `GET /api/shared/{code}` (the one policy, `TripPolicy::reading_by_code`) with no credentials and draws the view from that, so
// nothing of a hidden end is in the page or in anything it fetches. A code withdrawn while the page is open answers that read
// with `404` and the page then says what the server's own "no longer available" page says (`ServerTripStage`). It is asked again
// while the page is there, a trip that is too short included (`trips/share-watch.ts`), and a trip that is gone takes the GPX, the
// walk and everything the page says of it along. Only the code the apps open an own trip's 3D view with is not asked about: it
// runs out after ten minutes, and nobody withdrew anything.
//
// "Walk the same trip" opens `/map#walk={code}`, where the map follows the cut route the code reads (`MapScreen.vue`): the route
// followed is never more than what this page shows. The ids are the contract's
// (`docs/map-screen.md`, "The page of a share link").
import { computed, ref } from 'vue';
import '../../css/shared-trip.css';
import LanguageSwitcher from '../components/LanguageSwitcher.vue';
import ServerTripStage from '../components/ServerTripStage.vue';
import TripPageBar from '../components/TripPageBar.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import { useI18n, type LanguageLink } from '../i18n';
import type { ServerPageState } from '../trips/server-page';
import { watchShare } from '../trips/share-watch';

const props = defineProps<{
    languages: LanguageLink[];
    tilesUrl: string;
    code: string;
    /** `own_view`: the code is the short one an app opens the 3D view of the person's own trip with. */
    trip: {
        name: string | null;
        owner: string;
        hidden_m: number;
        gpx: boolean;
        too_short: boolean;
        own_view: boolean;
    };
}>();

const { t, number, path } = useI18n();
const code = encodeURIComponent(props.code);
// Written out, not looked up by a built key, so that the key check sees every text used. A withdrawn code says what the server's
// own page says (`shared_trip.html`), word for word. A trip that is there with no point to show is the owner's page's sentence.
const words = {
    loading: t('share.page.loading'),
    failed: t('share.page.failed'),
    gone: t('share.page.unavailable_title'),
    goneBody: t('share.page.unavailable'),
    empty: t('trip.page.empty'),
    simplified: (shown: number, total: number) =>
        t('trip.page.simplified', { shown: number(shown), total: number(total) }),
};

// There is a route to walk, and a file with a point in it, only while there is a trip to show: not when the cut leaves nothing,
// nor once the code is dead (a withdrawn code, or a trip with no point), which the stage learns when it reads.
// (`/map#walk=` would only say it failed.)
const stage = ref<ServerPageState>('loading');
const walkable = computed(() => !props.trip.too_short && stage.value !== 'gone' && stage.value !== 'empty');
</script>

<template>
    <div class="studio trip" data-testid="shared-page" id="shared-page">
        <TripPageBar :title="t('share.page.title')">
            <a
                v-if="walkable"
                class="btn primary"
                :href="`${path('/map')}#walk=${code}`"
                data-testid="shared-walk-same"
                id="shared-walk-same"
            >
                <AppIcon name="route" :size="18" />{{ t('share.page.walk_same') }}
            </a>
            <a
                v-if="trip.gpx && walkable"
                class="btn outline export"
                :href="`/api/shared/${code}/gpx`"
                :aria-label="t('share.page.gpx')"
                data-testid="shared-gpx"
                id="shared-gpx"
            >
                <AppIcon name="download" :size="18" /><span>{{ t('share.page.gpx') }}</span>
            </a>
        </TripPageBar>

        <main class="stage">
            <div v-if="stage !== 'gone'" class="notes shared-facts">
                <p id="shared-owner" data-testid="shared-owner">{{ t('share.page.by', { name: trip.owner }) }}</p>
                <p v-if="trip.hidden_m > 0" id="shared-hidden-note" data-testid="shared-hidden-note">
                    {{ t('share.page.hidden_ends', { metres: number(trip.hidden_m) }) }}
                </p>
            </div>
            <!-- Nothing is left of a trip that is all hidden end: no view, and no read of a track that is empty, so the first
                 question is what tells when the share ends. -->
            <ServerTripStage
                kind="code"
                :url="`/api/shared/${code}`"
                :fallback-name="trip.name ?? t('share.page.title')"
                :tiles-url="tilesUrl"
                :too-short="trip.too_short"
                :watch-share="
                    trip.own_view ? undefined : (clock) => watchShare(props.code, clock, { atOnce: trip.too_short })
                "
                :words="words"
                @state="stage = $event"
            >
                <template #too-short>
                    <p id="shared-too-short" data-testid="shared-too-short">{{ t('share.page.too_short') }}</p>
                </template>
            </ServerTripStage>
        </main>

        <footer class="studio-foot wrap">
            <LanguageSwitcher :languages="languages" />
        </footer>
    </div>
</template>
