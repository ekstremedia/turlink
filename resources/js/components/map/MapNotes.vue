<script setup vapor lang="ts">
// The notes over the foot of the map, never a modal, gone when the situation changes or when the person closes them. A
// note rises into place and sinks when it goes, and the others close up after it (R43). In full screen only a note that something
// is wrong comes in by itself; the others wait until it ends (R38). They say what the person may not guess: the location is
// refused (and how to allow it), the device's clock is too wrong to record by, the browser records only while the page is open
// with the screen on, the connection is gone and what waits for it, an upload that needs a sign-in, a walk that was kept as a
// new trip because it was deleted elsewhere, an account that was deleted, a delete that waits for the network, live sharing
// that ended without the person's Stop, that the map's tiles all failed (with a "Try again" button), and that the server has a
// new version and no longer the files of this one (with a button that loads it).
// A walk just saved that ends in a drive or a long standstill is offered the trimmer, once it is sent (R45). Others show the
// walk's numbers. The trip saved and the walk discarded are the toast's (`AppToast.vue`). Each carries the contract's id where it
// has one. A live region, so a screen reader hears a note that arrives, and that one alone.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeavingRows } from '../../motion-places';
import type { Controller } from '../../record/controller';
import { distanceKmText, runningTimeText } from '../../record/format';
import type { Owner, TripRecord, WalkSummary as Totals } from '../../record/types';
import AppIcon from '../ui/AppIcon.vue';
import WalkSummary from '../WalkSummary.vue';
import { cleanedText, useMedia, type ScreenUi } from './screen';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    storage: 'device' | 'memory';
    view: MapView;
    /** A route is followed: the bar is the two halves of `FollowPair.vue`. */
    paired: boolean;
}>();
const page = useI18n();
const { t, path, number } = page;

// The local distance includes hidden stretches. Pair it only with the recorder's own clock.
const recorded = (trip: TripRecord) => `${distanceKmText(trip.distanceM, number)} · ${runningTimeText(trip.runMs)}`;

const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine);
function goOnline() {
    online.value = true;
    // The core could not be fetched without a connection; now it can.
    props.ctl.state.notes.core = false;
}
const goOffline = () => (online.value = false);

/** The build this page came with is gone from the server: what it has not fetched yet never comes. */
const replaced = ref(false);
let asking = false;
/**
 * A part of the page could not be fetched: the core, the finder, the weather. This script is of the same build, so whether
 * the server still has it says why. A reload in poor signal would cost a person the map, so only a clear no offers one.
 */
async function askForBuild() {
    // Said anew at each press that fails, also when the note was closed.
    closed.value = closed.value.filter((id) => id !== 'replaced');
    if (asking || replaced.value || !online.value) return;
    asking = true;
    // Given up in the end: a question that hangs would keep every later one from being asked.
    const signal = AbortSignal.timeout(15_000);
    const own = await fetch(import.meta.url, { method: 'HEAD', cache: 'no-store', signal }).catch(() => null);
    asking = false;
    replaced.value = own?.status === 404;
}
const reload = () => location.reload();
onMounted(() => {
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    window.addEventListener('vite:preloadError', askForBuild);
});
onBeforeUnmount(() => {
    window.removeEventListener('online', goOnline);
    window.removeEventListener('offline', goOffline);
    window.removeEventListener('vite:preloadError', askForBuild);
});

interface Note {
    id: string;
    testid?: string;
    text: string;
    /** What a screen reader is told instead, where the text has a count that changes all the time. */
    said?: string;
    /** A sign-in link, for a note that asks for one. */
    signin?: boolean;
    /** A "Try again" button, for the map's tiles. */
    retry?: boolean;
    /** A button that loads the page again. */
    reload?: boolean;
    /** A button that opens this trip in the trimmer; it waits until the walk is `sent`. */
    trim?: { uuid: string; sent: boolean };
    /** Only a synced walk can be opened as a publication preview. */
    publish?: string;
    /** A saved walk's numbers disappear immediately when the viewer changes. */
    owner?: Owner;
    walk?: Totals;
    local?: string;
    /** It says how things are and not that something is wrong: it waits while full screen is on (R38). */
    waits?: boolean;
}

/** The server did not answer. The note of what waits stands through each new try, which is over in a moment. */
const stuck = ref(false);
watch(
    () => props.ctl.state.sync.status,
    (status) => (stuck.value = status === 'waiting' || (status === 'sending' && stuck.value)),
    { immediate: true, flush: 'sync' },
);

