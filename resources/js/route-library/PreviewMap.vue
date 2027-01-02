<script setup lang="ts">
import '../../css/plan-map.css';
import '../camera-icons';
// Only the device sees the discarded ends. Reuse the map's own style, worker and same-origin tiles.
import { onMounted, onBeforeUnmount, ref, watch, computed } from 'vue';
import type { GeoJSONSource, LngLatBounds, Map as MapLibre, Marker } from 'maplibre-gl';
import AppIcon from '../components/ui/AppIcon.vue';
import { useI18n } from '../i18n';
import { PANE_MS, reducedMotion } from '../motion';
import { routePath } from '../trips/geometry';
import { fetchStyle } from '../gpx/map-style';
import { liveStyle, terrainOf } from '../map/live-style';
import { createRetry, inTime } from '../map/retry';
import { placePaths, placeColour, placeKind } from '../place-icons';
import type { Point, Place } from './route';

const props = defineProps<{
    points: Point[];
    first: number;
    last: number;
    places: Place[];
    joins?: number[];
    tilesUrl: string;
    label: string;
}>();
const i18n = useI18n();
const { t } = i18n;
const host = ref<HTMLDivElement>();
const ready = ref(false);
let map: MapLibre | undefined;
/** Names the map in the page's language, once there is one. */
let name: VoidFunction | undefined;
watch(
    () => i18n.locale,
    () => name?.(),
);
let Bounds: typeof LngLatBounds;
let focus: number | Place | undefined;
let wheeling = false;
let pendingFrame = false;
let marker: typeof Marker;
let pins: Marker[] = [];
let disposed = false;
const coordinates = computed(() => props.points.map(([x, y]): [number, number] => [x, y]));
const kept = computed(() => coordinates.value.slice(props.first, props.last + 1));
const path = computed(() =>
    routePath([kept.value.filter((_, i, a) => !(i % Math.ceil(a.length / 800)) || i === a.length - 1)], 180, 9),
);

function boundsOf(points: [number, number][]) {
    const bounds = new Bounds();
    for (const point of points) bounds.extend(point);
    // An unpublished report has one pin and no public line. Never put those coordinates in its link.
    if (!points.length) for (const p of props.places) bounds.extend([p.lon, p.lat]);
    return bounds;
}

const duration = () => (reducedMotion() ? 0 : PANE_MS);

function frameSelection(ms: number) {
    if (!map || !host.value?.clientWidth || !host.value.clientHeight) return;
    // The wheel handler keeps changing the camera briefly after the last wheel event.
    if (wheeling) {
        pendingFrame = true;
        return;
    }
    if (typeof focus === 'object') {
        map.easeTo({ center: [focus.lon, focus.lat], zoom: Math.max(map.getZoom(), 17), duration: ms });
        return;
    }
    const leg = focus !== undefined && focus > props.first && focus <= props.last ? focus : null;
    const points = leg !== null ? coordinates.value.slice(leg - 1, leg + 1) : kept.value;
    map.fitBounds(boundsOf(points), { padding: 32, maxZoom: leg === null ? 16 : 19, duration: ms, linear: true });
}

function select(next?: number | Place) {
    const redraw = typeof focus === 'object' || typeof next === 'object';
    focus = next;
    if (map && ready.value && redraw) paintPins(map);
    frameSelection(duration());
}

/** Inspect the straight line between the samples on either side of a recording break. */
function focusGap(index: number) {
    if (!props.joins?.includes(index) || index <= props.first || index > props.last) return;
    select(index);
}

/** Show a change even if its marker has been removed from the submitted route. */
function showPlace(place: Place) {
    // Reveal the map on phones without losing the reader's place beside a sticky desktop map.
    host.value?.scrollIntoView?.({ block: 'nearest' });
    map?.resize();
    select(place);
}

/** Return to the currently selected route, including any new trims. */
function fit() {
    select();
}

defineExpose({ fit, focusGap, showPlace });

function paint() {
    if (!map || !ready.value) return;
    // The full line never moves. Updating it on every slider input would repeatedly tile up to 100,000 points.
    if (coordinates.value.length > 1) {
        map.getSource<GeoJSONSource>('kept')?.setData({ type: 'LineString', coordinates: kept.value });
        if (props.joins) {
            const legs = props.joins.map((i) => [coordinates.value[i - 1]!, coordinates.value[i]!]);
            map.getSource<GeoJSONSource>('joins')?.setData({ type: 'MultiLineString', coordinates: legs });
            map.getSource<GeoJSONSource>('join-ends')?.setData({ type: 'MultiPoint', coordinates: legs.flat() });
        }
    }
    paintPins(map);
}

