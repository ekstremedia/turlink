<script setup lang="ts">
// The tool page at /rediger-kart (and at /gpx, its first address): open a GPX file, read its totals, see it on the map
// and in graphs. The title and the texts come from the server in the language of the address
// (`src/http/handlers/gpx.rs`); every visible string is a key in `lang/*.json`.
//
// The file never leaves the device. It is read here, measured by the Rust core running as WebAssembly in a
// worker (`gpx/parser.ts`) and kept in memory until the page is closed or another file replaces it; no request
// carries it. Changed files have one automatic draft. Save also keeps named projects with their history in this
// browser (`gpx/saved.ts`), offered again at the next visit. The example and unedited files need an explicit Save.
// Export downloads a file made in the browser (`gpx/export.ts`). The other thing that outlives the page is the set of map
// tiles the worker has kept for offline use (`sw/tiles.ts`, 100 MB at most); "Remove from this device" clears them
// with the kept trip, and the tool's own files, which are not the visitor's data, stay (docs/offline.md). The page
// installs its service worker only when it is idle (`gpx/offline.ts`), so the tool opens with no network after a
// visit. Every number on the page is the core's. Once a file is open the page shows it on TurLink's own map
// (`TripMap`, whose code is loaded only then), and the graphs and the map share one cursor (`gpx/cursor.ts`).
// This page is a virtual-DOM component, because Inertia needs it to be.
//
// The frame is a toolbar, and under it either the "Open GPX" panel on a field of contour lines or the trip view: the
// map, the inspector (name, metrics, places or the editing tools) and the graphs, in a grid that is one column on a
// phone and a side panel from 920 px (`.work` in studio.css). The trip view is a file of its own (`TripView`), loaded
// when a file starts to open and not before: what a visitor who only looks at the welcome panel downloads is this page,
// the toolbar and the opener. The panel stays in the page when a trip is open (`.compact`: hidden but for the kept
// copy's messages), so that the file input, the kept copy's live regions and the drop zone are one set of elements for
// the life of the page: "Open another trip" in the toolbar's file menu presses that same input, and a file opened over
// a trip never shows the welcome texts in between. Getting the trip out is a dialog from the toolbar.
import { router } from '@inertiajs/vue3';
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue';
import GpxOpener from '../components/GpxOpener.vue';
import type { ProjectAction } from '../components/ProjectMenu.vue';
import RestoreNotes from '../components/RestoreNotes.vue';
import RestoreOffer from '../components/RestoreOffer.vue';
import StudioToolbar from '../components/StudioToolbar.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import UpdateNotice from '../components/UpdateNotice.vue';
import { accountPlan } from '../gpx/account-plan';
import type { Action, Plan } from '../route-library/route';
import { createTripCursor } from '../gpx/cursor';
import { giveFocus } from '../focus';
import { useFileDrop } from '../gpx/drop';
import type { Editing } from '../gpx/editing';
import { createOffline } from '../gpx/offline';
import { markWalk } from '../gpx/walk-mark';
import { MAX_FILE_BYTES } from '../gpx/problems';
import { createParser } from '../gpx/parser';
import { createSavedCopy } from '../gpx/saved';
import { startFrom } from '../gpx/start';
import { idbStore } from '../gpx/storage';
import { createTripViewLoader, tripViewSource } from '../gpx/trip-view';
import { createViewer, drawingStart } from '../gpx/viewer';
import { useI18n, type LanguageLink } from '../i18n';
import { useLeaving } from '../motion';

defineProps<{ languages: LanguageLink[]; tilesUrl: string; satelliteEnabled?: boolean }>();

// The trip view (map, inspector with the editing tools, graphs, the export dialog) is loaded when a file begins to open: the
// request goes out while the file is read and measured, so the trip is there when the numbers are (`gpx/trip-view.ts`). If
// it cannot be loaded the alert says so, and the next file that is opened tries again.
const editing = shallowRef<Editing>();
const Panel = shallowRef<typeof import('../gpx/file-editor').Panel>();
let disposed = false;
const tripViewLoader = createTripViewLoader({
    async load() {
        // Both requests start with parsing. A reader of a shared walk never asks for the editor.
        const [view, tools] = await Promise.all([tripViewSource.load(), import('../gpx/file-editor')]);
        if (!disposed) {
            editing.value ??= tools.createEditing(viewer, cursor, i18n);
            Panel.value = tools.Panel;
        }
        return view;
    },
});
const { component: TripView, failed: tripViewFailed } = tripViewLoader;