/**
 * What is seen on the map and heard from here alone: that the position is back, whose note only goes; that it is lost while a
 * route is followed and nothing is recorded, which the bar shows (`FollowPair.vue`); and that a goal is reached, which goes by
 * itself. A refused position has a note of its own, and is heard from here when that note is all there is room for.
 */
const heard = ref<'' | 'lost' | 'back' | 'reached' | 'refused'>('');
watch(
    () => props.ctl.state.recorder.error,
    (now, before) => {
        if (before === 'unavailable' && !now && props.ctl.state.recorder.phase !== 'idle') heard.value = 'back';
        else if (now) heard.value = '';
    },
);
const follow = computed(() => props.ctl.trips.state.follow);
watch(
    () => {
        const { permission, positionLost } = props.ctl.state;
        return !follow.value || permission === 'denied' ? 'untold' : positionLost ? 'lost' : 'here';
    },
    (now, before) => {
        // While a walk is recorded its own note says it.
        if (props.ctl.state.recorder.phase !== 'idle') return;
        heard.value = now === 'lost' ? 'lost' : now === 'here' && before === 'lost' ? 'back' : '';
    },
);
watch(
    () => follow.value?.reached,
    (now, before) => now && before !== undefined && now > before && (heard.value = 'reached'),
);
// The next goal may be reached in the same words, which are then new ones.
watch(
    () => follow.value?.goal,
    (goal) => (goal || !follow.value) && heard.value === 'reached' && (heard.value = ''),
);

