<script setup vapor lang="ts">
// The map screen, laid out as `docs/map-screen.md` ("The layout") says. A fixed grid of the navbar, the bar, the terrain and
// the finder: under the map on a phone, beside it from 744 px. The bar holds the three actions, or the walk that is being
// recorded. It is ONE element, right after the navbar in the document so that Tab meets the main actions early; the stylesheet
// docks it under the map on a phone and puts it in the navbar from 744 px. The map fills the terrain and two small groups stand
// on it: the tools at the top right, and one line at the foot with the scale at the left and the credits at the right, under the
// notes and the toast. The review and the placing of a zone have a pane there too (`has-pane`). While a route is followed the bar
// has two halves, the route and the walk, each with a sheet (`FollowPair.vue`, R27), and a phone has no navbar (`bare`): the map
// is what the screen is for. The state lives in the controller (`record/controller.ts`) and, for what is the screen's alone (full
// screen, the menus, the toast), in `screen.ts`; the parts are components of their own.
//
// Full screen (R38) takes nothing away: every part but the tools and the credits slides out, is `inert`, and comes back as it
// was. How the screen moves from one layout to the next, and the map gets its new size once, is `stage.ts`.
//
// What is the screen's own work, because no pane owns it:
//   * Escape (R38), one step for each press: a dialog or the settings close themselves (and the review's menu, which is its
//     own); else the layers panel, else the sheet of the followed route or the walk, else the friend or forecast panel (no dialog
//     of its own, so wherever the focus is), else full screen, else what full screen hid: a zone being placed, the
//     review (the trimmer first), then the finder;
//   * the finder, a friend's details and the forecast share the room below the map on a phone;
//   * the address `/kart#find`, which opens the finder (links from before the landing page had one button), and
//     `/kart#walk={code}`, which follows the trip a share code reads ("Walk the same trip" on `/t/{code}`);
//   * the page's clock, once a second while a walk exists, for the numbers and the pause reminder (`ctl.tick`);
//   * the question before a link would leave the page while a walk is kept (R34), and the browser's own while one is recorded;
//   * the toast for a saved walk.
import { router } from '@inertiajs/vue3';
import { computed, nextTick, onBeforeUnmount, onMounted, shallowRef, useTemplateRef, watch, type Component } from 'vue';
import { accountGeneration } from '../../account';
import { useI18n, type LanguageLink } from '../../i18n';
import { viewReset } from '../../map/forget-view';
import { createMapView, type MapCamera } from '../../map/view';
import { encodeRouteId, readView, writeView, type MapViewLink } from '../../map/view-link';
import { overlayOf, rememberView, type RememberedView } from '../../map/view-memory';
import { createViewWriter } from '../../map/view-writer';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { SATELLITE_KEY, satelliteAccess, visibleLayer } from '../../record/satellite';
import AppToast from '../ui/AppToast.vue';
import SaidLine from '../ui/SaidLine.vue';
import FinishDialog from './FinishDialog.vue';
import FollowPair from './FollowPair.vue';
import FriendsHost from './FriendsHost.vue';
import LeaveDialog from './LeaveDialog.vue';
import LiveFriendHost from './LiveFriendHost.vue';
import MapAbout from './MapAbout.vue';
import MapCanvas from './MapCanvas.vue';
import MapController from './MapController.vue';
import MapCredits from './MapCredits.vue';
import MapDialogs from './MapDialogs.vue';
import MapDock from './MapDock.vue';
import { routeSelection } from '../../routes/selection';
import MapFinder from './MapFinder.vue';
import MapHeader from './MapHeader.vue';
import MapMenu from './MapMenu.vue';
import MapNotes from './MapNotes.vue';
import MapReminder from './MapReminder.vue';
import MapTools from './MapTools.vue';
import RadarHost from './RadarHost.vue';
import ReviewCard from './ReviewCard.vue';
import ReviewController from './ReviewController.vue';
import RouteSheet from './RouteSheet.vue';
import {
    closeWeather,
    createScreenUi,
    focusTestId,
    followNews,
    useMedia,
    useNow,
    type Leaving,
    type Sharing,
} from './screen';
import SettingsPanel from './SettingsPanel.vue';
import { useStage } from './stage';
import WalkSheet from './WalkSheet.vue';
import WarningsHost from './WarningsHost.vue';
import WeatherHost from './WeatherHost.vue';
import ZonePlacing from './ZonePlacing.vue';

const props = defineProps<{
    ctl: Controller;
    /** A bare address may return to this tab's view after local walk recovery. */
    returnView?: RememberedView | null;
    languages: LanguageLink[];
    tilesUrl: string;
    storage: 'device' | 'memory';
    /** The site has the weather switched on (`YR_ENABLED`); without it nothing of it is fetched or asked. */
    weather?: boolean;
    /** The site has the danger warnings switched on (`WARNINGS_ENABLED`); without it nothing of them is offered or asked. */
    warnings?: boolean;
    /** The site has the precipitation radar (`RADAR_ENABLED`); without it nothing of it is offered or asked. */
    radar?: boolean;
    /** Satellite needs both operator approval and this browser's permission. */
    satelliteEnabled?: boolean;
}>();

const { t } = useI18n();
const root = useTemplateRef<HTMLElement>('root');
/** What the controls ask of the map without importing it (the middle of the map, zoom, fit). */
const view = createMapView();
const friendPanel = shallowRef<Component>();
const ui = createScreenUi();
// Replacing the region drops even a private message that has already begun to fade out.
const toastScope = shallowRef(0);
// The site's switches, the same for everyone who is served this page.
ui.warnings = !!props.warnings;
ui.radar = !!props.radar;
const state = props.ctl.state;
state.satelliteAccess = satelliteAccess(!!props.satelliteEnabled);