const i18n = useI18n();
const { t, number } = i18n;

const parser = createParser();
const viewer = createViewer(parser);
let opening: Promise<import('../map/here').Place | null> | undefined;
provide(drawingStart, () => {
    const pending = opening;
    opening = undefined;
    return pending;
});
const { state, openFile, openExample, openDrawing } = viewer;
const dragging = useFileDrop(chooseFile);
// The one cursor the map and the graphs share. It lives as long as the page, so a new file (or a
// failed one) must clear it: otherwise the next trip would start with the last trip's distance. An edit
// gives the page a new trip of the same file (`file` stays), and the visitor's place on it stays too.
const cursor = createTripCursor();
// The export dialog belongs to the trip that is open.
const exportOpen = ref(false);
watch(
    () => (state.value.status === 'ready' ? state.value.file : state.value.status),
    () => {
        cursor.fromGraph(null);
        exportOpen.value = false;
    },
);
watch(
    () => state.value.status,
    (status) => {
        // A file that is drawn, not read, is `ready` at once: the view is asked for then, if it is not there and has not failed.
        if (status === 'loading') void tripViewLoader.again();
        else if (status === 'ready') void tripViewLoader.ensure();
    },
);
// The panel is a row of buttons while a trip is open and while the next one loads (a file opened over another must not
// flash the welcome texts); a failure, or no trip yet, shows the full panel. `sync`: no render in between.
const hadTrip = ref(false);
watch(
    () => state.value.status,
    (status) => {
        if (status === 'ready') hadTrip.value = true;
        else if (status !== 'loading') hadTrip.value = false;
    },
    { flush: 'sync' },
);
const compact = computed(() => state.value.status === 'ready' || (state.value.status === 'loading' && hadTrip.value));
const drop = ref<HTMLElement | null>(null);
const { shown: dropShown, leaving: dropLeaves } = useLeaving(() => dragging.value && compact.value, drop);

// What was pressed goes away with the welcome panel, and with the trip view, and the focus would fall to the top of the
// page. An open trip takes it on its name, above the numbers. After a file that cannot be read it goes to the drop zone's
// input, where the next try is made (the error itself is read from its alert).
watch(
    () => state.value.status,
    async (status) => {
        if (status === 'ready') await tripViewLoader.ensure();
        else if (status !== 'error') return;
        await nextTick();
        if (state.value.status !== status) return;
        giveFocus([status === 'ready' ? '#gpx-trip-title' : '#gpx-file'], { preventScroll: true });
    },
);
// Undo and redo work throughout Edit, except in fields with their own text history.
function onKey(event: KeyboardEvent) {
    if (locked.value) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's' && ready.value) {
        event.preventDefault();
        if (!event.repeat && saveable.value && !document.querySelector('dialog[open]'))
            void projectCommand(event.shiftKey ? 'save-as' : 'save');
        return;
    }
    void editing.value?.shortcut(event);
}
// Installing the tool and using it with no network (`gpx/offline.ts`): registered once the page is idle. It also gives the page
// a GPX file the installed app was opened with, and the map tiles it keeps are what "Remove from this device"
// removes besides the kept trip.
const offline = createOffline({
    get locale() {
        return i18n.locale;
    },
    open: chooseFile,
});
// Keeping a changed trip on this device between visits (writing it out is the trip view's: `gpx/export.ts`).
const keep = createSavedCopy(viewer, i18n, idbStore(), {
    tiles: { kept: offline.tilesKept, clear: () => offline.clearTiles() },
});

// Only a named project needs an explicit decision before it is replaced. Keep the pending action until
// Save succeeds or the visitor chooses to discard. Cancelling the file picker never starts this flow.
const ProjectMenu = shallowRef<typeof import('../components/ProjectMenu.vue').default>();
const projectAction = ref<ProjectAction | null>(null);
const WalkImport = shallowRef<typeof import('../components/WalkImport.vue').default>();
const walksOpen = ref(false);
let pendingOpen: (() => void) | undefined;
const Library = shallowRef<typeof import('../route-library/RouteLibrary.vue').default>();
const request = ref<Action>();
const plan = shallowRef<Plan>();
const dirty = ref(false);
const locked = ref(false);
const photos = ref(false);
provide(accountPlan, { plan, dirty, photos, saveForPhotos: () => void library('photos') });
let loadingPlan = false;
viewer.listen((event) => {
    if (event.type === 'loading') {
        plan.value = undefined;
        dirty.value = false;
        request.value = undefined;
    } else if (event.type === 'edited' && plan.value) dirty.value = true;
});

