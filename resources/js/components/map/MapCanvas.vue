<script setup vapor lang="ts">
// The map itself, `map-canvas`: a host element that the live map (kart3d's viewer over MapLibre, a chunk of its own:
// `map/live.ts`) is started in once the page is up, so the first paint and the controls never wait for it. This component is the
// only place the page's state and the map meet: the layer, the position and follow, the walk's line, My tracks and the hidden
// zones flow from the controller into the map, and a pan, a rotate or a pinch flows back as "follow ends". The controls' asks
// (zoom, fit, 3D, "Try again") go the other way through the `MapView` handle, which this component fills in once the map is up.
//
// A failure to start the map (no WebGL, a chunk or a style that would not load) is a sentence in the host's place and nothing
// else: the record button, the numbers and the finder still work without a picture. What was lost on the way is asked for again,
// by itself (`map/retry.ts`) and with "Try again".
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRaw, useTemplateRef, watch, type Component } from 'vue';
import { localPreview } from '../../mark/access';
import { holdFocus } from '../../focus';
import { icons } from '../../icons';
import { useI18n, withMessages } from '../../i18n';
import type { LiveMap } from '../../map/live';
import { createRetry, inTime } from '../../map/retry';
import { resetMapView, type MapCamera, type MapView } from '../../map/view';
import type { Controller } from '../../record/controller';
import { visibleLayer } from '../../record/satellite';
import { listDistanceText } from '../../record/format';
import type { Ghost } from '../../trips/api';
import { ghostName } from '../../trips/finder-rows';

import { heatTrails } from '../../trips/heat-trails';
import { pointAt } from '../../trips/play';
import { metresApart } from '../../trips/drawn';
import { routeFinderSource } from './route-finder-source';
import { routeSelection } from '../../routes/selection';
import type { TrailHit } from '../../map/route-layer';

const props = defineProps<{
    ctl: Controller;
    tilesUrl: string;
    view: MapView;
    initialCamera?: MapCamera | null;
    /** A public route is selected, even while its details are collapsed. */
    previewing?: boolean;
    /** The sheet of the route that is followed is open: a press on the route chooses a goal there (R27). */
    aiming?: boolean;
}>();
const emit = defineEmits<{
    interact: [];
    settled: [];
    friendPanel: [panel: Component];
}>();
const i18n = useI18n();
const { t } = i18n;
let unmountPreview: (() => void) | undefined;
const host = useTemplateRef<HTMLElement>('host');
const failed = ref(false);
watch(failed, (now) => (props.view.failed = now));
/** This browser draws no map: there is nothing to try again. */
const unable = ref(false);
let live: Awaited<ReturnType<typeof import('../../map/live').startLiveMap>> | null = null;
let gone = false;

