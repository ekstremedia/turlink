<script setup lang="ts">
// The owner's page of one trip, `/turer/{uuid}` (`src/http/handlers/trip_pages.rs`): the trip's numbers, graphs, map and 3D
// flyover, owner tools and a share sheet around the server copy (`GET /account/trips/{uuid}`). Only the owner has the page
// (anyone else gets the same `404` as for a trip that does not exist), and it needs the session, so it is
// never cached: `private, no-store`.
//
// The page is the virtual-DOM component Inertia needs; the trip view is a chunk of its own, loaded on demand (`ServerTripStage`),
// like /rediger-kart's: what this page carries up front is the bar and the stage's small model. The
// server sends the trip's uuid, name and whether it is finished, **never a point**: the browser reads the track itself,
// so a trip's page is as light as the page of a trip that does not exist, and a long trip is thinned by the server's
// own cap on points, not here.
//
// A trip still being recorded cannot be shared (the server refuses, `api.error.trip_running`), so the page says so instead of
// offering the sheet. The GPX is the server's own file (`GET /account/trips/{uuid}/gpx`), a plain link: the browser downloads it.
import WalkSummary from '../components/WalkSummary.vue';
import WalkContours from '../components/WalkContours.vue';
import { arrive } from '../components/trip-editor/arrive';
import { walkOwner } from '../components/trip-editor/owner';
import { computed, nextTick, ref, watch, onBeforeUnmount, provide, shallowRef, type Component } from 'vue';
import { accountGeneration, rememberAccount, rememberedAccountId } from '../account';
import { observeViewer, removeDeleted } from '../record/observer';
import type { WalkSummary as WalkNumbers } from '../record/types';
import { createAccountApi } from '../record/api';
import { focusFirst } from '../focus';
import { loadUpdates } from '../record/update-retry';
import type { ServerPageState } from '../trips/server-page';
import PublishRoute from '../components/PublishRoute.vue';
import ServerTripStage from '../components/ServerTripStage.vue';
import { mayFetchAhead } from '../record/ahead';
import TripPageBar from '../components/TripPageBar.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import SaidLine from '../components/ui/SaidLine.vue';
import { useI18n, type LanguageLink } from '../i18n';
import { BROWSER_MAP } from '../map-address';

const props = defineProps<{
    viewerId?: number;
    hideEndsM?: number;
    languages: LanguageLink[];
    tilesUrl: string;
    trip: { uuid: string; name: string | null; ended: boolean; inStats?: boolean };
}>();

const { t, number, path } = useI18n();
const sharing = ref(props.trip.ended && window.location.hash === '#share');
// Keep the sheet mounted after the first visit so an ordinary dismissal retains the owner's choices.
const ShareSheet = shallowRef<typeof import('../components/ShareSheet.vue').default>();
const shareFailed = ref(false);
async function prepareShare(ahead = false) {
    if (ShareSheet.value || (ahead && !mayFetchAhead())) return;
    try {
        const sheet = await import('../components/ShareSheet.vue');
        if (sameViewer()) ShareSheet.value = sheet.default;
    } catch {
        if (!ahead && current()) {
            shareFailed.value = true;
            close();
        }
    }
}
const improving = ref(false);
const contributing = ref(false);
const Library = shallowRef<typeof import('../route-library/RouteLibrary.vue').default>();
async function contribute() {
    const module = await import('../route-library/RouteLibrary.vue').catch(() => null);
    if (!sameViewer()) return;
    if (!module) {
        editorFailed.value = true;
        return;
    }
    Library.value = module.default;
    contributing.value = true;
}

/** Closed, whether it was opened from the bar or from the editor, which is gone by then. */
function closeLibrary() {
    contributing.value = false;
    void arrive('[data-testid="contribute-walk"]');
}