/** Load account code only on explicit intent. Superseded file opens cannot start an upload. */
async function library(action: Action) {
    const before = state.value;
    const file = ready.value?.file;
    // An edit gives the same file a new state. Only another file calls the request off.
    const superseded = () => disposed || (file === undefined ? state.value !== before : ready.value?.file !== file);
    if (editing.value?.busy.value) await editing.value.settled();
    const module = await import('../route-library/RouteLibrary.vue').catch(() => null);
    if (superseded()) return;
    if (!module) {
        keep.problem.value = t('gpx.picture.failed');
        return;
    }
    Library.value = module.default;
    request.value = action;
}

function retire() {
    locked.value = false;
    request.value = undefined;
    Library.value = undefined;
    pendingOpen = undefined;
    if (!loadingPlan && !plan.value) return;
    dirty.value = false;
    plan.value = undefined;
    state.value = { status: 'idle' };
    parser.dispose();
    window.location.reload();
}

/** A plan must never enter either browser-local store, even on the first edit. */
function loadPlan(target: Plan, bytes: ArrayBuffer, current: () => boolean) {
    const forPhotos = request.value === 'photos';
    const replacing = request.value === 'save-as' || request.value === 'save';
    request.value = undefined;
    const load = async () => {
        if (!current()) return;
        loadingPlan = true;
        await viewer.openServer(target.route.title, bytes);
        loadingPlan = false;
        if (disposed || !current() || !ready.value || ready.value.original) return;
        photos.value = forPhotos;
        plan.value = target;
        await editCurrentFile();
        await nextTick();
        photos.value = false;
    };
    if (replacing) void load();
    else void replaceTrip(() => void load());
}

function savedPlan(saved: Plan) {
    if (saved.id !== plan.value?.id) return;
    plan.value = saved;
    dirty.value = false;
}
function closeLibrary(proceed = false) {
    const leaving = request.value === 'leave';
    request.value = undefined;
    if (leaving) closeProjects(proceed);
}

/** Opening an ordinary file never loads the recorder or asks who is signed in. */
async function browseWalks() {
    if (!WalkImport.value) {
        const before = state.value;
        const module = await import('../components/WalkImport.vue').catch(() => null);
        if (disposed || state.value !== before) return;
        if (!module) {
            keep.problem.value = t('gpx.walk.failed');
            return;
        }
        WalkImport.value = module.default;
    }
    walksOpen.value = true;
}

function importWalk(file: File, current: () => boolean) {
    walksOpen.value = false;
    void replaceTrip(() => {
        if (current()) void editFile(markWalk(file));
    });
}

async function projectCommand(action: ProjectAction) {
    if (action !== 'open' && action !== 'leave') {
        const file = ready.value?.file;
        if (editing.value?.busy.value) await editing.value.settled();
        if (disposed || ready.value?.file !== file || !saveable.value) return;
    }
    if (plan.value?.amendment && action !== 'open' && action !== 'leave') return void library('submit');
    if (plan.value && action !== 'open') return void library(action);
    if (action === 'save' && keep.project.value) return void keep.save();
    if (!ProjectMenu.value) {
        const module = await import('../components/ProjectMenu.vue').catch(() => null);
        if (disposed) return;
        if (!module) {
            keep.problem.value = t('gpx.error.view_failed');
            pendingOpen = undefined;
            return;
        }
        ProjectMenu.value = module.default;
    }
    projectAction.value = action;
}

async function replaceTrip(open: () => void) {
    // An edit can still be waiting for terrain, before the worker even sees it. Give it a chance to
    // mark the project dirty or to reach the automatic draft before replacing the working file.
    if (editing.value?.busy.value) {
        const file = ready.value?.file;
        await editing.value.settled();
        if (disposed || ready.value?.file !== file) return;
    }
    if (!keep.projectDirty.value && !dirty.value) return open();
    pendingOpen = open;
    void projectCommand('leave');
}