/** A revocation in another tab applies here too. A grant takes effect only on the page making it. */
function onPermissionChange(event: StorageEvent) {
    if (
        (event.key === null || event.key === SATELLITE_KEY) &&
        event.newValue !== 'yes' &&
        state.satelliteAccess === 'allowed'
    )
        state.satelliteAccess = 'off';
}

const cameraOf = (link: MapViewLink): MapCamera => ({
    zoom: link.zoom,
    lat: link.lat,
    lon: link.lon,
    bearing: link.bearing,
    pitch: link.pitch,
    mode: link.mode,
});

/** The layers on screen come from the link where it still applies, otherwise from the latest settings. */
const shownLayer = () => visibleLayer(state);
const shownDetails = () => ({
    contours: state.viewOverlay.contours ?? state.settings.contours,
    huts: state.viewOverlay.huts ?? state.settings.huts,
    peaks: state.viewOverlay.peaks ?? state.settings.peaks,
});

// Read the initial fragment before `MapCanvas` mounts so the map starts on the link's camera, layer and details
// with no jump from the default start view. When the link selects a public route (`r=`) or opens the finder (`find`),
// open the finder before the first render too so the map is laid out in the remaining terrain before its camera is set.
let linkRouteSeq = 0;
const writer = createViewWriter();
const initialFragment = readView(location.hash);
const restored =
    !location.hash && !location.search && state.recorder.phase === 'idle' && !props.ctl.trips.state.follow
        ? props.returnView
        : null;
if (restored) {
    props.ctl.setViewOverlay(restored.overlay);
    initialFragment.view = { ...restored.view, layer: shownLayer(), details: shownDetails() };
    writer.write(writeView(initialFragment.view));
} else if (initialFragment.view) {
    props.ctl.setViewOverlay(overlayOf(initialFragment.view));
}
// Publication mail has only an id. A shared camera, walk or finder link takes precedence.
// Consume the query so reopening or sharing another view cannot resurrect the mailed route.
const address = new URL(location.href);
const requested = address.searchParams.getAll('r');
const mailed =
    !initialFragment.view &&
    !initialFragment.find &&
    !initialFragment.walk &&
    requested.length === 1 &&
    encodeRouteId(requested[0]!)
        ? requested[0]!.toLowerCase()
        : null;
if (requested.length) {
    address.searchParams.delete('r');
    history.replaceState(history.state, '', address.pathname + address.search + address.hash);
}
const initialRoute = initialFragment.view?.route ?? mailed;
const initialCamera = initialFragment.view ? cameraOf(initialFragment.view) : null;
if ((initialRoute || initialFragment.find) && state.recorder.phase === 'idle') {
    props.ctl.openPanel('finder');
    if (initialRoute) {
        ui.linkRoute = { id: initialRoute, seq: ++linkRouteSeq, frame: !!mailed };
        ui.previewRoute = initialRoute;
    }
}

let linkedView = initialFragment.view;
let generation = accountGeneration();
let reset = viewReset;
/** Only a camera-less mail link needs a new view URL at startup. */
let touched = !!ui.linkRoute?.frame;
/** Non-zero while `onHashChange` applies a pasted link, so its synchronous camera/overlay updates do not overwrite it. */
let applyingHash = 0;

/**
 * Selected public route or outing UUID for the view link (`r=`): the public preview on show, else the public outing
 * or route being followed. Private trips (`source === 'trip'`) and share links (`source === 'link'`) never enter.
 */
const selectedRoute = (): string | null => ui.previewRoute ?? followedRoute();
/** The public outing or route that is followed, by its own id. */
const followedRoute = (): string | null => {
    const follow = props.ctl.trips.state.follow;
    if (follow?.source !== 'outing') return null;
    const id = follow.outing?.id ?? follow.uuid;
    // A followed part of a multi-section route is keyed as `<uuid>#<part>`: carry its route UUID in the link.
    const hash = id.indexOf('#');
    return hash >= 0 ? id.slice(0, hash) : id;
};

/** Use the link's camera if account settings arrive while the map is still starting. */
function currentView() {
    const camera = view.camera() ?? linkedView;
    if (!camera) return null;
    return {
        ...camera,
        layer: shownLayer(),
        details: shownDetails(),
        route: selectedRoute(),
    };
}

function currentViewHash(): string | null {
    const current = currentView();
    return current && writeView(current);
}

// Read the camera itself, even if the final move has not settled or its address is still queued.
function saveView() {
    if (leftPage || reset !== viewReset || generation !== accountGeneration()) return;
    const { follow, review } = props.ctl.trips.state;
    if (state.recorder.phase !== 'idle' || review || (follow && follow.source !== 'outing')) return;
    const last = touched && !applyingHash ? currentView() : linkedView;
    if (last) rememberView(last, state.viewOverlay);
}

/**
 * Shares or copies the full URL of the current map view, with no server request. On a touch device with Web Share
 * support, opens the native share sheet (dismissing it is silent); otherwise copies to the clipboard and announces the
 * outcome in the map toast.
 */
async function shareView() {
    const hash = currentViewHash();
    if (!hash) return;
    const url = location.origin + location.pathname + location.search + hash;
    if (matchMedia('(pointer: coarse)').matches && typeof navigator.share === 'function') {
        try {
            await navigator.share({ url });
            return;
        } catch (error) {
            if ((error as { name?: string } | null)?.name === 'AbortError') return;
        }
    }
    try {
        await navigator.clipboard.writeText(url);
        ui.say(t('map.tools.share_copied'), undefined, { stays: true });
    } catch {
        ui.say(t('map.tools.share_failed'), undefined, { stays: true, wrong: true });
    }
}