// The editor replaces the stage so there is one map, one worker and one active set of controls.
const editor = shallowRef<Component>();
const correcting = ref(false);
const editorFailed = ref(false);
/** The editor's file, the walk or its words are on their way. */
const preparing = ref(false);
/** The editor was opened with a button on the page, which has the focus again after it. An address with #edit opens it too. */
let pressed = false;
/** A correction was saved. It is said when the walk is on the page again, with the new line. */
let corrected = false;
const correctionSaved = ref(false);
let pending: Promise<typeof import('../components/trip-editor/WalkCorrection.vue')> | undefined;
function editWalk(ahead = false) {
    if (!api || !sameViewer() || !props.trip.ended || preview.value) return;
    if (!ahead) {
        pressed = !!actions.value;
        correcting.value = true;
        correctionSaved.value = false;
        preparing.value = true;
        editorFailed.value = false;
        if (pressed) void arrive('.editing-walk h1');
    }
    pending ??= import('../components/trip-editor/WalkCorrection.vue');
    void pending
        .then((module) => {
            if (sameViewer()) editor.value = module.default;
        })
        .catch(() => {
            pending = undefined;
            if (ahead) return;
            preparing.value = false;
            editorFailed.value = true;
        });
}
/** The editor has the walk, or says why not. Its heading, the walk's name, follows the one that stood there meanwhile. */
function prepared(busy: boolean) {
    preparing.value = busy;
    if (pressed && !busy) void arrive('#gpx-trip-title', '.editing-walk h1');
}
function shareCorrection() {
    closeEditor();
    void contribute();
}
function closeEditor(saved = false) {
    corrected = saved;
    // A reload while editing should stay in the editor. After closing, it should return to the overview.
    if (window.location.hash === '#edit')
        history.replaceState(history.state, '', window.location.pathname + window.location.search);
    if (!actions.value) loadActions();
    correcting.value = false;
    improving.value = false;
}
const draft = ref(false);
const actions = shallowRef<Component>();
const preview = ref<{ metres: number; gpx: boolean } | null>(null);
/** The button in the sheet that opened the preview. The way back from it leads there, once the sheet shows more than that it waits. */
let previewed: Element | null = null;
function showPreview(metres: number, gpx: boolean) {
    previewed = document.activeElement;
    preview.value = { metres, gpx };
    void nextTick(() => focusFirst(['[data-testid="preview-back"]']));
}
function back() {
    preview.value = null;
}
function improve() {
    improving.value = true;
    void arrive('[data-testid="write-walk"]');
}
// The map has one subscription for the whole screen. An owner page needs one only with the sheet open.
const generation = accountGeneration();
const retired = ref(false);
const sameViewer = () =>
    !retired.value &&
    accountGeneration() === generation &&
    (rememberedAccountId() ?? props.viewerId) === props.viewerId;
const current = () => sharing.value && sameViewer();
const close = () => {
    back();
    improving.value = false;
    sharing.value = false;
    contributing.value = false;
    if (window.location.hash === '#share')
        history.replaceState(history.state, '', window.location.pathname + window.location.search);
    void arrive('[data-testid="trip-share"]');
};
function retire() {
    retired.value = true;
    close();
}
// The stage remains mounted when the sheet is closed. Retire both on a confirmed viewer change.
if (props.viewerId) {
    const check = () => {
        if (!sameViewer()) retire();
    };
    check();
    window.addEventListener('storage', check);
    window.addEventListener('pageshow', check);
    onBeforeUnmount(() => {
        window.removeEventListener('storage', check);
        window.removeEventListener('pageshow', check);
    });
}
// The session reports deletion once. Finish cleanup for the proven owner even if the sheet has closed.
async function deleted() {
    if (sameViewer()) rememberAccount(false);
    retire();
    await removeDeleted(props.viewerId!);
}
const api = props.viewerId
    ? createAccountApi({
          observe: () => observeViewer(props.viewerId!, generation, sameViewer, deleted),
          viewer: {
              id: props.viewerId,
              current: sameViewer,
              mismatch: retire,
              refused: async () => {
                  if (sameViewer()) rememberAccount(false, 'expired');
                  retire();
              },
          },
      })
    : undefined;