const state = props.ctl.state;
const selection = routeSelection(props.ctl);
let removeRoutes: (() => void) | undefined;
let drawn = false;
let loadingTexts: ReturnType<typeof routeFinderSource.texts> | undefined;
async function routes() {
    if (
        gone ||
        !drawn ||
        removeRoutes ||
        !state.ready ||
        state.recorder.phase !== 'idle' ||
        props.ctl.trips.state.follow
    )
        return;
    const request = routeFinderSource.texts(i18n.path);
    if (request === loadingTexts) return;
    loadingTexts = request;
    try {
        const [{ showRoutes }, texts] = await Promise.all([import('../../routes/on-map'), request]);
        if (gone || !live || loadingTexts !== request) return;
        removeRoutes = showRoutes(
            props.ctl,
            props.view,
            withMessages(i18n, () => texts),
        );
        selection.state.activity = texts['routes.activity.walking']!;
    } catch {
        // A missing optional chunk must not prevent recording. Reconnect or opening the finder tries again.
    } finally {
        if (loadingTexts === request) loadingTexts = undefined;
    }
}
window.addEventListener('online', routes);
watch(
    () => [state.ready, state.recorder.phase, props.ctl.trips.state.follow, i18n.locale] as const,
    (now, before) => {
        if (now[3] !== before[3]) {
            loadingTexts = undefined;
            removeRoutes?.();
            removeRoutes = undefined;
        }
        if (drawn && !removeRoutes) void routes();
    },
);
let pendingCamera: MapCamera | null = props.initialCamera ?? null;
let cameraUpdatedWhileStarting = false;
props.view.setCamera = (camera: MapCamera) => {
    state.live?.cancelCamera();
    if (live) live.setCamera(camera);
    else {
        pendingCamera = camera;
        cameraUpdatedWhileStarting = true;
    }
};
function moved() {
    state.live?.cancelCamera();
    emit('interact');
    window.dispatchEvent(new Event('turlink:move-map'));
}
/** The one try that is on its way: two at once would make two maps in one host. */
let starting: Promise<void> | undefined;
function start() {
    if (live || gone) return Promise.resolve();
    return (starting ??= load().finally(() => (starting = undefined)));
}
const retry = createRetry(startAgain);
async function startAgain() {
    await start();
    // Friends who were waiting for the map have given up on it.
    if (live && !gone && state.live && !removeFriends) void mountFriends();
}
/** The map's own element, which takes the keys: it is what the focus is for once there is a map. */
const canvas = () => host.value?.querySelector<HTMLElement>('canvas');
/** "Try again": the sentence goes while the try is on its way. The focus goes on to the map, or to the button that is back. */
function pressAgain(event: Event) {
    const again = '[data-testid="map-start-again"]';
    void holdFocus(event.target, startAgain(), [canvas, again, () => host.value]);
    failed.value = false;
}
let removeFriends: (() => void) | undefined;
async function mountFriends() {
    removeFriends?.();
    removeFriends = undefined;
    const friends = state.live;
    if (!friends) return;
    await friends.renderer(async (current) => {
        await start();
        if (!current()) return;
        const map = live;
        if (!map || failed.value || gone || state.live !== friends) throw new Error('Map unavailable');
        const { overlay, LiveFriendPanel } = await import('../../map/friends-overlay');
        if (current() && !gone && state.live === friends && live === map) {
            removeFriends?.();
            removeFriends = overlay(map, friends, i18n);
            emit('friendPanel', LiveFriendPanel);
        }
    });
}
watch(() => state.live, mountFriends, { flush: 'sync' });

/**
 * The hidden zones drawn on the map: only while the settings or the placing of a zone is open. A screenshot of the main map, or a
 * glance over a shoulder, must not show where the person's home is; the circle is there to be set, and then it goes.
 */
function shownZones() {
    const open = state.panel === 'settings' || state.placing !== null;
    return open ? state.zones.map(({ lat, lon, radius }) => ({ lat, lon, radius })) : [];
}

/** Keep the saved layer choices intact while a preview or recording has the map. */
const canShowTracks = () => state.recorder.phase === 'idle';
const showsTracks = () => state.settings.tracks && canShowTracks();

/**
 * The owner's finished trips as lines and the footprints at their starts (R41): the device's own, read from its originals
 * (`record/tracks.ts`), and the account's others from the server (`trips/model.ts`), put on the map unless they are not shown.
 */
let tracksAsked = 0;
/** What the map has now: the trips it draws (`tracksKey`), `''` for none, `null` for a map that has not been told. */
let tracksDrawn: string | null = null;
/** The names of the trips the map draws, for the label of the one that is pointed at. */
let trackNames = new Map<string, string>();
async function drawTracks() {
    // Every ask makes an answer still on its way stale, also one that finds nothing to change.
    const asked = ++tracksAsked;
    // Read before the map was up: `showAll` asks again for the map that has started.
    if (!live) return;
    // The round of the upload replaces the list of trips every few seconds; the lines change only with the trips themselves.
    const shown = showsTracks() ? props.ctl.trips.tracksKey() : '';
    // The trip being cut is left out: its own line under the cut would show the cut ends solid.
    const cutting = shown ? (cutOnMap() ?? '') : '';
    const key = shown + cutting;
    if (key === tracksDrawn) return;
    const view = shown === '' ? { lines: [], owners: [], markers: [] } : await props.ctl.trips.tracksView();
    if (asked !== tracksAsked || gone) return;
    tracksDrawn = key;
    trackNames = new Map(view.markers.map((trip) => [trip.uuid, trip.name]));
    const kept = view.owners.flatMap((owner, i) => (owner === cutting ? [] : [i]));
    live.setTracks(
        kept.map((i) => view.lines[i]!),
        kept.map((i) => view.owners[i]!),
    );
    live.setMarkers(view.markers.filter((marker) => marker.uuid !== cutting));
    // Switched on and still none: it is the trips that went.
    if (showsTracks() && view.lines.length === 0) live.cutFades();
}