/** Schedules writing the current view to the URL fragment once the user has interacted with the map. */
function writeCurrentView() {
    if (applyingHash > 0 || !touched) return;
    const hash = currentViewHash();
    if (hash) writer.write(hash);
}

function onMapInteract() {
    touched = true;
    reset = viewReset;
    generation = accountGeneration();
}

function onMapSettled() {
    writeCurrentView();
}

watch(
    () => [shownLayer(), shownDetails(), state.account] as const,
    ([layer, details, account], [prevLayer, prevDetails, prevAccount]) => {
        if (applyingHash > 0) return;
        // Account discovery can update a restored address, but must never give an untouched start view a hash.
        if (account !== prevAccount && !restored) return;
        const changed =
            layer !== prevLayer ||
            details.contours !== prevDetails.contours ||
            details.huts !== prevDetails.huts ||
            details.peaks !== prevDetails.peaks;
        if (!changed) return;
        touched = true;
        writeCurrentView();
    },
);

watch(
    () => view.mode,
    () => writeCurrentView(),
);

watch(selectedRoute, (route, before) => {
    if (applyingHash > 0 || route === before) return;
    // Opening a link's own route preview does not count as user interaction until the person changes something.
    if (!touched && route !== null && route === ui.linkRoute?.id) return;
    touched = true;
    writeCurrentView();
});

// If `ctl.init()` recovers an active recording after `initialFragment.view.route` opened the finder, close it
// cleanly without touching the recording.
watch(
    () => [state.ready, state.recorder.phase !== 'idle'] as const,
    ([ready, activeWalk]) => {
        if (!ready || !activeWalk || (!ui.linkRoute && !ui.previewRoute)) return;
        ui.linkRoute = null;
        ui.previewRoute = null;
        if (state.panel === 'finder') props.ctl.openPanel('none');
    },
);

watch(
    () => state.locate,
    (locate, before) => {
        if (locate === 'follow' && before !== 'follow') {
            touched = true;
            writeCurrentView();
        }
    },
);

// Flush any pending throttled write synchronously before `MapMenu` reads `location.hash` for its language links.
watch(
    () => ui.menuOpen,
    (open) => {
        if (open) writer.flush();
    },
    { flush: 'sync' },
);

// The share sheet is the page's to bring (`Map.vue` renders `ShareHost`, which fetches the sheet and its texts when asked); the
// screen says, in the toast, each time the page could not.
watch(
    () => state.sharing.failures,
    () => ui.say(t('map.trips.share_failed'), undefined, { wrong: true }),
);
// The note that says how to allow it may have stood on the map all the while: a press it stops is answered too.
watch(
    () => state.refusals,
    () => {
        const text = t('map.note.no_permission');
        // Pressed again while it stands: said again, and not twice on the screen.
        ui.toasts.dismiss((toast) => toast.text === text);
        ui.say(text, undefined, { wrong: true });
    },
);
// The bar goes with the route of a link that was withdrawn or ran out, so something must say why.
watch(
    () => props.ctl.trips.state.linksEnded,
    () => ui.say(t('map.follow.failed'), undefined, { wrong: true }),
);

// Losing the viewer can also stop a walk and close the finder in this render. The panel owns the focus return.
let returningToMenu = false;
function retireFriends() {
    const visible = ui.friendsOpen && !ui.fullscreen;
    ui.friendsOpen = null;
    ui.friendDraft = undefined;
    if (!visible) return;
    returningToMenu = true;
    focusTestId('map-menu');
    void nextTick(() => (returningToMenu = false));
}
watch(
    () => state.account,
    () => {
        ui.toasts.dismiss((message) => !message.stays);
        toastScope.value++;
        if (ui.leaving?.kind === 'logout') {
            ui.leaving = null;
            ui.returnTo = null;
            focusTestId('map-menu');
        }
        retireFriends();
    },
);
// After the watcher above (`post`): an outing ends with the account, and a change of account clears the toast. A change often
// comes in two steps, from an account to one that is not known yet and on, so these words stay through the next one too.
watch(
    () => props.ctl.trips.state.followLost,
    () => ui.say(t('map.follow.lost'), undefined, { stays: true }),
    { flush: 'post' },
);

// A friend's route that the page takes away goes with its bar, so something must say why, in words that say nothing of
// what the friend did. It often happens while the phone is locked: the words wait until the page is before the person, and
// are for the sign-in the route was taken from alone.
let unsaid: string | null = null;
// On `pagehide` the page is still "visible" though it is being left, so the words wait for `pageshow` then.
let leftPage = false;
function sayRouteEnded() {
    if (unsaid === null || leftPage || document.visibilityState === 'hidden') return;
    // Signed out, or someone else, since: there is nobody to say it to. Only unconfirmed for now: it waits.
    const gone = props.ctl.signIn() !== unsaid;
    if (!gone && state.account.kind !== 'account') return;
    unsaid = null;
    if (!gone) ui.say(t('map.follow.ended'), undefined, { stays: true });
}
function pageLeft() {
    saveView();
    leftPage = true;
}
function pageShown(event: PageTransitionEvent) {
    // A frozen page may have missed another tab's withdrawal.
    if (event.persisted && state.satelliteAccess === 'allowed')
        state.satelliteAccess = satelliteAccess(!!props.satelliteEnabled);
    leftPage = false;
    sayRouteEnded();
}
watch(
    () => props.ctl.trips.state.followHidden,
    (waiting) => {
        unsaid = waiting ? props.ctl.signIn() : null;
        sayRouteEnded();
    },
    { flush: 'post' },
);
watch(() => state.account.kind, sayRouteEnded, { flush: 'post' });