if (api && props.viewerId && props.trip.ended) {
    provide(walkOwner, {
        api,
        id: props.viewerId,
        hideEndsM: props.hideEndsM ?? 200,
        uuid: props.trip.uuid,
        current: sameViewer,
        draft,
        editWalk,
        done: () => {
            improving.value = false;
        },
        shown: () => {
            if (pressed) void arrive('[data-testid="correct-walk"]');
            pressed = false;
            correctionSaved.value = corrected;
            corrected = false;
        },
    });
    if (window.location.hash === '#edit') editWalk();
    else {
        loadActions();
        if (window.location.hash === '#suggest') {
            history.replaceState(history.state, '', location.pathname + location.search);
            void contribute();
        }
    }
}
// A direct edit skips the story and export controls until the overview actually needs them.
function loadActions() {
    void import('../components/trip-editor/WalkActions.vue')
        .then((m) => {
            actions.value = m.default;
        })
        .catch(() => {});
}
function share() {
    shareFailed.value = false;
    improving.value = false;
    sharing.value = true;
}
// Reuse the owner read. A preview, a correction or a retired viewer invalidates its totals.
const walk = shallowRef<WalkNumbers>();
const readingWalk = ref(!!api && props.trip.ended);
let read = 0;
const readOwner = api
    ? async () => {
          const turn = ++read;
          walk.value = undefined;
          if (preview.value) return api.review('GET', props.trip.uuid, `?preview_m=${preview.value.metres}`);
          readingWalk.value = true;
          const reply = await api.trip(props.trip.uuid);
          if (turn === read) readingWalk.value = false;
          if (turn === read && sameViewer() && !preview.value && props.trip.ended && reply.status === 200)
              walk.value = reply.body?.walk as WalkNumbers | undefined;
          return reply;
      }
    : undefined;
watch(readingWalk, (reading) => {
    if (reading || preview.value) return;
    const button = previewed;
    previewed = null;
    if (button && sharing.value)
        void nextTick(() => focusFirst([() => button.closest<HTMLElement>('.share-sheet button')]));
});
// A review reached from the map opens with #share already set. It needs the same pagehide cleanup.
watch(
    sharing,
    (open, _, cleanup) => {
        if (!open) return;
        if (!current()) return retire();
        void prepareShare();
        // A frozen document can miss account changes. Reopening requires a verified picker read.
        window.addEventListener('pagehide', close);
        cleanup(() => window.removeEventListener('pagehide', close));
        if (!api) return;
        const stop = loadUpdates(
            current,
            () => import('../record/updates'),
            (module) =>
                module.listen(
                    api,
                    current,
                    async (fresh) => {
                        if (fresh()) window.dispatchEvent(new Event('turlink:shares'));
                    },
                    { pollLists: true, viewer: props.viewerId ?? undefined },
                ),
        );
        cleanup(stop);
    },
    { immediate: true },
);
/** What the stage learnt when it read the trip: one with no point has nothing to download or to share. */
const stage = ref<ServerPageState>('loading');
const offered = computed(() => !retired.value && stage.value !== 'empty' && stage.value !== 'gone');
const included = ref(props.trip.inStats ?? true);
const savingStats = ref(false);
const statsError = ref(false);
async function toggleStats() {
    if (!api || !sameViewer() || savingStats.value || preview.value) return;
    savingStats.value = true;
    statsError.value = false;
    included.value = !included.value;
    const reply = await api.review('PATCH', props.trip.uuid, '', { in_stats: included.value });
    if (!sameViewer()) return;
    if (reply.status !== 200) {
        included.value = !included.value;
        statsError.value = true;
    }
    savingStats.value = false;
}

/** The title of the page is the walk's name, as the server wrote it there. It follows a new one. */
function named(name: string) {
    document.title = [name, ...document.title.split(' · ').slice(-1)].join(' · ');
}

const uuid = encodeURIComponent(props.trip.uuid);
// Written out, not looked up by a built key, so that the key check sees every text used.
const words = computed(() => ({
    loading: t('trip.page.loading'),
    failed: t('trip.page.failed'),
    gone: t('trip.page.gone'),
    goneBody: null,
    empty: t('trip.page.empty'),
    simplified: (shown: number, total: number) =>
        t('trip.page.simplified', { shown: number(shown), total: number(total) }),
}));
</script>

