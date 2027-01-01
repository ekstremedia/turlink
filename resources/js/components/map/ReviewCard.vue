<script setup vapor lang="ts">
// The review's top card (`map-review`, R41), top left over the map: the trip's name with the trip's menu
// and a close button, over its distance, ascent and time. A trip is opened from the finder or from its footprints marker; the
// profile and actions follow the numbers on wide maps, and stand at the foot on phones. The menu holds the GPX, the rename and
// the delete (each of the last two asks first, in a dialog) and, for a trip the server holds, "Share" (a link to the owner review
// for a synced walk) and "Open page" (a plain link to `/turer/{uuid}`, which the screen's own link check treats as it does any
// link that leaves the page: while a walk is kept it asks first). A trip that exists on this device only has neither: the server
// has no page of it, and nothing to share. A trip that could not be read says so once, in the toast, and the review closes. "Trim
// turen" turns the controller at the foot into the trimmer (`TrimHost.vue`), and the card then leaves its numbers to it.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { giveFocus, holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import { useDialogDraft } from '../../dialog-draft';
import { useLeaving } from '../../motion';
import { editOffer } from './review-actions';
import type { Controller } from '../../record/controller';
import type { ReviewTrip } from '../../trips/types';
import { routeSelection } from '../../routes/selection';
import { distanceKmText, metresText, runningTimeText, tidyName } from '../../record/format';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import { closeWhenLeft } from './dismiss';
import { focusTestId, useSlowMapLoad, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi }>();
const { t, number, path, date } = useI18n();

const review = computed(() => props.ctl.trips.state.review);
const routes = routeSelection(props.ctl).state;
const trip = computed(() => (review.value?.status === 'ready' ? review.value.trip : null));

/** Use the clock at the start of the walk even when the reader has since changed time zones. */
function recorded({ startedAtMs, endedAtMs, utcOffsetS }: ReviewTrip) {
    if (!startedAtMs) return '';
    const offset = utcOffsetS * 1000;
    const day = (ms: number) => date(ms + offset, { timeZone: 'UTC', dateStyle: 'medium' });
    const clock = (ms: number) => date(ms + offset, { timeZone: 'UTC', timeStyle: 'short' });
    const start = day(startedAtMs);
    const from = clock(startedAtMs);
    if (endedAtMs === null || endedAtMs <= startedAtMs) return `${start} · ${from}`;
    const end = day(endedAtMs);
    const to = clock(endedAtMs);
    if (start !== end) return `${start} ${from} – ${end} ${to}`;
    return from === to ? `${start} · ${from}` : `${start} · ${from}–${to}`;
}

const numbers = computed(() =>
    trip.value
        ? {
              when: recorded(trip.value),
              distance: trip.value.distanceM === null ? '–' : distanceKmText(trip.value.distanceM, number),
              ascent: metresText(trip.value.ascentM, number),
              time: trip.value.durationS === null ? '–' : runningTimeText(trip.value.durationS * 1000),
          }
        : null,
);

const root = useTemplateRef<HTMLElement>('root');
/** The buttons for moving the map (`MapPad.vue`), with a little air over and under them. */
const PAD_STRIP = 146;
// On a phone the toast, the buttons for moving the map and this card share a column. A long trip name can wrap at any text size,
// and what stands at the foot has the same letters: both are measured, and the styles ("Taking turns" in map.css) use it.
watch(root, (card, _, cleanup) => {
    const screen = card?.closest<HTMLElement>('.map-screen');
    if (!card || !screen || typeof ResizeObserver === 'undefined') return;
    const foot = screen.querySelector<HTMLElement>('.map-foot');
    const observer = new ResizeObserver(() => {
        screen.style.setProperty('--review-height', card.offsetHeight + 'px');
        const strip = foot ? foot.offsetTop - card.offsetTop - card.offsetHeight : 0;
        screen.dataset.reviewStrip = strip < PAD_STRIP ? 'low' : 'free';
    });
    // The map's own height too: it moves the foot, and not the card.
    for (const part of [card, foot, card.parentElement]) if (part) observer.observe(part);
    cleanup(() => {
        observer.disconnect();
        delete screen.dataset.reviewStrip;
        screen.style.removeProperty('--review-height');
    });
});
/** What the card shows, and the last of it until the card has gone; the dialogs in it have eased out by then too. */
const { shown: card, leaving } = useLeaving(
    () =>
        trip.value &&
        numbers.value && {
            trip: trip.value,
            numbers: numbers.value,
            cut: !!review.value?.trimming && review.value.trimming !== 'loading',
        },
    root,
);
/** The trimmer says what is kept, and needs the room on the map. */
const { shown: counts, leaving: countsLeave } = useLeaving(
    () => card.value && !card.value.cut,
    useTemplateRef<HTMLElement>('counts'),
);