const walking = computed(() => state.recorder.phase !== 'idle');
function closeFriends() {
    ui.friendsOpen = false;
    ui.friendDraft = undefined;
    const opener = ui.friendsOpener;
    const available =
        opener === 'route-more'
            ? state.panel === 'finder' && document.querySelector('[data-testid="route-more"]')
            : opener === 'map-live-share' && walking.value && document.querySelector('[data-testid="map-live-share"]');
    focusTestId(available ? opener : bare.value ? 'map-menu' : 'map-friends');
}
function openLive() {
    if (!state.live) {
        window.dispatchEvent(new Event('turlink:check-updates'));
        return;
    }
    ui.fullscreen = false;
    ui.friendsOpener = 'map-live-share';
    ui.friendsOpen = true;
    if (state.live.waitingForUpload) void state.live.prepareWalk();
}
const now = useNow(() => walking.value);
const recovered = computed(() => {
    const walk = state.recorder.trip;
    if (state.live || state.account.kind !== 'account' || !walk || walk.owner !== state.account.owner) return;
    const permit = (state.trips.find((trip) => trip.uuid === walk.uuid && trip.owner === walk.owner) ?? walk)
        .publication;
    // The controller alone can prove that a durable Stop has elapsed.
    return props.ctl.withdrawals.stopping || (permit && (!permit.stopping || permit.preparing));
});
const placing = computed(() => state.placing !== null);
const finding = computed(() => state.panel === 'finder' && !ui.fullscreen);
/** A trip is open in the review (R41), in place of the bar. */
const reviewing = computed(() => props.ctl.trips.state.review !== null);
/** A low phone moves Find into the header. The forecast and the two halves of a followed route keep phone sheets. */
const phone = useMedia('(max-width: 743.98px)');
const docked = useMedia('(max-width: 743.98px) and (min-height: 511px), (max-width: 599.98px)');
const routes = routeSelection(props.ctl).state;
const beside = useMedia('(min-width: 1112px) and (min-height: 511px)');
const lowColumn = useMedia('(min-width: 600px) and (max-height: 510px)');
const hasList = computed(() => routes.list && (routes.step === 'list' || beside.value));
const divided = computed(
    () =>
        finding.value &&
        ((hasList.value && (!docked.value || routes.level !== 'small')) ||
            (routes.step === 'open' && (docked.value || lowColumn.value))),
);
const following = computed(() => props.ctl.trips.state.follow !== null);
/** The bar is the route and the walk (R27). Not in the review, nor while a zone is placed. */
const paired = computed(() => following.value && !reviewing.value && !placing.value);
/** On a phone the map has the navbar's place too while a route is followed. */
const bare = computed(() => phone.value && paired.value);
// Keep a keyboard user on the map when the focused request expires or is withdrawn.
watch(
    () => ui.toasts.messages,
    (messages) => {
        const focused = (document.activeElement as HTMLElement | null)?.dataset;
        if (ui.friendsOpen || focused?.testid !== 'friend-request-toast') return;
        if (messages.some((message) => message.id === Number(focused.row))) return;
        const menu = bare.value || state.account.kind !== 'account';
        focusTestId(ui.fullscreen ? 'map-fullscreen' : menu ? 'map-menu' : 'map-friends');
    },
);
const canStopSharing = computed(
    () => !!recovered.value || state.live?.state.sharing || state.live?.state.working || state.live?.state.stopping,
);
watch(
    canStopSharing,
    (visible) => {
        if (!visible && walking.value && (document.activeElement as HTMLElement)?.dataset.testid === 'map-live-stop')
            focusTestId(state.live ? 'map-live-share' : state.liveUnavailable ? 'map-live-model-retry' : 'map-finish');
    },
    { flush: 'sync' },
);
const liveLabel = computed(() => {
    const live = state.live?.state;
    if (recovered.value) return props.ctl.withdrawals.stopping ? t('map.live.stopping') : t('map.live.unverified');
    if (live?.stopping) return t('map.live.stopping');
    if (!live?.sharing) return t('map.live.share');
    return live.offline || !live.owner?.active ? t('map.live.unverified') : t('map.live.sharing');
});
/** The recording bar and, while following, the walk's sheet use the same account-only action. */
const share = computed((): Sharing | null => {
    if (!walking.value || state.account.kind !== 'account' || state.recorder.trip?.owner !== state.account.owner)
        return null;
    const live = !!state.live;
    if (!(live || recovered.value || state.liveUnavailable)) return null;
    return {
        live,
        note: live ? null : recovered.value ? liveLabel.value : t('map.trips.share_failed'),
        open: live ? liveLabel.value : state.liveUnavailable ? t('map.note.tiles_retry') : null,
        stop: !!canStopSharing.value,
    };
});
const liveControls = useTemplateRef<HTMLElement>('liveControls');
const { shown: sharing, leaving: sharingLeaves } = useLeaving(
    () => !ui.fullscreen && !paired.value && (share.value?.note || share.value?.stop) && share.value,
    liveControls,
);
const stopSharing = () => void (state.live ? state.live.stop() : props.ctl.stopRecoveredSharing());
/** What full screen says of the sharing, beside its circle: the walk is shared, may still be, or is about to stop. */
const sharedLive = computed(() => {
    const live = state.live?.state;
    return recovered.value || live?.sharing || live?.stopping ? liveLabel.value : null;
});
const stopNote = useTemplateRef<HTMLElement>('stopNote');
const { shown: stopNoteShown, leaving: stopNoteLeaves } = useLeaving(() => props.ctl.withdrawals.withdrawing, stopNote);
/** What a screen reader hears of the sharing (`MapReminder.vue`), wherever on the screen its words stand. */
const sharingSaid = computed(
    () => share.value?.note ?? sharedLive.value ?? (props.ctl.withdrawals.withdrawing ? t('map.live.stopping') : null),
);