/** The label of a trip pointed at on the map: its name, and its date and length as its row in the finder says them. */
function trackWords(uuid: string) {
    const walk = heatWalks.value.get(uuid);
    if (walk) return walkWords(walk);
    const name = trackNames.get(uuid);
    const trip =
        state.trips.find((one) => one.uuid === uuid) ?? props.ctl.trips.state.ghosts.find((one) => one.uuid === uuid);
    if (!name || !trip) return null;
    return { name, detail: walkDetail(trip), startedAtMs: trip.startedAtMs, length_m: trip.distanceM ?? undefined };
}
function walkDetail(trip: Pick<Ghost, 'startedAtMs' | 'distanceM'>) {
    const date = i18n.date(trip.startedAtMs, { dateStyle: 'medium' });
    const length = trip.distanceM === null ? '' : listDistanceText(trip.distanceM, i18n.number);
    return length ? `${date} · ${length}` : date;
}

/** The map's tracks are pointed at only when nothing else is being done on the map. */
const tracksPointable = () => canShowTracks() && props.ctl.trips.state.review === null && state.placing === null;

/** A new answer replaces the drawing, hit test and list together. Never retain a revoked cut in the chooser. */
const heatAnswer = computed(() => (state.settings.heat ? props.ctl.trips.state.heat.trails : null));
const trails = computed(() => heatAnswer.value && heatTrails(heatAnswer.value));
const heatShown = trails;
const heatWalks = computed(() => {
    const walks = new Map<string, Ghost>();
    for (const group of heatShown.value?.groups.values() ?? []) {
        for (const walk of group) walks.set(walk.uuid, walk);
    }
    return walks;
});
function walkWords(walk: Ghost) {
    return {
        name: ghostName(walk, props.ctl.trips.state.listed, t),
        shared: walk.shared,
        detail: walkDetail(walk),
        startedAtMs: walk.startedAtMs,
        length_m: walk.distanceM ?? undefined,
    };
}
function walkPage(item: TrailHit, walk?: Ghost) {
    return walk && { ...item, ...walkWords(walk), lines: walk.lines };
}
// Fitting an open route starts another viewport read. Replace a friend's cut even if the UUID is
// unchanged, but leave an open public route alone when a walk disappears.
function refreshWalkPages() {
    const heat = !!heatShown.value?.lines.length;
    const local = !heat && new Set(state.trips.map((walk) => walk.uuid));
    const walks = heat ? heatWalks.value : new Map(props.ctl.trips.state.ghosts.map((walk) => [walk.uuid, walk]));
    selection.refreshWalks((item) => {
        if (!heat && (item.shared || !showsTracks())) return;
        if (local && local.has(item.id)) return item;
        return walkPage(item, walks.get(item.id));
    });
}
// Also covers heat presses while the optional route layer is loading. Observe private data only
// while a walk is among the pages, and forget it immediately on a change of owner or visibility.
watch(
    () => selection.state.hits.some((item) => item.walk),
    (hasWalk, _, cleanup) => {
        if (!hasWalk) return;
        // A list reopened from review carries only the ids of other people's walks.
        if (selection.state.hits.some((item) => item.shared && !item.lines))
            selection.refreshWalks((item) => (item.shared ? walkPage(item, heatWalks.value.get(item.id)) : item));
        const trips = props.ctl.trips.state;
        cleanup(
            watch(
                [
                    () => state.account.owner,
                    () => state.settings.tracks,
                    () => state.settings.heat,
                    () => state.settings.heatFriends,
                    () => state.ready && tracksPointable() && !trips.follow,
                ],
                selection.close,
                { flush: 'sync' },
            ),
        );
        cleanup(
            watch(
                () => (heatShown.value?.lines.length ? heatShown.value : [state.trips, trips.ghosts]),
                refreshWalkPages,
                { flush: 'sync' },
            ),
        );
    },
    { flush: 'sync' },
);
/** The trip whose cut the trimmer has drawn on the map. */
function cutOnMap() {
    const review = props.ctl.trips.state.review;
    return review?.trimming && review.trimming !== 'loading' ? review.uuid : null;
}

/** The trip in review, as the map draws it: its line, and the dot the handle has put on it. */
function drawReview(map: LiveMap | null = live) {
    const review = props.ctl.trips.state.review;
    const trip = review?.status === 'ready' && !cutOnMap() ? review.trip : null;
    map?.setReview(trip ? trip.segments : null, trip ? (pointAt(trip.samples, review!.progress)?.at ?? null) : null);
}

/** What base layer the map shows: a view link's overlay over the saved setting. */
const shownLayer = () => visibleLayer(state);

