<script setup lang="ts">
// The stage of the two trip pages (`pages/Trip.vue`, the owner's `/turer/{uuid}`, and `pages/SharedTrip.vue`, a share code's
// `/t/{code}`): reads a trip the server holds, opens it in the viewer the /rediger-kart tool uses (so every number is
// the core's) and shows it in the trip view, **read-only** (no `editing`, no `keep`: no tools, no spike suggestions, no
// "stays on this device" line, no export dialog; the pages offer the server's own GPX where it is allowed).
//
// Like /rediger-kart it is loaded in parts: this component and the page's small model are what the page carries up
// front; the trip view (map, inspector, graphs) is its own chunk (`gpx/trip-view.ts`), asked for from the moment the
// page is mounted, so that it travels while the trip is read. The WebAssembly core is fetched only once there is a trip
// to measure.
//
// What it can be in (`trips/server-page.ts`): reading, showing the trip, the trip not there (a withdrawn code or a deleted trip:
// for a code the same sentence the server's own "no longer available" page says), a trip with no point, or a failure. A refusal
// says no more than that: the page cannot tell why a code is dead, and nor can anyone with it.
//
// What a lost connection took is fetched again by "Try again", and by itself when the browser says that the network is back (in
// poor signal it often never says that it was gone): the trip, the view or the story, whichever is missing and only that. A
// story that is lost leaves the trip where it is.
import WalkContours from './WalkContours.vue';
import AppIcon from './ui/AppIcon.vue';
import type { Component } from 'vue';
import { storyKey } from '../trips/story';
import { computed, provide, ref, shallowRef, onBeforeUnmount, onMounted, watch } from 'vue';
import { holdFocus } from '../focus';
import { createTripCursor } from '../gpx/cursor';
import { createParser } from '../gpx/parser';
import { createTripViewLoader } from '../gpx/trip-view';
import { createViewer } from '../gpx/viewer';
import { useI18n } from '../i18n';
import type { ShareClock } from '../trips/deadline';
import { createServerPage, type ServerPageState, type ServerPageOptions } from '../trips/server-page';

const props = defineProps<{
    /**
     * Whose trip it is: `owner` reads `/account/trips/{uuid}` with the session, `code` reads `/api/shared/{code}` with nothing.
     */
    kind: 'owner' | 'code';
    actions?: Component;
    url: string;
    readOwner?: ServerPageOptions['readOwner'];
    fallbackName: string;
    tilesUrl: string;
    /** Nothing is left of a trip that is all hidden end: the track is not read, and the page around the stage says so. */
    tooShort?: boolean;
    /**
     * Keeps the end of a code's share up to date while the stage is there (`trips/share-watch.ts`); returns the way to stop.
     * Left out for the owner, whose trip stays (`ServerPageOptions.ownView`).
     */
    watchShare?: (clock: ShareClock) => () => void;
    /**
     * What the stage says when there is no trip to show, in the page's words: the two pages send different texts (an owner's page
     * sends `trip.page.`, a code's `share.page.`), so each says its own and the stage names no key of either. `goneBody` is what
     * a code's "no longer available" adds under its title, with the way home; the owner's page has none.
     */
    words: {
        loading: string;
        failed: string;
        gone: string;
        goneBody: string | null;
        empty: string;
        /** The line for a trip the server thinned: the points of the track shown, then the trip's own. */
        simplified: (shown: number, total: number) => string;
    };
}>();

/** The page's state as it changes, for the page around the stage (a trip that is gone has no route to walk). */
const emit = defineEmits<{
    state: [state: ServerPageState];
    /** What the trip is called, as it is read and when its owner gives it another name. */
    name: [name: string];
}>();

const { t, path } = useI18n();