/** A pane stands at the foot of the map: in a low window the credits stand beside it. */
const hasPane = computed(() => !ui.fullscreen && (reviewing.value || placing.value));
/** Full screen slides the bar out; it comes in for whoever asked to be told and has left the route (R38). */
const called = computed(() => ui.fullscreen && paired.value && followNews(props.ctl).called);
const acting = computed(() => !walking.value && !placing.value && !reviewing.value);
/** Friends and the forecast share the space below the map on a phone. */
const selectedFriend = () => state.live?.profile;
const sheet = computed(() => phone.value && (ui.weatherOpen || !!selectedFriend()));
/** The half of the bar whose sheet is open. It stands over the bar on a phone, under the navbar from 744 px. */
const half = computed(() => {
    if (!paired.value || ui.fullscreen || (ui.pair === 'walk' && !walking.value)) return null;
    return ui.pair;
});
/** A phone on its side. */
const low = useMedia('(max-height: 510px)');
/** No room for two panes at all: a small phone with its keyboard open, and a laptop's window at 400 %. */
const cramped = useMedia('(max-width: 479.98px) and (max-height: 510px), (max-height: 300px)');
/**
 * A wide map has the profile and actions in the card, and so has a cramped one: one column that scrolls, where two panes would
 * lie over each other. The trimmer always has the width of the foot.
 */
const joinedReview = computed(() => (!docked.value && !low.value) || cramped.value);
/** The radar's strip is one row where something else needs the room (R54). */
const tight = computed(() => walking.value || following.value || ui.fullscreen || low.value);
/** The layers panel reaches the radar's strip on a map this wide, alone and with the finder beside it. */
const narrow = useMedia('(max-width: 820px)');
const besideFinder = useMedia('(max-width: 1212px)');
/** What is open needs the strip's place, so the strip is away. The radar stays on, and the credits name MET Norway (R54). */
const covered = computed(() => {
    if (phone.value) return finding.value || sheet.value || !!half.value || ui.layersOpen;
    if (ui.layersOpen && (low.value || narrow.value || (finding.value && besideFinder.value))) return true;
    return low.value && !!half.value;
});
// Give a newly enabled radar room for its controls. A forecast opened later can still take their place.
watch(
    () => ui.radarOn,
    (on) => {
        if (on && ui.weatherOpen && covered.value) closeWeather(ui);
    },
);
/** On a phone the finder and the forecast take the actions' place. A walk and a followed route keep theirs, under them. */
const hasBar = computed(
    () => walking.value || paired.value || (acting.value && !(docked.value && divided.value) && !sheet.value),
);
useStage(
    root,
    view,
    () => ui.fullscreen,
    () => [
        divided.value || half.value === 'details',
        routes.level,
        routes.full,
        routes.step,
        sheet.value,
        hasPane.value,
        hasBar.value,
        bare.value,
        called.value,
        phone.value && half.value,
    ],
    () => routes.step === 'open' || !!ui.previewRoute || !!selectedFriend() || half.value === 'details',
);
// The one opened last stays. At once (`sync`), so that the screen changes its layout once.
watch(
    () => ui.weatherOpen,
    (open) => open && phone.value && state.panel === 'finder' && props.ctl.openPanel('none'),
    { flush: 'sync' },
);
watch(
    () => phone.value && state.panel === 'finder',
    (both) => both && closeWeather(ui, false),
);
// So it is with the bar's sheets: the forecast and the finder on a phone, and the forecast's panel, have the same room.
watch(
    () =>
        [ui.weatherOpen, (phone.value || ui.pair === 'details') && state.panel === 'finder', !!selectedFriend()].some(
            Boolean,
        ),
    (other) => other && (ui.pair = null),
    { flush: 'sync' },
);
watch(
    () => ui.pair,
    (open) => {
        if (!open) return;
        closeWeather(ui, false);
        state.live?.dismiss();
        if (phone.value && state.panel === 'finder') props.ctl.openPanel('none');
    },
    { flush: 'sync' },
);
// A sheet goes with what it is of, and the focus that was in it to the bar.
watch(
    () => [following.value, walking.value] as const,
    ([route, walk]) => {
        if (!route || (ui.pair === 'walk' && !walk)) ui.pair = null;
    },
);
// The next route may have other rows, a route that branches has no ends: the sheet goes with the one it was opened on.
watch(
    () => props.ctl.trips.state.follow?.segments,
    () => (ui.pair === 'route' || ui.pair === 'details') && (ui.pair = null),
    { flush: 'sync' },
);
/** Return to the half of the bar that opened these details, keeping the route and walk active. */
function hideSheet() {
    if (half.value === 'details') {
        ui.pair = 'route';
        return focusTestId('map-follow-name');
    }
    focusTestId(`map-pair-${half.value}`);
    ui.pair = null;
}
/** What can take the focus when the bar's half goes with the route: the walk, the way to routes, else the map. */
const AFTER_STOP = ['[data-testid="map-pause"]', '[data-testid="map-find"]', '.map-canvas canvas', '.map-canvas'];
function stopFollowing() {
    ui.pair = null;
    props.ctl.trips.stopFollow();
    void nextTick(() => {
        for (const selector of AFTER_STOP) {
            const target = document.querySelector<HTMLElement>(selector);
            if (!target || target.closest('[inert]')) continue;
            target.focus({ preventScroll: true });
            if (document.activeElement === target) return;
        }
    });
}
/** Open the full details of the followed route directly from guidance. */
function aboutFollowed() {
    const { source, uuid } = props.ctl.trips.state.follow ?? {};
    ui.pair = null;
    if (source === 'trip') return void props.ctl.trips.openReview(uuid!);
    const id = followedRoute();
    if (!id) return;
    // The finder decides synchronously whether to open a list or a single route.
    ui.linkRoute = { id, seq: ++linkRouteSeq };
    ui.previewRoute = id;
    props.ctl.openPanel('finder');
}
// A tap on a trip's line or marker ends full screen, which would hide the review it opens.
watch(
    () => props.ctl.trips.state.review?.uuid,
    (uuid) => {
        if (uuid) ui.fullscreen = false;
    },
);
// The pause reminder is due by the wall clock (R13), so the controller looks at it with the page's beat.
watch(now, () => props.ctl.tick());