<template>
    <div class="studio trip" data-testid="trip-page" :class="{ 'editing-walk': correcting && !retired }">
        <p class="sr-only" role="status" data-testid="editor-status">
            {{
                correcting && !retired ? (preparing ? words.loading : '') : correctionSaved ? t('trip.page.saved') : ''
            }}
        </p>
        <template v-if="correcting && !retired">
            <component
                v-if="editor"
                :is="editor"
                :languages="languages"
                :tiles-url="tilesUrl"
                :name="trip.name"
                @loading="prepared"
                @close="closeEditor"
                @contribute="shareCorrection"
            />
            <template v-else>
                <TripPageBar :languages="languages" :title="t('trip.page.correct')">
                    <button type="button" class="btn outline" @click="closeEditor()">
                        {{ t('trip.page.cancel') }}
                    </button>
                </TripPageBar>
                <main class="stage">
                    <h1 class="sr-only">{{ t('trip.page.correct') }}</h1>
                    <WalkContours v-if="editorFailed">
                        <p role="alert">{{ words.failed }}</p>
                        <button type="button" class="btn primary" data-testid="editor-retry" @click="editWalk()">
                            {{ t('trip.page.retry') }}
                        </button>
                    </WalkContours>
                    <p v-else class="editor-wait">{{ words.loading }}</p>
                </main>
            </template>
        </template>
        <template v-else>
            <TripPageBar :languages="languages" :title="t('trip.page.title')">
                <a
                    class="btn outline export"
                    :href="path(BROWSER_MAP)"
                    :aria-label="t('trip.page.map')"
                    :title="t('trip.page.map')"
                    data-testid="trip-map"
                >
                    <AppIcon name="map-pin" :size="18" /><span>{{ t('trip.page.map') }}</span>
                </a>
                <a
                    class="btn outline export"
                    v-if="offered && !preview"
                    :href="`/account/trips/${uuid}/gpx`"
                    :aria-label="t('share.page.gpx')"
                    data-testid="trip-gpx"
                >
                    <AppIcon name="download" :size="18" /><span>{{ t('share.page.gpx') }}</span>
                </a>
                <PublishRoute
                    v-if="api && trip.ended && offered && !preview"
                    data-testid="contribute-walk"
                    @click="contribute"
                />
                <button
                    v-if="trip.ended && offered && !preview"
                    type="button"
                    class="btn primary"
                    data-testid="trip-share"
                    :aria-busy="sharing && !ShareSheet"
                    @pointerenter="prepareShare(true)"
                    @focus="prepareShare(true)"
                    @click="share"
                >
                    {{ shareFailed ? t('share.sheet.retry') : t('trip.page.share') }}
                </button>
            </TripPageBar>

            <section
                v-if="api && trip.ended && offered && !preview"
                v-show="!readingWalk"
                class="stats-choice"
                :aria-label="t('nav.stats')"
            >
                <div v-if="walk" class="walk-readings comes from-above">
                    <WalkSummary :walk="walk" data-testid="trip-walk-summary" />
                    <a v-if="walk.active_kcal == null" :href="path('/profil') + '#body-measurements'">{{
                        t('stats.add_weight')
                    }}</a>
                </div>
                <button
                    type="button"
                    role="switch"
                    data-testid="trip-stats"
                    :aria-checked="included"
                    :aria-disabled="savingStats"
                    @click="toggleStats"
                >
                    {{ t('trip.page.count_stats') }}
                    <span aria-hidden="true"></span>
                </button>
                <SaidLine :text="statsError && t('trip.page.stats_failed')" role="alert" />
            </section>
            <SaidLine :text="editorFailed && words.failed" role="alert" />
            <SaidLine :text="shareFailed && t('share.sheet.load_failed_all')" role="alert" />
            <div v-if="preview" class="walk-preview comes from-above" data-testid="reader-preview">
                <strong>{{ t('trip.page.preview') }}</strong>
                <span>{{ preview.gpx ? t('trip.page.included') : t('trip.page.excluded') }}</span>
                <button type="button" class="btn outline" data-testid="preview-back" @click="back">
                    {{ t('trip.page.back') }}
                </button>
            </div>
            <main class="stage">
                <WalkContours v-if="retired" data-trip-page="gone"><h1>{{ words.gone }}</h1></WalkContours>
                <p v-else-if="!trip.ended" class="trip-running" data-testid="trip-running">
                    {{ t('trip.page.running') }}
                </p>
                <ServerTripStage
                    v-if="!retired"
                    :key="preview ? 'preview' : 'owner'"
                    :actions="preview ? undefined : actions"
                    kind="owner"
                    :read-owner="readOwner"
                    :url="`/account/trips/${uuid}`"
                    :fallback-name="trip.name ?? t('trip.page.title')"
                    :tiles-url="tilesUrl"
                    :words="preview ? { ...words, empty: t('trip.page.short') } : words"
                    @state="stage = $event"
                    @name="named"
                />
            </main>
        </template>
        <component
            v-if="ShareSheet && trip.ended && !retired"
            :is="ShareSheet"
            :key="trip.uuid"
            :api="api"
            :uuid="trip.uuid"
            :open="sharing"
            :review="!!api"
            :suspended="!!preview || improving || correcting || contributing"
            :draft="draft"
            @improve="improve"
            @preview="showPreview"
            @close="close"
        >
            <template #summary>
                <p role="status" class="muted-line" :class="{ 'walk-wait': readingWalk }">
                    {{ readingWalk ? words.loading : '' }}
                </p>
                <div
                    v-if="!readingWalk && walk && !preview && !correcting && offered"
                    class="walk-readings comes from-above"
                    data-testid="share-walk-summary"
                >
                    <p class="muted-line">{{ t('trip.page.private_stats') }}</p>
                    <WalkSummary :walk="walk" compact />
                    <a v-if="walk.active_kcal == null" :href="path('/profil') + '#body-measurements'">{{
                        t('stats.add_weight')
                    }}</a>
                </div>
            </template>
        </component>

        <component
            v-if="Library && !retired"
            :is="Library"
            :request="contributing ? 'submit' : undefined"
            :tiles-url="tilesUrl"
            @retire="retire"
            @close="closeLibrary"
        />
    </div>