// A trip that could not be read: said once, in the toast, and the review closes.
watch(
    () => review.value?.status,
    (status) => {
        if (status !== 'failed') return;
        props.ui.say(t('map.review.failed'));
        props.ctl.trips.closeReview();
    },
);

// Opened from the finder, which goes: the trip's name has the focus, to be read out and to go on from with Tab.
let fromFinder = false;
watch(
    () => review.value?.uuid,
    (uuid) => (fromFinder = !!uuid && !!document.activeElement?.closest('.map-finder')),
);
watch(trip, (now) => {
    if (!now || !fromFinder) return;
    fromFinder = false;
    const held = document.activeElement;
    if (!held || held === document.body || held.closest('.map-finder')) focusTestId('map-review-title');
});

function close() {
    menuOpen.value = false;
    props.ctl.trips.closeReview();
    focusTestId('map-find');
}

// --- The trip's menu -----------------------------------------------------------------------------------------------------

const menuOpen = ref(false);
const menuRoot = useTemplateRef<HTMLElement>('menuRoot');
const focusOut = closeWhenLeft(menuRoot, menuOpen);
const menu = useTemplateRef<HTMLElement>('menu');
const { shown: menuShown, leaving: menuLeaves } = useLeaving(() => menuOpen.value, menu);
/** Its GPX: the device's own original for a trip it holds, else the server's file (a link: the browser downloads it). */
const gpxHref = computed(() => (trip.value && !trip.value.onDevice ? `/account/trips/${trip.value.uuid}/gpx` : null));
/**
 * A friend's trip is the friend's: its menu holds the GPX where the share allows it (the server answers `403` where it does not,
 * so the entry is not offered) and nothing else, no rename, delete, share or page. With no entry the menu's button is not drawn.
 */
const mayDownload = computed(() => (trip.value?.shared ? trip.value.shared.gpx : true));
const hasMenu = computed(() => !trip.value?.shared || trip.value.shared.gpx);
function gpx() {
    menuOpen.value = false;
    if (trip.value?.onDevice) void props.ctl.trips.exportDevice(trip.value.uuid);
}

/**
 * "Trim turen", for the person's own finished trip on the server. A walk of this device with points still to send says so
 * instead: the server would not know of them.
 */
const cut = computed(() => editOffer(props.ctl, trip.value));
function askTrim() {
    menuOpen.value = false;
    props.ctl.trips.setTrimming('loading');
    // The entry goes with the menu. The trimmer takes the focus from here once it has the track (`TrimPanel.vue`).
    if (trip.value) focusTestId(`map-trip-menu-${trip.value.uuid}`);
}
/** The track is on its way for longer than a moment, which is heard. */
const fetchingTrim = useSlowMapLoad(() => review.value?.trimming === 'loading');

const renaming = ref(false);
const typed = ref('');
const original = ref('');
const saving = ref(false);
const names = useDialogDraft<{ name: string; original: string }>(() => {
    renaming.value = false;
    typed.value = original.value = '';
});
const nameOk = computed(() => !saving.value && tidyName(typed.value) !== '');
function askRename() {
    if (!trip.value) return;
    menuOpen.value = false;
    const draft = names.get(trip.value.uuid);
    original.value = draft?.original ?? trip.value.name;
    typed.value = draft?.name ?? trip.value.name;
    renaming.value = true;
}
function dismissRename() {
    if (!trip.value || saving.value) return;
    if (typed.value === original.value) names.clear(trip.value.uuid);
    else names.keep(trip.value.uuid, { name: typed.value, original: original.value });
    renaming.value = false;
}
watch(
    () => review.value?.uuid,
    () => {
        renaming.value = false;
        deleting.value = false;
    },
);
/** The field and the button are off while the name is saved. A name that was not saved leaves the dialog open. */
const submitRename = () => void holdFocus(document.activeElement, saveRename());
async function saveRename() {
    const uuid = trip.value?.uuid;
    if (!uuid || !nameOk.value) return;
    saving.value = true;
    const result = await props.ctl.trips.rename(uuid, typed.value);
    saving.value = false;
    if (result === 'ok' || result === 'gone') {
        names.clear(uuid);
        if (trip.value?.uuid === uuid) renaming.value = false;
    }
    if (result === 'failed' || result === 'gone') props.ui.say(t('map.error.server'));
}