// Focus must not fall to the page when what had it goes: a walk starts from the bar or the review and Pause has it; the walk ends
// (Save, Discard) and the actions are back, so Record has it; the finder is closed, so Find routes has it (it opened the finder).
watch(walking, (now, before) => {
    // The actions come back with a walk that ends, and Record has the focus: on a phone the sheet would stand in their place.
    if (before && !now && phone.value) closeWeather(ui, false);
    if (now && document.activeElement?.closest('.map-bar, .map-review-controller'))
        focusTestId(paired.value ? 'map-pair-walk' : 'map-pause');
});
// A discarded walk is gone a moment before its question, which holds the focus until it has closed.
watch(
    () => walking.value || state.dialog?.kind === 'finish',
    (now, before) => {
        if (before && !now && !returningToMenu && !ui.friendsOpen) focusTestId('map-record');
    },
);
watch(
    () => state.panel,
    (panel, before) => {
        // Under the map the finder takes the bar's place, and the button that opened it goes.
        if (panel === 'finder' && docked.value && (following.value || document.activeElement?.closest('.map-bar')))
            void nextTick(() => document.querySelector<HTMLElement>('.map-finder h2')?.focus());
        // A trip that was opened from it has the bar's place, or the forecast took the finder's: the focus is theirs then.
        if (before === 'finder' && panel === 'none' && acting.value && !returningToMenu && !ui.friendsOpen)
            if (!sheet.value && !selectedFriend()) focusTestId(following.value ? 'map-pair-route' : 'map-find');
    },
);

watch(
    () => state.notes.saved,
    (saved) => {
        if (!saved) return;
        // Written out, not looked up by a built key, so that the key check sees every text used.
        const { name } = saved;
        ui.say(
            props.storage === 'memory'
                ? t('map.note.storage_memory')
                : saved.local
                  ? t('map.record.saved_local', { name })
                  : t('map.record.saved', { name }),
        );
    },
);
watch(
    () => state.notes.discarded,
    (discarded) => {
        if (discarded) ui.say(t('map.finish.discarded'));
    },
);
watch(
    () => state.notes.unmoved,
    (unmoved) => {
        if (unmoved)
            ui.say(unmoved === 'full' ? t('map.adopt.full') : t('map.adopt.failed'), undefined, { wrong: true });
    },
);

/** Something modal is open: it has its own Escape and the screen's steps wait. */
const asking = () =>
    state.dialog !== null ||
    state.panel === 'settings' ||
    ui.menuOpen ||
    ui.friendsOpen ||
    ui.aboutOpen ||
    ui.leaving !== null ||
    // The share sheet is the page's (`ShareHost`), outside this tree, so the controller is what says it is up.
    state.sharing.uuid !== null ||
    // The review's rename and delete questions are dialogs of their own.
    root.value?.querySelector('dialog[open]') != null;

/**
 * Escape (R38): the layers panel, then the bar's sheet, then the friend or forecast panel, then full screen, then what it hid,
 * a zone being placed, the trimmer, the review and the finder; one for each press. In the finder a route that is open, or a
 * list to choose from, is a step of its own, wherever the focus is.
 */
function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || asking()) return;
    if (ui.layersOpen) {
        ui.layersOpen = false;
        document.querySelector<HTMLElement>('[data-testid="map-layers"]')?.focus();
    } else if (half.value) {
        hideSheet();
    } else if (state.live?.state.profile) {
        state.live.dismiss();
    } else if (ui.weatherOpen) {
        // Leave the focus in the finder for the next press.
        const stepping = ui.finderBack && (event.target as Element).closest?.('.map-finder');
        closeWeather(ui, !stepping);
    } else if (ui.fullscreen) {
        ui.fullscreen = false;
        focusTestId('map-layers');
    } else if (state.placing) {
        props.ctl.cancelPlacing();
    } else if (props.ctl.trips.state.review?.trimming) {
        // A cut on its way cannot be taken back: the trimmer stays until the server has answered.
        const { uuid, trimming } = props.ctl.trips.state.review;
        if (trimming !== 'saving') {
            props.ctl.trips.setTrimming();
            focusTestId(`map-trip-menu-${uuid}`);
        }
    } else if (reviewing.value) {
        props.ctl.trips.closeReview();
        focusTestId('map-find');
    } else if (finding.value) {
        if (ui.finderBack) ui.finderBack();
        else props.ctl.openPanel('none');
    } else return;
    event.preventDefault();
}

/** Set when the person chose to leave, so that the browser does not ask a second time. */
let leaving = false;

/** The browser protects a recording and any concealed walk whose forced stop is still committing. */
function beforeUnload(event: BeforeUnloadEvent) {
    if (!state.recorder.stopping && (leaving || state.recorder.phase !== 'recording')) return;
    event.preventDefault();
    event.returnValue = '';
}

/**
 * A link that would leave the page while a walk is recorded or paused asks first (R34). Every link of the page is covered by this
 * one handler, so a new link needs no code. A link to the same page, a new tab, a download and a click
 * with a modifier leave nothing.
 */