const parser = createParser();
const viewer = createViewer(parser);
const cursor = createTripCursor();
const page = createServerPage({
    url: props.url,
    readOwner: props.readOwner,
    // A code's read carries no cookie (`docs/app-api.md`): a signed-in visitor opening a link reads what anyone does.
    credentials: props.kind === 'code' ? 'omit' : 'same-origin',
    viewer,
    fallbackName: props.fallbackName,
    ownView: !props.watchShare,
});
const { state, trip } = page;
const story = createTripViewLoader({ load: () => import('./TripStory.vue') });
/** The story could not be fetched. Said until it is there, also while it is fetched again: the stops are listed until then. */
const storyLost = ref(false);
watch(story.failed, (now) => now && (storyLost.value = true));
watch(story.component, () => (storyLost.value = false));
provide(storyKey, {
    trip,
    map: shallowRef(null),
    cursor,
    panel: story.component,
    panelFailed: storyLost,
    loadPanel: story.again,
    manage: shallowRef(null),
    get actions() {
        return props.actions;
    },
});
// Load the stop list alongside the parser, and only when this reader can see one.
watch(trip, (answer) => {
    if (answer?.description || answer?.places?.length) void story.ensure();
});
watch(
    () => trip.value?.name,
    (name) => name && emit('name', name),
);
let unwatch = () => {};
watch(state, (now) => emit('state', now));
// Once the view is gone from the page (`post`), what it drew goes from the memory too: the track here and the core's copy.
watch(
    state,
    (now) => {
        if (now !== 'gone') return;
        unwatch();
        parser.dispose();
        viewer.state.value = { status: 'idle' };
    },
    { flush: 'post' },
);
/**
 * The server thins a track of more than 20,000 points (`max_points`), and every number on the page is the core's over the track
 * it got, so for such a trip they are a little off the trip's own (the distance is shorter, the ascent smaller). The page says so
 * in one line rather than let the figures pass for exact. `null` when the track is whole or the answer does not say.
 */
const simplified = computed(() => {
    const total = trip.value?.pointCount ?? 0;
    const shown = trip.value?.track.count ?? 0;
    return total > shown ? props.words.simplified(shown, total) : null;
});
const tripViewLoader = createTripViewLoader();
const { component: TripView, failed: tripViewFailed } = tripViewLoader;
/** There is no trip, or nothing to show it in. */
const failed = computed(() => state.value === 'failed' || (state.value === 'ready' && tripViewFailed.value));
const waiting = computed(
    () => state.value === 'loading' || (state.value === 'ready' && !TripView.value && !failed.value),
);

/** Fetches again what failed, and leaves alone what is there or on its way: a second press finds nothing to do. */
async function again() {
    const missing = [];
    if (state.value === 'failed') missing.push(page.load());
    if (tripViewFailed.value) missing.push(tripViewLoader.again());
    if (story.failed.value) void story.again();
    await Promise.all(missing);
}

/** "Try again" goes as it is pressed. The trip's name, which the page shows in its place, has the focus after it. */
const retry = (event: MouseEvent) =>
    holdFocus(event.target, again(), ['#gpx-trip-title', '[data-trip-page="gone"] h1']);

onMounted(() => {
    unwatch = props.watchShare?.(page.clock) ?? unwatch;
    if (props.tooShort) return;
    window.addEventListener('online', again);
    parser.warm();
    void tripViewLoader.ensure();
    void page.load();
});
onBeforeUnmount(() => {
    window.removeEventListener('online', again);
    unwatch();
    page.dispose();
    parser.dispose();
});
</script>

<template>
    <!-- Both regions stay in the page and only their text changes, so that a screen reader announces them. -->
    <div class="notes" role="status" data-trip-page="status">
        <p v-if="waiting && !tooShort">{{ words.loading }}</p>
    </div>
    <div role="alert" data-trip-page="error">
        <WalkContours v-if="failed">
            <p>{{ words.failed }}</p>
            <button type="button" class="btn primary" data-testid="trip-retry" @click="retry">
                {{ t('trip.page.retry') }}
            </button>
        </WalkContours>
    </div>

    <WalkContours v-if="state === 'gone' || state === 'empty'" data-trip-page="gone">
        <h1>{{ state === 'gone' ? words.gone : words.empty }}</h1>
        <template v-if="state === 'gone' && words.goneBody">
            <p>{{ words.goneBody }}</p>
            <a class="btn primary" :href="path('/')"><AppIcon name="house" :size="19" />{{ t('share.page.home') }}</a>
        </template>
    </WalkContours>
    <WalkContours v-else-if="tooShort">
        <h1>{{ fallbackName }}</h1>
        <slot name="too-short" />
    </WalkContours>
    <h1 v-else-if="waiting || failed" class="sr-only">{{ waiting ? words.loading : words.failed }}</h1>

    <p v-if="state === 'ready' && simplified" class="trip-simplified" data-testid="trip-simplified">{{ simplified }}</p>

    <component
        :is="TripView"
        v-if="state === 'ready' && TripView"
        :viewer="viewer"
        :cursor="cursor"
        :tiles-url="tilesUrl"
    />
</template>

<style>
/* What the inspector says when the story could not be fetched. Here, and not with the inspector: only these pages have one. */
.story-lost {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    margin-top: 16px;
    padding-top: 12px;
    border-top: 1px solid var(--edge);
    font-size: 0.94rem;
}
</style>