const deleting = ref(false);
function askDelete() {
    menuOpen.value = false;
    deleting.value = true;
}
async function confirmDelete() {
    const uuid = trip.value?.uuid;
    deleting.value = false;
    const result = uuid ? await props.ctl.trips.remove(uuid) : undefined;
    if (result !== undefined) {
        if (trip.value?.uuid === uuid) {
            if (result === 'storage') props.ui.say(t('map.trips.delete_storage'));
            else if (result === 'changed') props.ui.say(t('map.trips.delete_changed'));
            else props.ui.say(t('map.trips.delete_unverified'));
            focusTestId(`map-trip-menu-${uuid}`);
        }
        return;
    }
    if (uuid) props.ui.say(t('map.trips.deleted'));
    focusTestId('map-find');
}

/** The entry of the menu that opened a dialog is gone when the dialog closes: the keyboard goes on from the menu's button. */
watch([renaming, deleting], (open) => {
    const uuid = trip.value?.uuid;
    if (!uuid || open.includes(true)) return;
    void nextTick(() => giveFocus([`[data-testid="map-trip-menu-${uuid}"]`], { preventScroll: true }));
});

/** Escape closes the trip's menu first, and gives the focus back to its button; the screen's handler takes the next step. */
function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !menuOpen.value) return;
    menuOpen.value = false;
    event.preventDefault();
    const uuid = trip.value?.uuid;
    if (uuid) focusTestId(`map-trip-menu-${uuid}`);
}
onMounted(() => document.addEventListener('keydown', onKey));
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));
</script>

