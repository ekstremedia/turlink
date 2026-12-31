<script setup lang="ts">
// The /kart page: the map, your position, and recording a walk. The page is the same document for everyone (no session,
// no cookie, cacheable: `src/routes/pages.rs`), so who is looking is found out here, in the browser: `GET /account/me`,
// and only when this device's `turlink-account` hint says someone is signed in (`record/account.ts`). The walk is kept
// on the device first and sent to the account in numbered batches (`record/sync.ts`); a guest's stays on the device.
//
// This page is the virtual-DOM component Inertia needs; the screen is Vapor components over one controller
// (`record/controller.ts`). What this page loads up front is the controller and the screen. The share sheet is the page's to
// bring (`ShareHost`: the review's "Share" asks the controller, and the sheet and its texts are fetched then, not before). The
// map (MapLibre, in a chunk of its own) is fetched from the moment the page is mounted, in parallel with the device's store and
// the account question. The WebAssembly core comes when something needs it (a recording, a followed route, a trip that is opened
// or downloaded, a hidden zone that is saved, the finder's distances), and ahead of the press once the finder has a trip to open.
// The screen is up as soon as the store is open and does not wait for the server (`/account/me` has a few seconds, then the page
// records locally and asks again: `record/account.ts`).
import { router } from '@inertiajs/vue3';
import WalkContours from '../components/WalkContours.vue';
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import '../../css/map.css';
import MapScreen from '../components/map/MapScreen.vue';
import ShareHost from '../components/map/ShareHost.vue';
import { useI18n, type LanguageLink } from '../i18n';
import '../map-icons';
import { accountGeneration } from '../account';
import { rememberedView } from '../map/view-memory';
import { loadUpdates } from '../record/update-retry';
import { canonicalMapPath } from '../map-address';
import { openSession, type Session } from '../record/session';

defineProps<{
    languages: LanguageLink[];
    tilesUrl: string;
    weather?: boolean;
    warnings?: boolean;
    radar?: boolean;
    satelliteEnabled?: boolean;
}>();

const page = useI18n();
const { path, t } = page;
const session = shallowRef<Session | null>(null);
// Only a return to a saved view waits for local walk recovery. Never wait for the account request.
const openedAs = accountGeneration();
const returnView = rememberedView(location);
/** Opening the session failed for a reason the page cannot mend: it says so, in place of a screen that cannot work. */
const failed = ref(false);
let gone = false;

// A suspended document can miss both storage events of a same-owner sign-out and sign-in.
const generation = ref(openedAs);
const checkGeneration = () => (generation.value = accountGeneration());
watch([() => session.value?.controller.state.account, generation], ([account], _, cleanup) => {
    if (account?.kind !== 'account') return;
    const ctl = session.value!.controller;
    const close = loadUpdates(
        () => ctl.state.account === account,
        () => import('../record/updates'),
        (module) => module.watchMap(ctl, undefined, () => import('../trips/live-friends')),
        () => {
            ctl.state.liveUnavailable = true;
        },
    );
    cleanup(() => {
        close();
        delete ctl.state.liveUnavailable;
    });
});

/** The trip whose sheet is drawn: the one asked for, and after it is closed the last one, so that the dialog can ease out. */
const shared = shallowRef<string | null>(null);
watch(
    () => session.value?.controller.state.sharing.uuid,
    (uuid) => uuid && (shared.value = uuid),
);
// Its links are the account's: when that has changed they are not left to ease out.
watch(
    () => session.value?.controller.state.account?.owner,
    () => (shared.value = null),
);
function shareFailed() {
    const ctl = session.value!.controller;
    const asked = !!ctl.state.sharing.uuid;
    // Made anew the next time, also for the same trip.
    shared.value = null;
    if (asked) ctl.shareFailed();
}

// Access must be retired even when the lazy socket import never arrived.
const concealShared = (event: Event) => {
    const ctl = session.value?.controller;
    if (event.type === 'pagehide') {
        ctl?.closeShare();
        // No time to ease out: a page kept in memory must not come back with a trip's links on it.
        shared.value = null;
    }
    ctl?.trips?.concealShared();
};
onMounted(async () => {
    // Before the view writer starts, make the address shareable without navigating again or losing Inertia state.
    const canonical = canonicalMapPath(location.pathname);
    if (canonical !== location.pathname) {
        router.replace({ url: canonical + location.search + location.hash, preserveScroll: true, preserveState: true });
    }
    window.addEventListener('pagehide', concealShared);
    window.addEventListener('offline', concealShared);
    window.addEventListener('storage', checkGeneration);
    window.addEventListener('pageshow', checkGeneration);
    // The map's chunk starts now, not when the screen has mounted: on a weak connection it is the long pole. A failure is
    // the canvas's to show, where it asks for the same module again.
    void import('../map/live').catch(() => {});
    try {
        const opened = await openSession({ lang: () => page.locale, t, navigate: (to) => location.assign(path(to)) });
        // The page may have been left while the store was opening.
        if (gone) return opened.dispose();
        session.value = opened;
        // The device could not be read after all: the screen that was up cannot work, and says so.
        opened.started.catch(() => (failed.value = true));
    } catch {
        failed.value = true;
    }
});
onBeforeUnmount(() => {
    gone = true;
    window.dispatchEvent(new Event('turlink:leave-map'));
    window.removeEventListener('pagehide', concealShared);
    window.removeEventListener('offline', concealShared);
    window.removeEventListener('storage', checkGeneration);
    window.removeEventListener('pageshow', checkGeneration);
    session.value?.dispose();
});
</script>

<template>
    <MapScreen
        v-if="session && !failed && (!returnView || session.controller.state.ready)"
        :ctl="session.controller"
        :return-view="generation === openedAs ? returnView : null"
        :languages="languages"
        :tiles-url="tilesUrl"
        :storage="session.storage"
        :weather="weather"
        :warnings="warnings"
        :radar="radar"
        :satellite-enabled="satelliteEnabled"
    />
    <main v-else class="map-screen" data-testid="map-screen" :aria-busy="!failed">
        <WalkContours v-if="failed" role="alert">
            <h1>{{ t('map.error.start') }}</h1>
        </WalkContours>
    </main>
    <!-- The review's "Share" asked for the sheet: its code and its texts are fetched now, so a guest never downloads either. It
         stands after the `v-else` pair above: between the two it would take the `v-else` for its own `v-if`. -->
    <ShareHost
        v-if="session && !failed && shared"
        :key="session.controller.state.account?.owner"
        :uuid="shared"
        :open="session.controller.state.sharing.uuid === shared"
        :api="session.controller.shares"
        @close="session.controller.closeShare()"
        @failed="shareFailed"
    />
</template>