function paintPins(map: MapLibre) {
    for (const pin of pins) pin.remove();
    pins = [];
    for (const [i, point] of [kept.value[0], kept.value.at(-1)].entries()) {
        if (!point) continue;
        const element = document.createElement('span');
        element.className = i ? 'plan-pin plan-end' : 'plan-pin';
        pins.push(new marker({ element }).setLngLat(point).addTo(map));
    }
    const selected = typeof focus === 'object' ? focus : null;
    // A removed or unselected place is a temporary preview marker, and looks like one. Never change what will be published.
    const others = selected
        ? props.places.filter((p) => p.lon !== selected.lon || p.lat !== selected.lat || p.kind !== selected.kind)
        : props.places;
    const places = selected ? [...others, selected] : others;
    const left = others.length === props.places.length;
    for (const p of places) {
        const kind = placeKind(p.kind);
        const element = document.createElement('span');
        element.className = 'plan-place';
        if (p === selected) element.classList.add('plan-place-focus', ...(left ? ['plan-place-out'] : []));
        element.style.background = placeColour(kind);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        const symbol = document.createElementNS(svg.namespaceURI, 'path');
        symbol.setAttribute('d', placePaths[kind]);
        svg.append(symbol);
        element.append(svg);
        pins.push(new marker({ element }).setLngLat([p.lon, p.lat]).addTo(map));
    }
}
let frame = 0;
watch(
    () => [props.first, props.last, props.places, props.joins],
    () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(paint);
    },
);
const load = () => Promise.all([import('../map/live'), fetchStyle()]);
const retry = createRetry(start);
let loading = false;
async function start() {
    if (loading) return;
    loading = true;
    let loaded: Awaited<ReturnType<typeof load>>;
    try {
        loaded = await inTime(load());
    } catch {
        // The outline of the route is there until it comes.
        return retry.failed();
    } finally {
        loading = false;
    }
    if (disposed || !host.value) return;
    retry.dispose();
    show(loaded);
}
onMounted(start);
function show([engine, style]: Awaited<ReturnType<typeof load>>) {
    if (!host.value || (!coordinates.value.length && !props.places.length)) return;
    try {
        engine.registerProtocols();
        marker = engine.Marker;
        Bounds = engine.LngLatBounds;
        map = new engine.Map({
            container: host.value,
            style: liveStyle(style, props.tilesUrl, location.origin),
            bounds: boundsOf(coordinates.value),
            fitBoundsOptions: { padding: 32, maxZoom: 16 },
            attributionControl: { compact: true },
            dragRotate: false,
        });
        name = () => host.value && engine.nameMap(host.value, i18n.locale);
        name();
        engine.watchLostTiles(map, { terrain: terrainOf(style, props.tilesUrl, location.origin).tiles });
        // Having a listener keeps MapLibre from writing every error to the console; a lost tile is expected, the rest is logged.
        map.on('error', (event) => {
            if (!engine.isLostTile(event)) console.error(event.error);
        });
        map.on('zoomstart', (event) => {
            wheeling = event.originalEvent instanceof WheelEvent;
        });
        map.on('zoomend', () => {
            wheeling = false;
            if (!pendingFrame) return;
            pendingFrame = false;
            frameSelection(duration());
        });
        // A press looks there, for whoever cannot drag the map (WCAG 2.5.7). The next press of a double one zooms.
        map.on('click', ({ lngLat, originalEvent }) => {
            if (originalEvent.detail < 2) map?.easeTo({ center: lngLat, duration: duration() });
        });
        // A narrower preview (phone rotation or a change of step) must still show both ends.
        map.on('resize', () => frameSelection(0));
        map.once('load', () => {
            if (!map || disposed) return;
            if (focus !== undefined) frameSelection(0);
            if (host.value) engine.compactPreviewCredits(host.value);
            if (coordinates.value.length < 2) {
                ready.value = true;
                paint();
                return;
            }
            map.addSource('full', { type: 'geojson', data: { type: 'LineString', coordinates: coordinates.value } });
            map.addSource('kept', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
            map.addLayer({
                id: 'faded',
                type: 'line',
                source: 'full',
                paint: { 'line-width': 3, 'line-dasharray': [2, 2], 'line-color': '#495c56', 'line-opacity': 0.6 },
            });
            map.addLayer({
                id: 'edge',
                type: 'line',
                source: 'kept',
                paint: { 'line-width': 7, 'line-color': 'white' },
            });
            map.addLayer({
                id: 'route',
                type: 'line',
                source: 'kept',
                paint: { 'line-width': 4, 'line-color': '#d14444' },
            });
            // Even a very short join needs a visible target at the overview zoom.
            if (props.joins) {
                for (const id of ['joins', 'join-ends']) {
                    map.addSource(id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
                }
                map.addLayer({
                    id: 'straight-joins',
                    source: 'joins',
                    type: 'line',
                    paint: { 'line-color': '#ae5006', 'line-width': 5, 'line-dasharray': [1.5, 0.75] },
                });
                map.addLayer({
                    id: 'join-markers',
                    source: 'join-ends',
                    type: 'circle',
                    paint: {
                        'circle-color': '#e87919',
                        'circle-radius': 4.5,
                        'circle-stroke-color': '#fff',
                        'circle-stroke-width': 2,
                    },
                });
            }
            ready.value = true;
            paint();
        });
    } catch {
        /* The exact cut remains visible as an outline without WebGL. */
    }
}
onBeforeUnmount(() => {
    disposed = true;
    retry.dispose();
    cancelAnimationFrame(frame);
    map?.remove();
    map = undefined;
});
</script>

<template>
    <div class="plan-map" :aria-label="label" role="group" data-testid="plan-preview">
        <div ref="host" class="plan-map-canvas" :style="{ visibility: ready ? 'visible' : 'hidden' }"></div>
        <svg v-if="!ready" viewBox="0 0 180 180" aria-hidden="true">
            <path :d="path" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" />
        </svg>
        <template v-else>
            <button
                type="button"
                class="square plan-map-fit"
                :title="t('community.editor.preview_fit')"
                :aria-label="t('community.editor.preview_fit')"
                @click="fit"
            >
                <AppIcon name="scan" :size="21" />
            </button>
            <div class="plan-map-zoom">
                <button
                    type="button"
                    class="square"
                    :aria-label="t('community.editor.preview_zoom_in')"
                    :title="t('community.editor.preview_zoom_in')"
                    @click="map?.zoomIn({ duration: duration() })"
                >
                    <AppIcon name="plus" :size="21" />
                </button>
                <button
                    type="button"
                    class="square"
                    :aria-label="t('community.editor.preview_zoom_out')"
                    :title="t('community.editor.preview_zoom_out')"
                    @click="map?.zoomOut({ duration: duration() })"
                >
                    <AppIcon name="minus" :size="21" />
                </button>
            </div>
        </template>
    </div>
</template>