function onLinkClick(event: MouseEvent) {
    if (!walking.value || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest?.('a[href]') as HTMLAnchorElement | null;
    // A language choice keeps this recording on the same mounted map.
    if (!link || link.hreflang || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    const to = new URL(link.href, location.href);
    if (to.origin === location.origin && to.pathname === location.pathname && to.search === location.search) return;
    event.preventDefault();
    // Stay brings the focus back to the link, or to the menu button when the link was in the menu (which closes now).
    ui.returnTo = link.closest('[data-testid="map-menu-dialog"]')
        ? document.querySelector<HTMLElement>('[data-testid="map-menu"]')
        : link;
    ui.menuOpen = false;
    ui.leaving = { kind: 'link', address: link.href };
}

/** The person chose to leave: follow the link, or log out, which ends the walk, sends the queue and opens `/kart`. */
async function leave(what: Leaving) {
    // Logout may be blocked or fail. Only a link navigates with a recording still in progress.
    if (what.kind === 'logout') return props.ctl.logout();
    leaving = true;
    location.assign(what.address);
}

/**
 * "Walk the same trip" of a shared page (`/t/{code}`) comes here as `/kart#walk={code}` (or beside a view): the cut
 * route the code reads is followed at once, with no account (the route is `GET /api/shared/{code}`). The fragment never
 * reaches the server. The code is taken out of the address first, in place and through Inertia, which owns the history
 * entry (`pages/Gpx.vue` says why a bare `replaceState` does not hold), so that a reload does not start the route again
 * and the page's address is not passed on.
 */
function walkFromCode(code: string, viewLink: MapViewLink | null) {
    const nextHash = viewLink ? writeView(viewLink) : '';
    router.replace({ url: location.pathname + location.search + nextHash, preserveScroll: true, preserveState: true });
    void props.ctl.trips.startFollowShared(code).then((followed) => {
        if (followed === false) ui.say(t('map.follow.failed'), undefined, { wrong: true });
    });
}

let hashTurn = 0;
let cancelHashApply: (() => void) | null = null;

/**
 * Applies a pasted or changed fragment without reloading the page or touching any recording in progress. The browser tells
 * of the change a moment after it: the map may have written its own view over the link by then, so the event's address is read.
 */
function onHashChange({ newURL }: HashChangeEvent) {
    const parsed = readView(newURL ? new URL(newURL).hash : location.hash);
    // A person can paste a finder link over an existing card, even one opened without the list.
    if (!walking.value && parsed.find && !parsed.view?.route) {
        ui.fullscreen = false;
        ui.linkRoute = null;
        ui.previewRoute = null;
        routeSelection(props.ctl).find();
    }
    if (parsed.view) {
        linkedView = parsed.view;
        cancelHashApply?.();
        writer.cancel();
        const mine = ++hashTurn;
        const nextCamera = cameraOf(parsed.view);
        const wasFinding = finding.value;
        applyingHash++;
        props.ctl.setViewOverlay(overlayOf(parsed.view));
        props.ctl.releaseFollow();
        if (!walking.value && (parsed.view.route || parsed.find)) {
            ui.fullscreen = false;
            props.ctl.openPanel('finder');
        }
        if (parsed.view.route && !walking.value) {
            ui.linkRoute = { id: parsed.view.route, seq: ++linkRouteSeq };
            ui.previewRoute = parsed.view.route;
        } else if (parsed.view.route === null) {
            // Clear even a card still waiting for its preview, but never the next press on the map.
            ui.linkRoute = state.panel === 'finder' ? { id: null, seq: ++linkRouteSeq } : null;
            ui.previewRoute = null;
        }
        const finish = () => {
            cancelHashApply = null;
            view.setCamera(nextCamera);
            void nextTick(() => {
                applyingHash--;
            });
        };
        if ((!wasFinding && finding.value) || view.staging) {
            // Wait for `useStage` to lay out and resize the map beside/above the finder before applying the camera,
            // so the link's centre lands in the middle of the remaining map area.
            let stopWatch: (() => void) | null = null;
            let active = true;
            cancelHashApply = () => {
                if (!active) return;
                active = false;
                stopWatch?.();
                stopWatch = null;
                cancelHashApply = null;
                applyingHash--;
            };
            void nextTick(() => {
                if (!active || mine !== hashTurn) return;
                if (!view.staging) {
                    active = false;
                    finish();
                    return;
                }
                stopWatch = watch(
                    () => view.staging,
                    (staging) => {
                        if (staging || !active || mine !== hashTurn) return;
                        active = false;
                        stopWatch?.();
                        stopWatch = null;
                        finish();
                    },
                );
            });
        } else {
            finish();
        }
    }
    if (!walking.value) {
        if (!parsed.view && parsed.find) props.ctl.openPanel('finder');
        if (parsed.walk) walkFromCode(parsed.walk, parsed.view);
    }
}

onMounted(() => {
    if (initialFragment.walk) walkFromCode(initialFragment.walk, initialFragment.view);
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('storage', onPermissionChange);
    document.addEventListener('visibilitychange', sayRouteEnded);
    // In the capture phase: before `Map.vue`'s own `pagehide` takes the route away, which the watcher answers at once.
    window.addEventListener('pagehide', pageLeft, true);
    window.addEventListener('pageshow', pageShown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', beforeUnload);
    // In the capture phase, before any link's own handler; a template listener (`@click.capture`) is not honoured by Vapor.
    root.value?.addEventListener('click', onLinkClick, true);
});
onBeforeUnmount(() => {
    saveView();
    cancelHashApply?.();
    writer.dispose();
    window.removeEventListener('hashchange', onHashChange);
    window.removeEventListener('storage', onPermissionChange);
    document.removeEventListener('visibilitychange', sayRouteEnded);
    window.removeEventListener('pagehide', pageLeft, true);
    window.removeEventListener('pageshow', pageShown);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', beforeUnload);
    root.value?.removeEventListener('click', onLinkClick, true);
});
</script>

<template>
    <main
        ref="root"
        class="map-screen"
        :class="{
            immersive: ui.fullscreen,
            finding: divided || half === 'details',
            forecasting: sheet,
            'has-pane': hasPane,
            'no-bar': !hasBar,
            paired,
            bare,
            called,
            sheeted: half !== null,
        }"
        :data-routes="finding ? routes.step : undefined"
        :data-height="routes.step === 'open' ? (routes.full ? 'full' : 'half') : routes.level"
        data-testid="map-screen"
        :data-walk="state.recorder.phase"
    >
        <h1 class="sr-only">{{ t('map.title') }}</h1>
        <MapHeader :ctl="ctl" :ui="ui" :reviewing="reviewing" :bare="bare" :languages="languages" />
        <div class="map-bar" :inert="(ui.fullscreen && !called) || !hasBar" data-content>
            <!-- Docked, the bar goes with the actions in it; in the navbar they go alone. -->
            <MapDock :ctl="ctl" :on="!following && (acting || (docked && !walking))" />
            <MapController :ctl="ctl" :now="now" :on="!following" :sharing="share" @share="openLive" />
            <!-- The route and the walk: Record trip is there until there is one. -->
            <FollowPair
                :ctl="ctl"
                :ui="ui"
                :view="view"
                :on="following && (walking || acting || docked)"
                :now="now"
                :shared="sharedLive"
            />
        </div>
        <RouteSheet
            :ctl="ctl"
            :ui="ui"
            :view="view"
            :open="half === 'route' || half === 'details'"
            @about="aboutFollowed"
            @hide="hideSheet"
            @stop="stopFollowing"
        />
        <WalkSheet
            :ctl="ctl"
            :open="half === 'walk'"
            :now="now"
            :sharing="share"
            @share="openLive"
            @unshare="stopSharing"
        />
        <AppToast :key="toastScope" class="map-toast-region" :messages="ui.toasts.messages" />
        <MapReminder :ctl="ctl" :ui="ui" :live="sharedLive" :said="sharingSaid" />
        <!-- On the map but not in the terrain: the phone's sheet has a row of the screen's grid. -->
        <WeatherHost v-if="weather || warnings" :ctl="ctl" :ui="ui" :view="view" :weather="!!weather" />
        <LiveFriendHost
            v-if="state.live && friendPanel"
            :live="state.live"
            :profile="friendPanel"
            :ui="ui"
            :ctl="ctl"
        />
        <div class="map-terrain" data-content>
            <MapAbout :ctl="ctl" :view="view" :finder="acting" />
            <MapCanvas
                :ctl="ctl"
                :tiles-url="tilesUrl"
                :view="view"
                :initial-camera="initialCamera"
                :previewing="!!ui.previewRoute"
                :aiming="half === 'route' && !!ctl.trips.state.follow?.way"
                @interact="onMapInteract"
                @settled="onMapSettled"
                @friend-panel="friendPanel = $event"
            />
            <!-- Before everything else on the map: Shift and Tab from its bar is the map, which the arrow keys move. -->
            <ZonePlacing :ctl="ctl" :ui="ui" :view="view" />
            <ReviewCard :ctl="ctl" :ui="ui">
                <ReviewController v-if="joinedReview" :ctl="ctl" :ui="ui" :view="view" place="card" />
            </ReviewCard>
            <MapTools :ctl="ctl" :ui="ui" :view="view" :reviewing="reviewing" :bare="bare" @share="shareView" />
            <div class="map-foot">
                <MapNotes :ctl="ctl" :ui="ui" :storage="storage" :view="view" :paired="paired" />
                <WarningsHost v-if="warnings" :ctl="ctl" :ui="ui" :view="view" :weather="!!weather" />
                <p
                    v-if="stopNoteShown"
                    ref="stopNote"
                    class="map-note comes from-below"
                    :inert="stopNoteLeaves"
                    data-testid="live-withdrawing"
                >
                    {{ t('map.live.stopping') }}
                </p>
                <div
                    v-if="sharing"
                    ref="liveControls"
                    class="row map-live-controls comes from-below"
                    :inert="sharingLeaves"
                    data-testid="map-live-controls"
                >
                    <SaidLine :text="sharing.note ?? sharedLive" class="map-note" />
                    <button
                        v-if="sharing.stop"
                        type="button"
                        class="btn danger comes"
                        data-testid="map-live-stop"
                        @click="stopSharing"
                    >
                        {{ t('map.live.stop') }}
                    </button>
                </div>
                <RadarHost
                    v-if="radar"
                    :ctl="ctl"
                    :ui="ui"
                    :view="view"
                    :away="reviewing || placing"
                    :compact="tight"
                    :covered="covered"
                />
                <ReviewController :ctl="ctl" :ui="ui" :view="view" :place="joinedReview ? 'trim' : 'foot'" />
                <MapCredits :ctl="ctl" :ui="ui" :view="view" :pane="hasPane" />
            </div>
        </div>
        <MapFinder :ctl="ctl" :ui="ui" :view="view" />
        <FriendsHost
            v-if="ui.friendsOpen !== null && state.account.kind === 'account'"
            :open="ui.friendsOpen && !ui.fullscreen"
            :ctl="ctl"
            :viewer-id="state.account.me.user.id"
            :friend-draft="ui.friendDraft"
            :focus-requests="ui.friendsOpener === 'friend-request-toast'"
            @accepted="ui.say($event, 'friend-accepted-toast', { icon: 'check' })"
            @stale="retireFriends"
            @retry-live="openLive"
            @close="closeFriends"
        />
        <MapMenu :ctl="ctl" :ui="ui" :languages="languages" :friends="bare" />
        <SettingsPanel :ctl="ctl" :languages="languages" />
        <MapDialogs :ctl="ctl" />
        <FinishDialog :ctl="ctl" :now="now" />
        <LeaveDialog :ui="ui" @leave="leave" />
    </main>
</template>