function chooseFile(file: File) {
    if (locked.value) return;
    // A drop anywhere in the window supersedes the dialog's pending preview or download.
    walksOpen.value = false;
    replaceTrip(() => void openFile(file));
}

function closeProjects(proceed = false) {
    const open = pendingOpen;
    pendingOpen = undefined;
    projectAction.value = null;
    if (proceed) open?.();
}

// Leave the browser's back/forward cache alone while there is nothing to lose.
watch(
    () => keep.projectDirty.value || dirty.value || !!((keep.project.value || plan.value) && editing.value?.busy.value),
    (dirty, _, onCleanup) => {
        if (!dirty) return;
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = true;
        };
        window.addEventListener('beforeunload', warn);
        onCleanup(() => window.removeEventListener('beforeunload', warn));
    },
    { flush: 'sync' },
);
// A page that is being hidden (a tab closed, a reload) writes what is waiting at once, not a second later.
const onHide = () => {
    if (document.visibilityState === 'hidden') void keep.flush();
    else onReturn();
};
const onPageHide = () => void keep.flush();
// The look for a kept trip can fail in poor signal or on a passing error. It is made again before the visitor thinks it is lost.
const onReturn = () => void keep.checkAgain();

// Start the parsing worker as soon as the page is up, before a file can be chosen. Only its small script:
// the WebAssembly module is fetched when a file is opened (see `gpx/parser.ts`), so a visitor who only
// looks never downloads it.
onMounted(() => {
    parser.warm();
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('online', onReturn);
    // Is there a trip kept from an earlier visit? The browser's own storage answers; nothing is fetched.
    void keep.check();
    offline.start();
    // An address that asks for the example or a new route (`gpx/start.ts`): the same as pressing its button. The
    // start is used once and then taken out of the address, so a reload, or the address copied to someone, shows the
    // tool and not the example again over the visitor's own trip. Through Inertia, which owns the history entry: a
    // bare `history.replaceState` here is overwritten when Inertia writes the page it has just mounted.
    const fragment = location.hash.slice(1);
    const account =
        fragment === 'submissions' ||
        fragment === 'library' ||
        /^(?:plan|revision)=[a-f\d-]{36}$/i.test(fragment) ||
        /^amend=[a-f\d-]{36}\.\d{1,20}$/.test(fragment);
    const start = startFrom(location.hash);
    // `/gpx` is the tool's first address and serves the same page. An ordinary tab says the new one, with what stood
    // after it. An installed copy keeps the one it was installed at: a move out of its scope would open the tool in a
    // browser sheet on an iPhone, perhaps without the projects saved in the app (docs/seo.md).
    const installed =
        window.matchMedia?.('(display-mode: standalone)').matches ||
        (navigator as { standalone?: boolean }).standalone === true;
    const moved = !installed && location.pathname === i18n.path('/gpx');
    const used = !!start || account;
    if (used || moved)
        router.replace({
            url:
                (moved ? i18n.path('/rediger-kart') : location.pathname) +
                location.search +
                (used ? '' : location.hash),
            preserveScroll: true,
            preserveState: true,
        });
    if (account) void library(fragment as Action);
    if (start === 'example') void openExample(t('gpx.open.example_name'));
    if (start === 'draw') void startDrawing();
    if (start === 'plan') void editCopy();
});
onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('online', onReturn);
    // Inertia can replace this page without a visibility change or pagehide. Queue the last edit before disposal.
    void keep.flush();
    keep.dispose();
    disposed = true;
    editing.value?.dispose();
    parser.dispose();
});

/** The copy is a normal local file. A file the person opened while it was loading takes precedence. */
async function editCopy() {
    const before = state.value;
    const source = await import('../gpx/plan-copy').catch(() => null);
    const plan = source?.takePlan();
    if (disposed || !plan || state.value !== before) return;
    await editFile(markWalk(plan));
}

async function editFile(file: File) {
    await openFile(file);
    await editCurrentFile();
}

/** Imports and Continue editing can finish before the editor loads. Stay with the file that requested Edit. */
async function editCurrentFile() {
    const requested = state.value;
    if (requested.status !== 'ready') return;
    await tripViewLoader.ensure();
    if (!disposed && state.value === requested) editing.value?.setOn(true);
}

