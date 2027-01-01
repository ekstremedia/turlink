<script setup lang="ts">
// Read-only flyover of the proposal currently on screen. No account, trip, geolocation or share request is involved.
import '../../map-icons';
import type { RouteViewer, Strings } from 'kart3d/route';
import type { Map as MapLibre, Marker } from 'maplibre-gl';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { fetchStyle } from '../../gpx/map-style';
import { createRetry, inTime } from '../../map/retry';
import { createPlayback } from '../../gpx/playback';
import { nearestPoint } from '../../gpx/track';
import type { RecordCore } from '../../record/core';
import { distanceKmText, metresText, profileState } from '../../record/format';
import { measure } from '../../route-library/measure';
import type { LineChange, PlaceMove, Proposal } from '../../route-library/revision-diff';
import { routePath } from '../../trips/geometry';
import AppIcon from '../ui/AppIcon.vue';
import HeightProfile from '../map/HeightProfile.vue';
import PlaceIcon from '../PlaceIcon.vue';
import ReviewMove from './ReviewMove.vue';
import TripPlayRow from '../TripPlayRow.vue';

const props = defineProps<{
    route: Proposal;
    tilesUrl: string;
    place: number | null;
    comparison?: LineChange | null;
    previous: boolean;
    moves: PlaceMove[];
}>();
const emit = defineEmits<{ place: [index: number | null]; distances: [metres: number[]] }>();
const pinIndex = (move: PlaceMove) => move[props.previous ? 'before' : 'after'].index;
const moving = computed(() => props.moves.find((move) => pinIndex(move) === props.place));
const { t, locale, number } = useI18n();
const labels = shallowRef<Strings>();
const playback = createPlayback();
// Moderation receives exactly one public line. Changing versions mounts a fresh viewer and cancels the old one.
const points = props.route.segments[0]!;
const host = ref<HTMLDivElement>();
const ready = ref(false);
const failed = ref(false);
const threeD = ref(false);
const cursor = ref(0);
const along = shallowRef<Float64Array>();
const current = computed(() => points[cursor.value]!);
const selected = computed(() => (props.place === null ? null : props.route.places[props.place]));
const profile = profileState(points.flatMap((p) => (p[2] === null ? [] : [p[2]])));
// A submitted route is final. Fewer than two heights cannot produce a profile later.
const inspection = computed(() => {
    const values = [t('admin.reviews.point', { n: number(cursor.value + 1), count: number(points.length) })];
    if (along.value) values.push(distanceKmText(along.value[cursor.value]!, number));
    if (current.value[2] !== null) values.push(metresText(current.value[2], number));
    return values.join(' · ');
});
const fallback = computed(() =>
    routePath(
        [
            points
                .filter((_, i) => !(i % Math.ceil(points.length / 800)) || i === points.length - 1)
                .map(([x, y]): [number, number] => [x, y]),
        ],
        180,
        9,
    ),
);
const pinHosts: HTMLElement[] = [];
function rememberPin(node: unknown, index: number) {
    if (node instanceof HTMLElement) pinHosts[index] = node;
}
const pins: Marker[] = [];
let viewer: RouteViewer | undefined;
let engine: RecordCore;
let unlink: (() => void) | undefined;
let unpick: (() => void) | undefined;
let stopContours: (() => void) | undefined;
let disposed = false;
let overview = true;

function fit() {
    overview = true;
    viewer?.stop();
    cursor.value = 0;
    emit('place', null);
}

function zoom(direction: 'zoomIn' | 'zoomOut') {
    overview = false;
    viewer?.getMap()?.[direction]();
}

function seek(index: number) {
    const distance = along.value;
    if (!viewer || !distance) return;
    overview = false;
    viewer.pause();
    cursor.value = index;
    const length = viewer.getFlyover()?.length_m ?? 0;
    viewer.seek((distance[index]! / (distance.at(-1) || 1)) * length);
}

/** A place may be off the line. The readout belongs to the closest submitted vertex, never a guessed height at the pin. */
function closestPoint(lon: number, lat: number) {
    const target = { lon, lat };
    let closest = Infinity;
    let index = 0;
    for (const [i, [x, y]] of points.entries()) {
        const metres = engine.distance(target, { lon: x, lat: y });
        if (metres < closest) {
            index = i;
            closest = metres;
        }
    }
    return index;
}

function scrub(event: Event) {
    emit('place', null);
    seek((event.target as HTMLInputElement).valueAsNumber);
}

/** The list and the pin both recenter on every press, even after a pan away from the selected place. */
function showMove(index: number) {
    showPlace(pinIndex(props.moves[index]!));
}

