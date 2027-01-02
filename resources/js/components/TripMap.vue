<script setup lang="ts">
// Vue's existing dynamic component runtime hosts the optional dock. The Vapor equivalent would add
// 2.4 kB to the entry of every page, including pages with no map.
// The map of the open trip, in 2D and 3D, with its playback tied to the graph below it.
//
// MapLibre, kart3d and the contour worker are hundreds of kilobytes, so this component is all
// that the page itself carries of the map: it loads the map's code with a dynamic import when it is
// mounted, and the page mounts it only once a trip is to be shown. A visitor who has not opened a
// file has asked for none of it. The style is fetched in parallel with that code, from our own origin
// like every other file of the map, and once per page load (`gpx/map-style.ts`).
//
// Code or a style that was lost on the way is asked for again, by itself (`map/retry.ts`) and with "Try again": on
// `/rediger-kart` a reload of the page can cost edits that are only in its memory.
//
// What the visitor needs to be told (no 3D, little detail outside Norway, no position found, a map that could not be
// drawn) is said here, in the page's language, in a live region beside the map; the controls inside
// the map speak for themselves through kart3d.
import { inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { giveFocus } from '../focus';
import type { TripCursor } from '../gpx/cursor';
import type { Editing } from '../gpx/editing';
import type { Playback } from '../gpx/playback';
import type { Suggestion, Track } from '../gpx/track';
import { fetchStyle } from '../gpx/map-style';
import { useI18n } from '../i18n';
import { useLeaving } from '../motion';
import type { TripMap, TripMapStatus } from '../map';
import { createRetry, inTime } from '../map/retry';

// `suggestions` are the likely GPS spikes of `track`: the map marks them (see `map/suggest-layer.ts`).
import { storyKey } from '../trips/story';
import { drawingStart } from '../gpx/viewer';

const takePosition = inject(drawingStart, null);
const story = inject(storyKey, null);
const emit = defineEmits<{ mounted: [map: TripMap | null] }>();
const props = defineProps<{
    track: Track;
    suggestions: Suggestion[];
    cursor: TripCursor;
    /** Omit this on a read-only overview or share. A saved walk supplies its restricted editing commands. */
    editing?: Editing;
    tilesUrl: string;
    satelliteEnabled?: boolean;
    /** The play row under the map, which the map's flyover is given to (R49). */
    playback?: Playback;
}>();

const i18n = useI18n();
const { t } = i18n;
const Dock = shallowRef<typeof import('./EditDock.vue').default>();
const Satellite = shallowRef<typeof import('./GpxSatellite.vue').default>();
const Pad = shallowRef<typeof import('./TripPad.vue').default>();
const editingOn = props.editing?.on ?? ref(false);
const trimming = props.editing?.trimming ?? ref(false);
const Trimmer = shallowRef<typeof import('./TrimTool.vue').default>();
const trimCard = ref<HTMLElement | null>(null);
const { shown: trimShown, leaving: trimLeaves } = useLeaving(() => trimming.value && Trimmer.value, trimCard);
watch(trimming, async (open) => {
    if (!open) {
        // The button that opened it is back on the map now. Another tool that was pressed keeps the focus.
        const held = document.activeElement;
        if (held instanceof HTMLElement && trimCard.value?.contains(held)) held.blur();
        // Off until the cut is made.
        const busy = () => props.editing?.busy.value;
        if (busy()) await new Promise((done) => watch(busy, done, { once: true }));
        await nextTick();
        return giveFocus(['[data-edit="trim"]', '[data-edit="tool-select"]'], { preventScroll: true });
    }
    if (Trimmer.value) return;
    try {
        Trimmer.value = (await import('./TrimTool.vue')).default;
    } catch {
        props.editing?.endTrim();
        props.editing?.toolFailed();
    }
});

const host = ref<HTMLElement>();
watch(
    () => i18n.locale,
    async () => {
        if (!map) return;
        const { nameMap } = await import('../map');
        if (host.value) nameMap(host.value, i18n.locale);
    },
);
/** `loading` until the map has been made, then `shown`; `failed` if its code or style could not be had. */
const phase = shallowRef<'loading' | 'shown' | 'failed'>('loading');
/** The code and the style did not come, which another try may mend; a map that would not draw the trip it does not. */
const lost = shallowRef(false);
const status = shallowRef<TripMapStatus | null>(null);

// Offline, the map shows the tiles the visitor has looked at before (the service worker keeps them, `sw/tiles.ts`) and
// nothing where they have not been: the page says so, because an empty map would look like a fault.
const online = shallowRef(typeof navigator === 'undefined' || navigator.onLine !== false);
const goOnline = () => (online.value = true);
const goOffline = () => (online.value = false);
const notes = ref<HTMLElement | null>(null);
const offlineNote = ref<HTMLElement | null>(null);
const { shown: offlineShown, leaving: offlineLeaves } = useLeaving(() => !online.value, offlineNote);
const tilesNote = ref<HTMLElement | null>(null);
// Offline is the reason, and said above.
const { shown: tilesLost, leaving: tilesLeave } = useLeaving(() => online.value && status.value?.tilesLost, tilesNote);
const positionNote = ref<HTMLElement | null>(null);
const { shown: noPosition, leaving: positionLeaves } = useLeaving(() => status.value?.noPosition, positionNote);

let map: TripMap | undefined;
let gone = false;

// While editing, a phone's map has no play controls (`trip-map.css`), so nothing may play there: a trip that is
// playing or paused stops, and the viewer's two keys for playing are kept from it (it leaves a key whose default is
// prevented).
const phone = window.matchMedia?.('(max-width: 919px)');
const unplayable = () => editingOn.value && phone?.matches === true;
function stopIfUnplayable() {
    if (unplayable()) map?.stop();
}
watch(editingOn, stopIfUnplayable);

/** What the editor has on the map (`EditDock.vue`). */
const EDITOR = '.drawing-dock, .map-trimmer, .tool-edge, .map-history, .cancel-drag, .panels-back, dialog';

function holdPlayKeys(event: KeyboardEvent) {
    // The browser's and the system's shortcuts, none of which the viewer takes.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    const target = event.target as Element;
    // The viewer's letters act from the map and its own buttons. The editor's buttons and dialogs lie in the same element, and a
    // letter meant for them, or spoken to the computer, must not move the map.
    if (key.length === 1 && key !== ' ' && target.closest(EDITOR) && !target.closest('input, textarea, select'))
        return event.preventDefault();
    // Space on a button presses that button; the viewer plays with it only from the map itself.
    const plays = key === 'k' || (key === ' ' && !target.closest('button, a, summary'));
    // The rail is hidden during placement. Its shortcuts must not move the camera or hide the placement bar.
    if ((plays && unplayable()) || ((plays || key === 'e') && host.value?.hasAttribute('data-placing')))
        event.preventDefault();
}

/** The code and the style travel together: neither waits for the other. */
const load = () =>
    Promise.all([
        import('../map'),
        fetchStyle(),
        import('./TripPad.vue'),
        props.editing && props.track.edit.editable ? import('../map/edit-tools') : undefined,
    ]);

const retry = createRetry(start);
let loading = false;
/** The page hands the device's position out once, so it is kept between the tries. */
let opening: ReturnType<NonNullable<typeof takePosition>> | undefined;

async function start() {
    if (map || loading) return;
    loading = true;
    let loaded: Awaited<ReturnType<typeof load>>;
    try {
        loaded = await inTime(load());
    } catch {
        lost.value = true;
        phase.value = 'failed';
        return retry.failed();
    } finally {
        loading = false;
    }
    // "Try again" goes with the note, and may have the focus when the map comes by itself.
    if (notes.value?.contains(document.activeElement)) notes.value.focus();
    lost.value = false;
    retry.done();
    // The visitor may have opened another file while the code was on its way.
    if (gone) return;
    try {
        show(loaded);
        phase.value = 'shown';
    } catch {
        phase.value = 'failed';
    }
}

/** "Try again": the note says that the map is loading, in the region that takes the focus of the button that goes. */
function pressAgain() {
    notes.value?.focus();
    phase.value = 'loading';
    void start();
}

function show([{ startTripMap }, style, pad, tools]: Awaited<ReturnType<typeof load>>) {
    map = startTripMap({
        host: host.value!,
        opening,
        // As it is now: edits may have been made while the map was on its way.
        track: props.track,
        style,
        tilesUrl: props.tilesUrl,
        locale: i18n.locale,
        cursor: props.cursor,
        editing: props.editing,
        tools,
        playback: props.playback,
        suggestions: props.suggestions,
        onStatus: (next) => (status.value = next),
    });
    if (story) story.map.value = map;
    if (props.editing?.map) props.editing.map.value = map;
    emit('mounted', map);
    // The editor draws with what the map has: the terrain's height at a place, and the place at the middle of the view.
    props.editing?.attachMap({
        heightAt: (lon, lat) => map!.heightAt(lon, lat),
        centre: (snap) => map!.centre(snap),
        zoom: () => map!.zoom(),
    });
    map.setSuggestions(props.suggestions);
    if (!status.value?.noWebgl) Pad.value = pad.default;
    if (tools && props.editing && !status.value?.noWebgl) {
        Dock.value = tools.Dock;
        props.editing.docked.value = true;
    }
}

onMounted(() => {
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    phone?.addEventListener('change', stopIfUnplayable);
    if (props.track.edit.drawn && !props.track.pointCount) opening = takePosition?.();
    void start();
});

// Imagery needs a connection. A file opened offline can gain the control once the browser reconnects.
watch([phase, online], async ([state, connected]) => {
    if (state !== 'shown' || !connected || !props.satelliteEnabled || status.value?.noWebgl || Satellite.value) return;
    try {
        const component = await import('./GpxSatellite.vue');
        if (!gone) Satellite.value = component.default;
    } catch {
        // A missing optional chunk must not prevent the local map or editor from working.
    }
});

// An edit gives the page a new trip of the same file: the map draws it without moving the camera.
watch(
    () => props.track,
    (next) => map?.setTrack(next),
);

// The suggestions change with every edit, and alone when one is turned down (the trip is then the same one).
watch(
    () => props.suggestions,
    (next) => map?.setSuggestions(next),
);

onBeforeUnmount(() => {
    gone = true;
    retry.dispose();
    window.removeEventListener('online', goOnline);
    window.removeEventListener('offline', goOffline);
    phone?.removeEventListener('change', stopIfUnplayable);
    if (props.editing) props.editing.docked.value = false;
    props.editing?.attachMap(null);
    if (story) story.map.value = null;
    if (props.editing?.map) props.editing.map.value = null;
    emit('mounted', null);
    map?.destroy();
});
</script>

<template>
    <!-- No name on the section, so it is no landmark: the map's own library names a region "Map" too, and in English
         the two had the same name, which a screen reader lists twice (axe's `landmark-unique`). The heading stays for
         navigating by headings. -->
    <section
        class="map"
        :data-map-editing="editingOn || undefined"
        :data-map-lineless="track.pointCount === 0 || undefined"
        @keydown.capture="holdPlayKeys"
    >
        <h2 id="gpx-map-heading" class="sr-only">{{ t('gpx.map.heading') }}</h2>

        <div
            ref="host"
            data-map="host"
            :data-map-phase="phase"
            :data-map-mode="status?.mode"
            :data-map-terrain="status?.terrain"
            class="map-host"
            :data-trimming="trimming && Trimmer ? '' : undefined"
        >
            <!-- kart3d takes this host fullscreen. The dock mounts after the map has claimed its canvas. -->
            <component :is="Dock" v-if="editingOn && Dock && editing" :editing="editing" :track="track" />
            <div v-if="trimShown && editing" ref="trimCard" class="map-trimmer comes from-below" :inert="trimLeaves">
                <component :is="trimShown" :editing="editing" :track="track" />
            </div>
            <component :is="Satellite" v-if="Satellite && host && map" :host="host" :trip="map" />
            <component :is="Pad" v-if="Pad && host && map" :host="host" :trip="map" />
        </div>
        <!-- One region for everything said about the map, there from the start, so a screen reader
             announces what appears in it. It sits on the map's lower left, above the play controls once the
             map has them (`resources/css/trip-map.css`). -->
        <div ref="notes" role="status" class="map-notes" data-map="notes" tabindex="-1">
            <p v-if="phase === 'loading'">{{ t('gpx.map.loading') }}</p>
            <p v-if="phase === 'failed'" class="fault comes from-below" data-map="failed">
                {{ t('gpx.map.failed') }}
                <button v-if="lost" type="button" class="btn" data-map="again" @click="pressAgain">
                    {{ t('gpx.map.retry') }}
                </button>
            </p>
            <p v-if="status?.noWebgl" class="warn comes from-below" data-map="no-webgl">{{ t('gpx.map.no_webgl') }}</p>
            <!-- Without WebGL there is no map at all, which the line above already says. -->
            <p
                v-if="status?.terrain === 'unavailable' && !status.noWebgl"
                class="warn comes from-below"
                data-map="no-3d"
            >
                {{ t('gpx.map.no_3d') }}
            </p>
            <p
                v-if="offlineShown"
                ref="offlineNote"
                class="warn comes from-below"
                :inert="offlineLeaves"
                data-map="offline"
            >
                {{ t('gpx.map.offline') }}
            </p>
            <p v-if="tilesLost" ref="tilesNote" class="warn comes from-below" :inert="tilesLeave" data-map="tiles-lost">
                {{ t('gpx.map.tiles_lost') }}
            </p>
            <p
                v-if="noPosition"
                ref="positionNote"
                class="warn comes from-below"
                :inert="positionLeaves"
                data-map="no-position"
            >
                {{ t('gpx.map.no_position') }}
            </p>
            <p v-if="status?.outsideNorway" class="comes from-below" data-map="low-detail">
                {{ t('gpx.map.outside_norway') }}
            </p>
            <!-- The handles and the pointer tools are for the flat map; the buttons and keys work in either view. -->
            <p v-if="editingOn && status?.mode === '3d'" class="comes from-below" data-map="edit-2d-only">
                {{ editing?.recorded ? t('walk.edit.flat') : t('gpx.edit.map_2d_only') }}
            </p>
        </div>
    </section>
</template>