const notes = computed<Note[]>(() => {
    const { state } = props.ctl;
    const list: Note[] = [];
    const recording = state.recorder.phase === 'recording' || state.recorder.phase === 'paused';

    if (state.permission === 'denied') {
        list.push({
            id: 'permission',
            testid: 'map-permission-note',
            text: `${t('map.note.no_permission')} ${t('map.note.no_permission_how')}`,
        });
    } else if (state.recorder.error === 'unavailable') {
        list.push({ id: 'no-position', text: t('map.note.no_position') });
    } else if (state.recorder.error === 'clock' && state.recorder.phase === 'recording') {
        // The dot follows the person all the same, so without this the recorder seems to wait for GPS for ever.
        list.push({ id: 'clock', testid: 'map-clock-note', text: t('map.note.clock') });
    }
    if (state.recorder.error === 'storage' || (state.notes.finishFailed && state.dialog?.kind !== 'finish'))
        list.push({ id: 'storage', text: t('map.error.storage') });
    if (props.storage === 'memory') list.push({ id: 'memory', text: t('map.note.storage_memory'), waits: true });
    // While a route is followed the walk's own sheet says it (`WalkSheet.vue`), and the map is left alone.
    if (recording && !props.paired)
        list.push({
            id: 'browser',
            testid: 'map-browser-note',
            text: t('map.note.browser_only_open'),
            waits: true,
        });
    if (props.storage !== 'memory' && !online.value && (recording || state.sync.waiting > 0)) {
        list.push({ id: 'offline', text: t('map.note.offline'), waits: true });
    } else if (props.storage !== 'memory' && stuck.value && state.sync.waiting > 0) {
        list.push({
            id: 'waiting',
            text:
                state.sync.waiting === 1
                    ? t('map.note.upload_waiting_one', { count: 1 })
                    : t('map.note.upload_waiting', { count: state.sync.waiting }),
            said: t('map.note.waits'),
            waits: true,
        });
    }
    const { saved } = state.notes;
    const walk = saved && state.trips.find((trip) => trip.uuid === saved.uuid);
    if (saved?.endsIn && walk && !walk.cut && !walk.failed)
        list.push({
            id: `trim-${walk.uuid}`,
            testid: 'map-note-trim',
            owner: walk.owner,
            text: saved.endsIn === 'drive' ? t('map.note.ends_in_drive') : t('map.note.ends_in_standstill'),
            waits: true,
            trim: { uuid: walk.uuid, sent: walk.endSent },
            walk: walk.endSent ? saved.walk : undefined,
            local: walk.endSent ? undefined : recorded(walk),
        });
    else if (saved && walk?.owner === state.account.owner && !walk.failed && !walk.running) {
        const note = { id: `saved-${walk.uuid}`, owner: walk.owner, waits: true };
        if (!saved.local && state.account.kind === 'account' && walk.created && walk.endSent)
            list.push({
                ...note,
                testid: 'map-note-publish',
                text: saved.name,
                publish: walk.uuid,
                // A trim or correction invalidates the totals from the end reply.
                walk: walk.cut ? undefined : saved.walk,
            });
        else if (!walk.cut && (saved.local || !online.value || state.sync.status === 'waiting'))
            list.push({
                ...note,
                testid: 'map-saved-local',
                text: recorded(walk),
            });
    }
    // Whoever walks must know that nobody follows them any more. A new choice that waits for its answer says so itself.
    if (state.trips.some((trip) => trip.running && trip.sharingEnded && !trip.publication?.preparing))
        list.push({
            id: 'sharing-ended',
            testid: 'map-note-sharing-ended',
            text: t('map.live.ended'),
        });
    if (state.notes.logoutFailed)
        list.push({
            id: 'logout',
            testid: 'map-note-logout-failed',
            text: t('map.error.logout_failed'),
        });
    if (state.notes.signin) list.push({ id: 'signin', text: t('map.error.sign_in_again'), signin: true });
    if (state.trips.some((trip) => trip.failed === 'rejected'))
        list.push({ id: 'failed', text: t('map.error.upload_failed') });
    // A walk the server deleted that still has fixes it never got stays here, unsent (the list of trips takes away only a walk
    // with nothing unsent), and says so. Its GPX is in the finder.
    if (state.trips.some((trip) => trip.failed === 'gone')) list.push({ id: 'gone', text: t('map.error.trip_gone') });
    if (state.notes.keptAsNew) {
        list.push({
            id: 'kept',
            testid: 'map-note-kept-as-new',
            text: t('map.trips.deleted_while_recording'),
        });
    }
    if (state.notes.accountChanged) {
        list.push({ id: 'account-changed', text: t('map.note.account_changed') });
    }
    if (state.notes.accountDeleted) {
        list.push({
            id: 'deleted',
            testid: 'map-note-account-deleted',
            text: t('map.trips.account_deleted'),
        });
    }
    // Not in the middle of a walk, which a reload would break in two, nor where it would lose the walks kept in memory alone.
    if (replaced.value && state.recorder.phase === 'idle' && !(props.storage === 'memory' && state.trips.length))
        list.push({
            id: 'replaced',
            testid: 'map-note-replaced',
            text: t('map.error.replaced'),
            reload: true,
        });
    else if (state.notes.core)
        list.push({
            id: 'core',
            text: online.value ? t('map.error.core') : t('map.error.core_offline'),
        });
    if (state.notes.otherTab) list.push({ id: 'other-tab', text: t('map.note.other_tab') });
    if (state.notes.exportFailed) list.push({ id: 'export', text: t('map.error.export_failed') });
    if (state.notes.discardWaiting) list.push({ id: 'discard-waiting', text: t('map.note.discard_waiting') });
    if (props.view.tilesFailed) {
        list.push({
            id: 'tiles',
            testid: 'map-tiles-note',
            text: t('map.note.tiles_failed'),
            retry: true,
        });
    }
    if (state.notes.cleaned) list.push({ id: 'cleaned', text: cleanedText(page, state.notes.cleaned) });
    return list;
});

/** The offer is taken: the trip's trimmer, with the suggestion set and nothing saved. */
function openTrim(uuid: string) {
    const { saved } = props.ctl.state.notes;
    if (saved) saved.endsIn = undefined;
    void props.ctl.trips.openReview(uuid, { trim: true, suggest: true });
}