/** Open an empty route with the hand selected so the visitor can find the start before choosing the pen. */
async function startDrawing() {
    // Do not wait for either the GPS or permission before letting the visitor draw.
    opening = import('../map/device-position').then((m) => m.devicePosition(false)).catch(() => null);
    await openDrawing(t('gpx.draw.name'));
    const requested = state.value;
    await tripViewLoader.ensure();
    if (state.value === requested && requested.status === 'ready' && requested.track.edit.drawn)
        editing.value?.startDrawing();
}

/**
 * "Open another trip" in the toolbar's menu presses the page's one file input. It waits a tick: the menu's dialog is
 * still modal this instant and the picker is the page's, not the dialog's.
 */
function pick() {
    void nextTick(() => document.querySelector<HTMLInputElement>('#gpx-file')?.click());
}

const megabytes = MAX_FILE_BYTES / (1024 * 1024);
const ready = computed(() => (state.value.status === 'ready' ? state.value : null));
const saveable = computed(() => {
    const track = ready.value?.track;
    return (
        !keep.saving.value &&
        !!(track && (track.pointCount || track.waypoints.length || track.title || track.description))
    );
});

/** The open file's name and how much is in it. */
function contents({ name, track }: NonNullable<typeof ready.value>) {
    const places = track.line === 'none';
    return { name, places, total: places ? track.waypoints.length : track.pointCount };
}
/** The same as it was when it opened: an edit or a new name opens nothing, and is not to be read as if it did. */
const openedAs = shallowRef<ReturnType<typeof contents>>();
watch(
    () => ready.value?.file,
    () => (openedAs.value = ready.value ? contents(ready.value) : undefined),
    { flush: 'sync' },
);

/** The sentence for a screen reader that says what was opened (or is being drawn), with the singular for one point. */
const opened = computed(() => {
    if (!ready.value || !openedAs.value) return '';
    const { drawn } = ready.value.track.edit;
    const { name, places, total } = drawn ? contents(ready.value) : openedAs.value;
    const values = { name, count: number(total) };
    if (places)
        return total === 1 ? t('gpx.status.ready_waypoints_one', values) : t('gpx.status.ready_waypoints', values);
    if (drawn) return total === 1 ? t('gpx.status.drawing_one', values) : t('gpx.status.drawing', values);
    return total === 1 ? t('gpx.status.ready_one', values) : t('gpx.status.ready', values);
});
</script>