</template>

<style>
.stats-choice {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    column-gap: 32px;
    padding-inline: var(--pad);
    border-bottom: 1px solid var(--line);
}
/* On a direct visit, wait for both owner reads before offering controls under the numbers. */
.share-sheet:has(> .walk-wait) {
    min-height: 42rem;
}
.share-sheet:has(> .walk-wait) > :not(.walk-wait) {
    display: none;
}
/* With a summary above the form, a pinned Create link could hide the warning or the
   preview. Let it follow both so a walker sees what the link will disclose first. */
.share-sheet:has(> .walk-readings) > .share-form > .btn.primary {
    position: static;
    z-index: auto;
}
.share-sheet:has(> .walk-readings) > .share-form > .btn.primary::before {
    content: none;
}
/* As the editor's own, which follows it. */
.editor-wait {
    margin: auto;
    padding: 12px;
}
.walk-readings {
    display: grid;
    gap: 8px;
    min-width: 0;
}
.stats-choice .walk-readings {
    flex: 1 1 30rem;
    padding-block: 12px;
}
.walk-readings a {
    display: flex;
    align-items: center;
    min-height: 44px;
    width: fit-content;
    max-width: 100%;
    font-size: 0.875rem;
    color: var(--accent);
    text-decoration: underline;
    text-underline-offset: 3px;
}
.stats-choice button {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    gap: 10px;
    font-size: 0.875rem;
    color: var(--ink);
}
.stats-choice button span {
    flex: none;
    width: 34px;
    padding: 3px;
    border-radius: 20px;
    background: var(--muted);
}
.stats-choice button span::after {
    content: '';
    display: block;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--base);
    transition-property: translate;
    transition-duration: var(--t-small);
    transition-timing-function: var(--ease);
}
.stats-choice button[aria-checked='true'] span {
    background: var(--accent);
}
.stats-choice button[aria-checked='true'] span::after {
    translate: 14px 0;
}
.walk-preview {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 4px 14px;
    background: var(--selected);
    padding: 6px 12px;
    font-size: 0.86rem;
}
</style>