// A note the person closed stays closed until its situation has ended and come again.
const closed = ref<string[]>([]);
watch(
    () => notes.value.map((note) => note.id),
    (ids) => (closed.value = closed.value.filter((id) => ids.includes(id))),
);
/** A map that the note of a refused position may fill (the same windows as in "Taking turns" in map.css). */
const small = useMedia('(max-width: 599.98px) and (max-height: 420px), (max-height: 280px)');
// A press that the refusal stops needs the note again: it alone says how to allow the position.
watch(
    () => props.ctl.state.refusals,
    async () => {
        closed.value = closed.value.filter((id) => id !== 'permission');
        if (!small.value) return;
        // The toast (`MapScreen.vue`, whose watcher runs before this one) has the note's first words and would lie over the
        // others. It is told to a screen reader instead, anew at each press.
        const words = t('map.note.no_permission');
        props.ui.toasts.dismiss((toast) => toast.text === words);
        heard.value = '';
        await nextTick();
        heard.value = 'refused';
    },
);
const list = useTemplateRef<HTMLElement>('list');
const drawn = useLeavingRows(
    () =>
        notes.value.filter(
            (note) =>
                !closed.value.includes(note.id) &&
                !(props.ui.fullscreen && note.waits) &&
                !(note.owner && !note.trim && (props.ctl.trips.state.review || props.ctl.state.panel !== 'none')),
        ),
    (note) => note.id,
    list,
);
/** The map itself, which takes the keys, or its place on the page until there is one. */
const MAP = ['.map-canvas canvas', '.map-canvas'];
// The tiles come by themselves too, and "Try again" goes with their note: the map takes the focus that it had.
watch(
    () => props.view.tilesFailed,
    (failed) => {
        if (failed) return;
        void holdFocus(document.querySelector('[data-testid="map-tiles-retry"]'), nextTick(), MAP);
    },
);
/** A note that is closed gives the focus to the next one, or else to the walk or the button that starts one. */
function close(event: Event, id: string) {
    closed.value.push(id);
    void holdFocus(event.target, nextTick(), [
        '.map-walk-notes [data-row]:not([inert]) .map-note-close',
        '[data-testid="map-pause"]',
        '[data-testid="map-pair-walk"]',
        '[data-testid="map-record"]',
        ...MAP,
    ]);
}
const visible = computed(() =>
    drawn.value.filter(({ row }) => !row.owner || row.owner === props.ctl.state.account.owner),
);
</script>

<template>
    <p class="sr-only" role="status" data-testid="map-heard">
        {{
            heard === 'back'
                ? t('map.note.position_back')
                : heard === 'lost'
                  ? t('map.note.no_position')
                  : heard === 'reached'
                    ? t('map.follow.reached')
                    : heard === 'refused'
                      ? t('map.note.no_permission')
                      : ''
        }}
    </p>
    <div ref="list" class="map-walk-notes" role="status" aria-atomic="false">
        <p
            v-for="{ row: note, leaving } in visible"
            :key="note.id"
            :data-row="note.id"
            class="map-note comes from-below"
            :inert="leaving"
            :data-testid="note.testid"
        >
            <span v-if="note.publish || note.trim" :id="`map-note-${note.id}`" class="map-saved-details">
                <WalkSummary v-if="note.walk" data-testid="map-saved-summary" :walk="note.walk" compact />
                <span v-if="note.local" data-testid="map-saved-local">{{ note.local }}</span>
                <span v-if="note.publish" class="map-saved-actions">
                    <a
                        class="map-note-link"
                        data-testid="map-saved-stats"
                        :href="path('/turer/' + encodeURIComponent(note.publish))"
                        :title="note.text"
                        >{{ t('nav.stats') }}</a
                    >
                    <a
                        class="btn map-note-action map-publish"
                        data-testid="map-saved-publish"
                        :href="path('/turer/' + encodeURIComponent(note.publish)) + '#suggest'"
                        >{{ t('map.review.publish') }}</a
                    >
                </span>
                <span v-else-if="note.trim" class="map-saved-actions">
                    <span>{{ note.text }}</span>
                    <button
                        type="button"
                        class="btn map-note-action"
                        data-testid="map-note-trim-open"
                        :disabled="!note.trim.sent"
                        @click="openTrim(note.trim.uuid)"
                    >
                        {{ note.trim.sent ? t('map.trips.trim') : t('map.trips.trim_waiting') }}
                    </button>
                </span>
            </span>
            <span v-else :id="`map-note-${note.id}`" :aria-hidden="note.said ? 'true' : undefined">{{
                note.text
            }}</span>
            <span v-if="note.said" class="sr-only">{{ note.said }}</span>
            <a v-if="note.signin" class="map-note-link" :href="path('/logg-inn')">{{ t('nav.login') }}</a>
            <button
                v-if="note.retry"
                type="button"
                class="btn map-note-action"
                data-testid="map-tiles-retry"
                @click="props.view.reload()"
            >
                {{ t('map.note.tiles_retry') }}
            </button>
            <button
                v-if="note.reload"
                type="button"
                class="btn map-note-action"
                data-testid="map-reload"
                @click="reload"
            >
                {{ t('map.error.reload') }}
            </button>
            <button
                type="button"
                class="map-note-close"
                :aria-label="`${t('nav.close')}: ${note.text}`"
                @click="close($event, note.id)"
            >
                <AppIcon name="x" :size="18" />
            </button>
        </p>
    </div>
</template>