function showPlace(index: number, scroll = true) {
    emit('place', index);
    const place = props.route.places[index];
    const map = viewer?.getMap();
    if (!place || !map || !ready.value) return;
    overview = false;
    // Seeking the flyover would move its camera to the track and undo the reviewer's zoom.
    viewer?.pause();
    cursor.value = closestPoint(place.lon, place.lat);
    const move = props.moves.find((item) => pinIndex(item) === index);
    if (move) {
        const a = move.before.place;
        const b = move.after.place;
        map.fitBounds(
            [Math.min(a.lon, b.lon), Math.min(a.lat, b.lat), Math.max(a.lon, b.lon), Math.max(a.lat, b.lat)],
            {
                padding: { top: 72, bottom: 72, left: 52, right: 98 },
                maxZoom: 20,
                animate: false,
            },
        );
    } else map.jumpTo({ center: [place.lon, place.lat], zoom: Math.max(map.getZoom(), 16) });
    if (scroll) host.value?.scrollIntoView({ block: 'nearest' });
}

// The other version is a dashed overlay only. It never replaces the route used by playback or measurement.
function showComparison(map: MapLibre) {
    const id = 'review-comparison';
    if (!props.comparison) {
        if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(id)) map.removeSource(id);
        return;
    }
    const other = props.previous ? props.comparison.after : props.comparison.before;
    if (!map.getSource(id))
        map.addSource(id, {
            type: 'geojson',
            data: { type: 'LineString', coordinates: other.map(([lon, lat]) => [lon, lat]) },
        });
    if (!map.getLayer(id))
        map.addLayer({
            id,
            source: id,
            type: 'line',
            paint: { 'line-color': '#a03513', 'line-width': 4, 'line-dasharray': [2, 1.5] },
        });
}
watch(
    () => props.comparison,
    () => {
        const map = viewer?.getMap();
        if (ready.value && map) showComparison(map);
    },
);

/** Include removed points when framing a correction, even if they lie outside the new line. */
function showChanges() {
    const map = viewer?.getMap();
    if (!props.comparison || !ready.value || !map) return;
    overview = false;
    viewer?.pause();
    emit('place', null);
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const line of [props.comparison.before, props.comparison.after]) {
        for (const [lon, lat] of line) {
            west = Math.min(west, lon);
            south = Math.min(south, lat);
            east = Math.max(east, lon);
            north = Math.max(north, lat);
        }
    }
    map.fitBounds([west, south, east, north], { padding: 48, maxZoom: 19, animate: false });
    host.value?.scrollIntoView({ block: 'nearest' });
}
defineExpose({ showPlace, showChanges, showMove });

const load = () =>
    Promise.all([
        fetchStyle(),
        import('../../record/core').then(({ recordCore }) => recordCore()),
        import('../../map'),
    ]);
const retry = createRetry(start);
let loading = false;
async function start() {
    if (loading) return;
    loading = true;
    let loaded: Awaited<ReturnType<typeof load>>;
    try {
        loaded = await inTime(load());
    } catch {
        failed.value = true;
        return retry.failed();
    } finally {
        loading = false;
    }
    if (disposed || !host.value) return;
    // From here on a failure is local, such as missing WebGL. Do not start a second viewer over the first.
    retry.dispose();
    try {
        const [styleJson, core, mapTools] = loaded;
        const {
            createEngine,
            kartStrings,
            nameMap,
            resolveStyle,
            linkPhone,
            Marker,
            addCompactCredits,
            firstLabelLayer,
            installContours,
            installStyle,
            listenForPlace,
            routeViewerOptions,
            setHillshade,
        } = mapTools;
        const words = kartStrings(locale);
        labels.value = words;
        engine = core;
        if (props.moves.length)
            emit(
                'distances',
                props.moves.map((move) => core.distance(move.before.place, move.after.place)),
            );
        const distance = measure(points, core.distance);
        along.value = distance;
        const style = resolveStyle(styleJson, props.tilesUrl, location.origin);
        const mapEngine = createEngine(style.terrainTiles);
        const active = mapEngine.createViewer(host.value, {
            ...routeViewerOptions(style, words, { version: 1, segments: [{ coords: points }] }, false),
            controls: false,
        });
        viewer = active;
        nameMap(host.value, locale);
        if (active.getState().error?.code === 'webgl_missing') {
            failed.value = true;
            return;
        }
        active.setNorthUp(true);
        unlink = linkPhone(active, { words, playback, editing: () => !overview });
        active.on('state', (state) => {
            threeD.value = state.mode === '3d';
            const map = active.getMap();
            if (map) setHillshade(map, style.hillshade, state.mode);
            if (state.flyover?.playing || threeD.value) overview = false;
            if (state.flyover?.playing && props.place !== null) emit('place', null);
        });
        active.on('progress', (progress) => {
            cursor.value = nearestPoint({ distance }, progress.fraction * distance.at(-1)!);
        });
        active.onStyleLoad(({ map }) => {
            installStyle(map, style, locale);
            setHillshade(map, style.hillshade, active.getState().mode);
            showComparison(map);
            stopContours?.();
            stopContours = mapEngine.contours(() => {
                if (!disposed && active.getMap()) installContours(map, firstLabelLayer(style));
            });
            if (ready.value) return;
            addCompactCredits(map, mapEngine.attribution(style.terrainCredit), words.helpDataHeading!);
            // The dialog and playback row can change height after kart3d's first fit. MapLibre
            // keeps the old zoom on resize, but only a reviewer-chosen camera should keep it.
            const bounds = active.getBounds();
            map.on('movestart', (event) => {
                if (event.originalEvent) overview = false;
            });
            map.on('resize', () => {
                if (overview && bounds) active.fit(bounds, { animate: false });
            });
            map.resize();
            unpick = listenForPlace(map, undefined, ({ lon, lat }) => {
                emit('place', null);
                seek(closestPoint(lon, lat));
            });
            for (const [index, place] of props.route.places.entries()) {
                pins.push(new Marker({ element: pinHosts[index]! }).setLngLat([place.lon, place.lat]).addTo(map));
            }
            ready.value = true;
            if (props.place !== null) showPlace(props.place, false);
        });
    } catch {
        failed.value = true;
    }
}
onMounted(start);
onBeforeUnmount(() => {
    disposed = true;
    retry.dispose();
    stopContours?.();
    unpick?.();
    unlink?.();
    for (const pin of pins) pin.remove();
    viewer?.destroy();
});
</script>