<template>
    <div class="studio" :class="{ trip: compact }">
        <StudioToolbar
            v-if="!locked"
            :languages="languages"
            :trip="compact"
            :exportable="ready !== null"
            :editable="ready === null || ready.track.edit.editable"
            :editing="editing"
            :saveable="saveable"
            :project="plan?.route.title || keep.project.value?.name"
            :account="!!plan"
            :amending="!!plan?.amendment"
            @library="library"
            :dirty="keep.projectDirty.value || dirty"
            @project="projectCommand"
            @walks="browseWalks"
            @example="replaceTrip(() => openExample(t('gpx.open.example_name')))"
            @draw="replaceTrip(startDrawing)"
            @pick="pick"
            @export="exportOpen = true"
        />
        <component
            :is="ProjectMenu"
            v-if="ProjectMenu && !locked"
            :key="ready?.file"
            :action="projectAction"
            :keep="keep"
            :name="ready?.track.title || ready?.name || ''"
            @close="closeProjects"
            @open="(id: string) => replaceTrip(() => keep.openProject(id))"
            @pick="pick"
        />

        <component
            :is="WalkImport"
            v-if="WalkImport && !locked"
            :open="walksOpen"
            @close="walksOpen = false"
            @import="importWalk"
        />

        <component
            v-if="Library"
            :is="Library"
            :request="request"
            :tiles-url="tilesUrl"
            :viewer="viewer"
            :plan="plan"
            @saved="savedPlan"
            @amended="dirty = false"
            @load="loadPlan"
            @close="closeLibrary"
            @lock="locked = $event"
            @retire="retire"
        />
        <main v-if="!locked" class="stage">
            <!-- Both regions stay in the page and only their text changes: a screen reader announces
                 changes to a region that was already there, not one that appears with its text. They are the
                 first status and the first alert of the page, ahead of the kept copy's. With a trip open the
                 inspector says its name and size, so the sentence that it was opened is for a screen reader alone. -->
            <div class="notes">
                <div role="status" data-viewer="status">
                    <p v-if="state.status === 'loading'">{{ t('gpx.status.loading', { name: state.name }) }}</p>
                    <template v-if="state.status === 'ready'">
                        <p class="sr-only">{{ opened }}</p>
                        <p v-if="state.manyPoints" class="warn" data-viewer="warning">
                            {{ t('gpx.warning.many_points', { count: number(state.track.pointCount) }) }}
                        </p>
                    </template>
                </div>
                <div role="alert" class="error" data-viewer="error">
                    <p v-if="state.status === 'error'">
                        {{ t(`gpx.error.${state.problem}`, { megabytes }) }}
                    </p>
                    <!-- The file is open but its view could not be fetched: the stage is empty, and this says why. -->
                    <p v-else-if="tripViewFailed && compact">{{ t('gpx.error.view_failed') }}</p>
                </div>
            </div>

            <div class="open-work" :class="{ compact }">
                <!-- A route drawn on the contour lines, for the look of it only. -->
                <svg class="mural" viewBox="0 0 1000 620" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
                    <path
                        class="border-path"
                        d="M20 590C120 560 150 470 240 450S330 390 400 350 480 260 560 280 640 340 720 300 800 220 860 250 940 330 990 300"
                    />
                    <path
                        class="trail-path"
                        d="M20 590C120 560 150 470 240 450S330 390 400 350 480 260 560 280 640 340 720 300 800 220 860 250 940 330 990 300"
                    />
                </svg>
                <div class="open-panel">
                    <template v-if="!compact">
                        <h1>{{ t('gpx.open.heading') }}</h1>
                        <p class="case-note">{{ t('gpx.intro') }}</p>
                    </template>
                    <!-- While the next trip loads there is no trip heading yet: the page keeps one. -->
                    <h1 v-else-if="state.status !== 'ready'" class="sr-only">{{ t('gpx.open.heading') }}</h1>
                    <GpxOpener
                        :dragging="dragging"
                        @file="chooseFile"
                        @walks="browseWalks"
                        @example="replaceTrip(() => openExample(t('gpx.open.example_name')))"
                        @draw="replaceTrip(startDrawing)"
                    >
                        <RestoreOffer
                            :keep="keep"
                            :open="state.status === 'ready' || state.status === 'loading'"
                            @restored="editCurrentFile"
                            @projects="projectCommand('open')"
                        />
                        <button
                            type="button"
                            class="open-item when-account"
                            data-open="library"
                            @click="library('library')"
                        >
                            <AppIcon name="lock-keyhole" :size="22" />{{ t('gpx.picture.library') }}
                            <AppIcon class="more" name="chevron-right" :size="18" />
                        </button>
                        <template #notes>
                            <RestoreNotes :keep="keep" :open="state.status === 'ready' || state.status === 'loading'" />
                        </template>
                    </GpxOpener>
                    <p v-if="!compact" class="muted-line">
                        <AppIcon name="lock-keyhole" :size="16" />{{ t('gpx.open.privacy') }}
                    </p>
                </div>
            </div>

            <!-- The trip view: map, inspector and graphs in one grid. A file opened over a trip leaves the grid empty
                 (not the welcome panel) until the next trip is there. -->
            <component
                :is="TripView"
                v-if="compact && TripView"
                :viewer="viewer"
                :cursor="cursor"
                :panel="Panel"
                :editing="editing"
                :keep="keep"
                :tiles-url="tilesUrl"
                :satellite-enabled="satelliteEnabled"
                :export-open="exportOpen"
                @close="exportOpen = false"
            />
            <p v-if="dropShown" ref="drop" class="drop-overlay comes" :inert="dropLeaves" aria-hidden="true">
                <AppIcon name="file-up" :size="38" />{{ t('gpx.open.zone_dragging') }}
            </p>
        </main>

        <footer class="studio-foot wrap">
            <UpdateNotice :offline="offline" :trip-open="state.status === 'ready' || state.status === 'loading'" />
        </footer>
    </div>
</template>