/** What of the base layer the layers panel shows (R35): a view link's overlay over the saved settings. */
function shownDetails() {
    return {
        contours: state.viewOverlay.contours ?? state.settings.contours,
        huts: state.viewOverlay.huts ?? state.settings.huts,
        peaks: state.viewOverlay.peaks ?? state.settings.peaks,
    };
}

/** Everything the page knows that the map shows, put on a map that has just started. */
function showAll(map: LiveMap, startLayer: ReturnType<typeof shownLayer>) {
    if (shownLayer() !== startLayer) void map.setLayer(shownLayer());
    map.setDetails(shownDetails());
    map.setPosition(state.position ? { ...toRaw(state.position) } : null);
    map.setFollow(state.locate === 'follow');
    map.setLine(toRaw(state.recorder).line);
    map.setZones(shownZones());
    map.setPlacing(state.placing?.radius ?? null, props.view.foot);
    map.setTrackPointing(tracksPointable());
    map.setHeatTrails(heatShown.value);
    drawReview(map);
    drawFollowed(map);
    tracksDrawn = null;
    void drawTracks();
}

/** An end's own mark stands aside for the goal's within this of it. */
const SAME_PLACE_M = 30;
/**
 * The route that is followed: its line, what of it is walked, the names of its ends and of a goal, and the arrows towards that.
 */
function drawFollowed(map: LiveMap | null = live) {
    const { segments = null } = props.ctl.trips.state.follow ?? {};
    map?.setFollowRoute(segments);
    drawWay(map);
}
function drawWay(map: LiveMap | null = live) {
    const follow = props.ctl.trips.state.follow;
    if (!follow) {
        map?.setFollowWalked([], null);
        return map?.setCourse('follow', null);
    }
    const { segments, outing, walked, towards, toGoal } = follow;
    const at: [number, number] | null = toGoal && [toGoal.lon, toGoal.lat];
    map?.setFollowWalked(toRaw(walked), at);
    const ends = (outing?.marks ?? []).filter((mark) => !at || metresApart(mark.at, at) > SAME_PLACE_M);
    // A goal that is one of the ends stands in its place, and the other end then shares no name with it.
    const alone = ends.length === (outing?.marks ?? []).length ? ends : ends.map(({ near: _, ...mark }) => mark);
    const marks = at ? [...alone, { at, text: t('map.follow.goal') }] : ends;
    map?.setCourse('follow', { way: segments, arrows: toRaw(towards), marks, credit: outing?.credit });
}