<template>
    <p class="sr-only" role="status">{{ fetchingTrim ? t('map.trips.trim_fetching') : '' }}</p>
    <template v-if="card">
        <section
            ref="root"
            class="map-review glass comes from-above"
            :inert="leaving || ui.fullscreen"
            data-testid="map-review"
            :aria-label="card.trip.name"
        >
            <div class="map-review-head">
                <h2 tabindex="-1" data-testid="map-review-title" :title="card.trip.name">
                    <span>{{ card.trip.name }}</span>
                </h2>
                <button
                    v-if="routes.reviewChoices"
                    class="map-review-choices"
                    type="button"
                    data-testid="map-review-choices"
                    :aria-label="routes.reviewChoices.label"
                    :title="routes.reviewChoices.label"
                    @click="routes.reviewChoices.show()"
                >
                    <AppIcon name="list" :size="18" />
                    {{ number(routes.reviewChoices.count) }}
                </button>
                <div v-if="hasMenu" ref="menuRoot" class="map-review-menu" @focusout="focusOut">
                    <button
                        type="button"
                        class="square"
                        :data-testid="`map-trip-menu-${card.trip.uuid}`"
                        :aria-label="t('map.review.menu')"
                        :title="t('map.review.menu')"
                        :aria-expanded="menuOpen"
                        @click="menuOpen = !menuOpen"
                    >
                        <AppIcon name="ellipsis" />
                    </button>
                    <ul
                        v-if="menuShown"
                        ref="menu"
                        class="map-review-menu-list glass comes from-button"
                        :inert="menuLeaves"
                        role="list"
                    >
                        <li v-if="mayDownload">
                            <a
                                v-if="gpxHref"
                                :href="gpxHref"
                                download
                                :data-testid="`map-trip-gpx-${card.trip.uuid}`"
                                @click="menuOpen = false"
                                ><AppIcon name="download" />{{ t('map.trips.gpx') }}</a
                            >
                            <button v-else type="button" :data-testid="`map-trip-gpx-${card.trip.uuid}`" @click="gpx">
                                <AppIcon name="download" />{{ t('map.trips.gpx') }}
                            </button>
                        </li>
                        <template v-if="card.trip.onServer">
                            <li>
                                <!-- A real link uses the map's existing leave guard during a recording. -->
                                <a
                                    v-if="cut === 'offer'"
                                    :href="path(`/turer/${card.trip.uuid}`) + '#share'"
                                    :data-testid="`map-trip-share-${card.trip.uuid}`"
                                    @click="menuOpen = false"
                                >
                                    <AppIcon name="eye" />{{ t('map.trips.share') }}
                                </a>
                                <button
                                    v-else
                                    type="button"
                                    :data-testid="`map-trip-share-${card.trip.uuid}`"
                                    @click="
                                        menuOpen = false;
                                        ctl.askShare(card.trip.uuid);
                                    "
                                >
                                    <AppIcon name="eye" />{{ t('map.trips.share') }}
                                </button>
                            </li>
                            <li>
                                <a
                                    :href="path(`/turer/${card.trip.uuid}`)"
                                    :data-testid="`map-trip-page-${card.trip.uuid}`"
                                    @click="menuOpen = false"
                                    ><AppIcon name="route" />{{ t('map.trips.open_page') }}</a
                                >
                            </li>
                        </template>
                        <template v-if="!card.trip.shared">
                            <li>
                                <button
                                    type="button"
                                    :data-testid="`map-trip-rename-${card.trip.uuid}`"
                                    @click="askRename"
                                >
                                    <AppIcon name="pen-line" />{{ t('map.trips.rename') }}
                                </button>
                            </li>
                            <li v-if="cut === 'offer'">
                                <button type="button" :data-testid="`map-trip-trim-${card.trip.uuid}`" @click="askTrim">
                                    <AppIcon name="scissors" />{{ t('map.trips.trim') }}
                                </button>
                            </li>
                            <li v-else-if="cut === 'waiting'">
                                <button type="button" disabled :data-testid="`map-trip-trim-waiting-${card.trip.uuid}`">
                                    <AppIcon name="scissors" />{{ t('map.trips.trim_waiting') }}
                                </button>
                            </li>
                            <li>
                                <button
                                    type="button"
                                    :data-testid="`map-trip-delete-${card.trip.uuid}`"
                                    @click="askDelete"
                                >
                                    <AppIcon name="trash-2" />{{ t('map.trips.delete') }}
                                </button>
                            </li>
                        </template>
                    </ul>
                </div>
                <button
                    type="button"
                    class="square"
                    data-testid="map-review-close"
                    :aria-label="t('map.review.close')"
                    :title="t('map.review.close')"
                    @click="close"
                >
                    <AppIcon name="x" />
                </button>
            </div>
            <p v-if="card.trip.shared" class="map-review-owner" data-testid="map-review-owner">
                {{ t('map.review.shared_by', { name: card.trip.shared.owner }) }}
            </p>
            <p v-else-if="counts && card.numbers.when" class="map-review-date" data-testid="map-review-date">
                {{ card.numbers.when }}
            </p>
            <dl v-if="counts" ref="counts" class="map-stats comes" :inert="countsLeave">
                <div>
                    <dt>{{ t('map.numbers.distance') }}</dt>
                    <dd data-testid="map-review-distance">{{ card.numbers.distance }}</dd>
                </div>
                <div>
                    <dt>{{ t('map.numbers.ascent') }}</dt>
                    <dd data-testid="map-review-ascent">{{ card.numbers.ascent }}</dd>
                </div>
                <div>
                    <dt>{{ t('map.numbers.time') }}</dt>
                    <dd data-testid="map-review-time">{{ card.numbers.time }}</dd>
                </div>
            </dl>
            <slot />
            <a
                v-if="cut === 'offer'"
                class="btn outline map-publish"
                data-testid="map-review-publish"
                :href="path('/turer/' + encodeURIComponent(card.trip.uuid)) + '#suggest'"
            >
                <AppIcon name="map-pinned" :size="18" />{{ t('map.review.publish') }}
            </a>
        </section>

        <AppDialog :open="renaming" :title="t('map.trips.rename')" @close="dismissRename">
            <form class="map-dialog" @submit.prevent="submitRename">
                <label class="map-field">
                    <span>{{ t('map.trips.rename_label') }}</span>
                    <input
                        v-model="typed"
                        class="control keeper-ignore"
                        type="text"
                        maxlength="120"
                        :disabled="saving"
                        data-testid="map-trip-rename-field"
                        autocomplete="off"
                        data-1p-ignore="true"
                        data-bwignore="true"
                        data-lpignore="true"
                    />
                </label>
                <p
                    v-if="original !== card.trip.name && tidyName(typed) !== card.trip.name"
                    class="map-small"
                    role="alert"
                >
                    {{ t('trip.page.draft_changed') }}
                </p>
                <button type="submit" class="btn primary" data-testid="map-trip-rename-save" :disabled="!nameOk">
                    {{ t('map.trips.rename_save') }}
                </button>
            </form>
        </AppDialog>
        <AppDialog :open="deleting" :title="t('map.trips.delete_confirm_title')" @close="deleting = false">
            <div class="map-dialog" data-testid="map-trip-delete-confirm">
                <p>{{ t('map.trips.delete_confirm') }}</p>
                <button type="button" class="btn danger" data-testid="map-trip-delete-yes" @click="confirmDelete">
                    {{ t('map.trips.delete') }}
                </button>
            </div>
        </AppDialog>
    </template>
</template>