<template>
    <div class="review-viewer">
        <div class="review-map" role="group" :aria-label="t('community.editor.preview')" data-testid="plan-preview">
            <div ref="host" class="review-canvas"></div>
            <!-- MapLibre moves each complete button into its marker pane once the style is ready. -->
            <div hidden>
                <div v-for="(pin, i) in route.places" :key="i" :ref="(node) => rememberPin(node, i)">
                    <button
                        type="button"
                        class="review-pin"
                        :class="{ 'review-pin-compared': moving && place === i }"
                        data-testid="review-pin"
                        :aria-pressed="place === i"
                        :title="pin.name || t(`trip.story.${pin.kind}`)"
                        :aria-label="pin.name || t(`trip.story.${pin.kind}`)"
                        @click.stop="showPlace(i)"
                    >
                        <PlaceIcon :kind="pin.kind" badge />
                    </button>
                </div>
            </div>
            <template v-if="ready && labels">
                <ReviewMove v-if="moving && viewer?.getMap()" :map="viewer.getMap()!" :move="moving" />
                <div class="review-tools" role="group" :aria-label="labels.mapControlsLabel">
                    <button
                        type="button"
                        class="square"
                        data-testid="review-zoom-in"
                        :aria-label="labels.zoomIn"
                        :title="labels.zoomIn"
                        @click="zoom('zoomIn')"
                    >
                        <AppIcon name="plus" />
                    </button>
                    <button
                        type="button"
                        class="square"
                        data-testid="review-zoom-out"
                        :aria-label="labels.zoomOut"
                        :title="labels.zoomOut"
                        @click="zoom('zoomOut')"
                    >
                        <AppIcon name="minus" />
                    </button>
                    <button
                        type="button"
                        class="square"
                        data-testid="review-fit"
                        :aria-label="labels.fitRoute"
                        :title="labels.fitRoute"
                        @click="fit"
                    >
                        <AppIcon name="scan" />
                    </button>
                    <button
                        type="button"
                        class="square"
                        data-testid="review-3d"
                        :aria-pressed="threeD"
                        :title="labels.mode3d"
                        @click="viewer?.setMode(threeD ? '2d' : '3d')"
                    >
                        {{ labels.mode3d }}
                    </button>
                </div>
            </template>
            <!-- Stays, so that a map that fails is told as the wait was. -->
            <div role="status" class="empty:absolute" :class="{ 'review-fallback': failed && !ready }">
                <template v-if="!(ready && labels)">
                    <svg v-if="failed" viewBox="0 0 180 180" aria-hidden="true">
                        <path :d="fallback" fill="none" stroke="currentColor" stroke-width="3" />
                    </svg>
                    <span>{{ t(failed ? 'admin.reviews.map_failed' : 'admin.reviews.loading') }}</span>
                </template>
            </div>
        </div>
        <div class="review-playback">
            <TripPlayRow :playback="playback" />
            <span data-testid="review-inspection">
                <strong v-if="selected">{{ selected.name || t(`trip.story.${selected.kind}`) }} · </strong>
                {{ inspection }}
            </span>
        </div>
        <div
            class="review-timeline"
            :class="{ 'review-distance': profile.state === 'waiting' }"
            :data-testid="profile.state === 'waiting' ? 'review-distance' : undefined"
        >
            <HeightProfile v-if="profile.state === 'drawn'" :profile="profile" />
            <span v-else aria-hidden="true">{{ distanceKmText(0, number) }}</span>
            <input
                type="range"
                min="0"
                :max="points.length - 1"
                step="1"
                :value="cursor"
                :disabled="!ready"
                :aria-label="labels?.scrubLabel ?? inspection"
                :aria-valuetext="inspection"
                :style="{ '--progress': (100 * cursor) / (points.length - 1) + '%' }"
                data-testid="review-scrub"
                @input="scrub"
            />
            <span v-if="profile.state === 'waiting'" aria-hidden="true">{{
                distanceKmText(route.distance_m, number)
            }}</span>
        </div>
    </div>
</template>