onMounted(() => {
    void start();
    void mountFriends();
});
async function load() {
    try {
        cameraUpdatedWhileStarting = false;
        const { startLiveMap } = await inTime(import('../../map/live'));
        if (gone) return;
        const startLayer = shownLayer();
        const map = await startLiveMap({
            host: host.value!,
            tilesUrl: props.tilesUrl,
            layer: startLayer,
            satelliteAllowed: () => !gone && shownLayer() === 'satellite',
            details: shownDetails(),
            camera: pendingCamera ?? undefined,
            locale: i18n.locale,
            onUserMove: () => {
                if (
                    selection.state.step === 'list' &&
                    matchMedia('(max-width:743.98px) and (min-height:511px),(max-width:599.98px)').matches
                )
                    selection.state.level = 'small';
                moved();
                props.ctl.releaseFollow();
            },
            onProblem: () => {
                failed.value = unable.value = true;
                state.live?.rendererFailure();
            },
            onView: (view) => Object.assign(props.view, view),
            onMode: (mode) => void (props.view.mode = mode),
            onCredits: (credits, scale) => {
                if (!gone) Object.assign(props.view, { credits, scale });
            },
            onSettled: ({ at, ...view }) => {
                props.view.at = at;
                props.view.box = view;
                props.ctl.trips.viewSettled(view);
                emit('settled');
            },
            onRest: (about) => (props.view.about = about),
            onMarker: (uuid) => void props.ctl.trips.openReview(uuid),
            onReviewOutside: () => {
                const trips = props.ctl.trips;
                if (trips.state.review?.trimming || state.dialog || state.panel !== 'none' || state.placing) return;
                trips.closeReview();
            },
            onHeat: (ids) => {
                if (!tracksPointable() || props.ctl.trips.state.follow) return;
                const walks = ids.flatMap((id) => {
                    const walk = heatWalks.value.get(id);
                    return walk ? [{ ...walkWords(walk), walk: true as const, id }] : [];
                });
                if (!walks.length) return;
                selection.pick(walks);
                props.ctl.openPanel('finder');
            },
            onTrack: (uuid) => (props.view.pointed = uuid),
            // Only while the route's sheet asks for one: a goal is not chosen by a finger that moves the map.
            followedPressable: () => !!props.aiming,
            onFollowed: (place, again) => props.ctl.trips.aimFollow(again ? null : place),
            trackWords,
            markerIcon: icons.footprints,
        });
        if (gone) return map.remove();
        live = map;
        // "Try again" goes with the sentence, and may have the focus when the map comes by itself.
        void holdFocus(host.value!.querySelector('[data-testid="map-start-again"]'), nextTick(), [
            canvas,
            () => host.value,
        ]);
        canvas()?.setAttribute('aria-describedby', 'map-about');
        failed.value = unable.value = false;
        retry.done();
        Object.assign(props.view, {
            live: () => map,
            centre: () => map.centreOfMap(),
            camera: () => map.camera?.() ?? null,
            zoomIn: () => {
                moved();
                map.zoomIn();
            },
            zoomOut: () => {
                moved();
                map.zoomOut();
            },
            zoomTo: (zoom: number) => {
                moved();
                map.zoomTo(zoom);
            },
            pan: (x: number, y: number) => {
                moved();
                map.pan(x, y);
            },
            turn: (step: 1 | 0 | -1) => {
                moved();
                map.turn(step);
            },
            tilt: (step: 1 | -1) => {
                moved();
                map.tilt(step);
            },
            setMode: (mode: '2d' | '3d') => {
                emit('interact');
                map.setMode(mode);
            },
            setCamera: (camera: MapCamera) => {
                state.live?.cancelCamera();
                map.setCamera(camera);
            },
            fit: (only: Parameters<MapView['fit']>[0]) => map.fit(only),
            room: () => map.room(),
            pointTrack: (track: Parameters<MapView['pointTrack']>[0]) => map.pointTrack(canShowTracks() ? track : null),
            trimMap: () => map.map ?? null,
            resize: (by: [number, number]) => map.resize(by),
            reload: () => map.reload(),
            ensureRoutes: routes,
        });
        if (cameraUpdatedWhileStarting && pendingCamera) {
            cameraUpdatedWhileStarting = false;
            map.setCamera(pendingCamera);
        }
        showAll(map, startLayer);
        map.map?.once?.('idle', () => {
            drawn = true;
            void routes();
        });
        if (import.meta.env.MODE === 'mark-map' && localPreview(location.origin)) {
            void import('../../mark/mount')
                .then(({ mount }) => {
                    if (!gone) unmountPreview = mount(map.map, props.ctl, i18n.locale);
                })
                .catch(() => {
                    // The viewer's map and recorder work independently of the optional DEV chunk.
                });
        }
    } catch {
        failed.value = true;
        // A map that was made and then stopped would get a second one over it.
        if (host.value?.querySelector('canvas')) unable.value = true;
        if (!unable.value) retry.failed();
    }
}
onBeforeUnmount(() => {
    window.removeEventListener('online', routes);
    removeRoutes?.();
    removeFriends?.();
    gone = true;
    retry.dispose();
    if (import.meta.env.MODE === 'mark-map') unmountPreview?.();
    resetMapView(props.view);
    live?.remove();
});

watch(
    () => i18n.locale,
    async () => {
        await starting;
        if (!live || gone) return;
        const { nameMap } = await import('../../map/live');
        if (host.value) nameMap(host.value, i18n.locale);
        drawWay();
    },
);
watch(shownLayer, (layer) => void live?.setLayer(layer));
watch(
    (['contours', 'huts', 'peaks'] as const).map((detail) => () => state.viewOverlay[detail] ?? state.settings[detail]),
    () => live?.setDetails(shownDetails()),
);
watch(
    () => state.position,
    (position) => live?.setPosition(position ? { ...toRaw(position) } : null),
);
watch(
    () => state.locate,
    (locate, before) => {
        live?.setFollow(locate === 'follow');
        // A press of locate, from off or from released, brings the map to the person.
        if (locate === 'follow' && before !== 'follow') live?.centre();
    },
);
// A map that follows them and has another size since a pane came or went has them in its middle again, and not under the pane.
watch(
    () => props.view.staging,
    (staging) => {
        if (!staging && state.locate === 'follow' && state.position) live?.setPosition({ ...toRaw(state.position) });
    },
);
watch(
    () => state.recorder,
    (recorder) => live?.setLine(toRaw(recorder).line),
);
// A saved walk shows My tracks and, once it is among the trips, frames its own line (R37).
let frameSaved = false;
watch(
    () => state.notes.saved,
    (saved) => {
        if (!saved) return;
        frameSaved = true;
        props.ctl.showTracks();
    },
);
// The tracks follow the switch, the walk (they go while one exists and return after it) and the list of trips (a saved walk
// joins them).
watch(
    () => [showsTracks(), state.trips, props.ctl.trips.state.ghosts, cutOnMap()] as const,
    async () => {
        await drawTracks();
        const saved = state.notes.saved;
        if (frameSaved && saved && state.trips.some((trip) => trip.uuid === saved.uuid && !trip.running)) {
            frameSaved = false;
            // The saved trip's own line, not every track (R37).
            const own = await props.ctl.trackOf(saved.uuid);
            if (!gone) live?.fit(own);
        }
    },
);
watch(tracksPointable, (on) => live?.setTrackPointing(on));
watch(canShowTracks, (allowed) => !allowed && live?.pointTrack(null));
watch(
    () => [state.zones, state.panel, state.placing !== null] as const,
    () => live?.setZones(shownZones()),
);
watch(
    () => [state.placing?.radius ?? null, props.view.foot] as const,
    ([radius, foot]) => live?.setPlacing(radius, foot),
);
// After the watchers that empty the map: nothing of an account that went is left to fade.
watch(
    () => props.ctl.trips.state.dropped,
    () => live?.cutFades(),
    { flush: 'post' },
);
// Settings are replaced on every choice. Only a change to the requested trips or the confirmed owner needs another read.
watch(
    [
        () => state.settings.heat,
        () => state.settings.heatFriends,
        () => state.settings.tracks,
        () => (state.account.kind === 'account' ? state.account.owner : null),
    ],
    ([heat, friends, tracks, owner], [wasHeat, wasFriends, wasTracks, wasOwner]) => {
        const heatChanged = heat !== wasHeat || friends !== wasFriends;
        const both = owner !== wasOwner || (heatChanged && tracks !== wasTracks);
        void props.ctl.trips.refresh(both ? 'all' : heatChanged ? 'heat' : 'tracks');
    },
);
watch(heatShown, (trails) => live?.setHeatTrails(trails));
/** Frames these lines once the panes over the map stand where they are to be: the fit measures them (`map/room.ts`). */
async function frameClear(lines: Parameters<LiveMap['fit']>[0], wanted: () => boolean) {
    await nextTick();
    await nextTick();
    if (!gone && wanted()) live?.fit(lines);
}
// The review: its line and its dot (which the handle and play move), framed once when it has been read (R41: clear of the
// review's two panes).
watch(
    () => props.ctl.trips.state.review,
    (review, before) => {
        drawReview();
        const newlyRead = review?.status === 'ready' && (before?.status !== 'ready' || before.uuid !== review.uuid);
        const uuid = review?.uuid;
        if (newlyRead && review.trip)
            void frameClear(review.trip.segments, () => props.ctl.trips.state.review?.uuid === uuid);
    },
);
// A fix makes another `follow` of the same line: nothing is drawn again for it before there is more to draw.
const followed = () => props.ctl.trips.state.follow;
watch(
    () => followed()?.segments,
    (segments) => {
        drawFollowed();
        // The bar replaces the finder. Frame the actual route in its new room, also after a pasted view link.
        if (segments && followed()?.source === 'outing')
            void frameClear(segments, () => followed()?.segments === segments);
    },
);
watch(
    [
        () => followed()?.walked,
        () => followed()?.towards,
        () => followed()?.toGoal?.lat,
        () => followed()?.toGoal?.lon,
        () => followed()?.outing?.marks,
    ],
    () => drawWay(),
);
</script>

<template>
    <!-- It can take the focus where the map has nothing of its own that does (`MapScreen.vue`). -->
    <div ref="host" class="map-canvas" data-testid="map-canvas" data-map="host" tabindex="-1">
        <div v-if="failed" class="map-missing">
            <p role="alert">{{ t('map.error.no_map') }}</p>
            <button v-if="!unable" type="button" class="btn outline" data-testid="map-start-again" @click="pressAgain">
                {{ t('map.note.tiles_retry') }}
            </button>
        </div>
    </div>
</template>
