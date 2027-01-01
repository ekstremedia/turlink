<script setup lang="ts">
// Only the expanded placement view mounts a second map. Moving a pin never rebuilds the line.
import { onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { usePage } from '@inertiajs/vue3';
import type { Map as MapLibre, Marker, LngLatBounds } from 'maplibre-gl';
import '../camera-icons';
import AppIcon from '../components/ui/AppIcon.vue';
import { fetchStyle } from '../gpx/map-style';
import type { I18n } from '../i18n';
import type { LatLon } from '../record/types';
import type { PhotoRoute } from './prepare';

const props = defineProps<{
    review?: boolean;
    report?: string;
    lines: PhotoRoute['lines'];
    point: LatLon | null;
    t: I18n['t'];
}>();
const emit = defineEmits<{ pick: [point: LatLon] }>();
const host = useTemplateRef<HTMLElement>('host');
const page = usePage();
const failed = ref(false);
const relief = ref(true);
let map: MapLibre | undefined;
/** Names the map, once there is one: with what it is for where a pin is placed in a report, otherwise as every map. */
let name: VoidFunction | undefined;
let marker: Marker | undefined;
let bounds: LngLatBounds;
let resize: ResizeObserver | undefined;
let stopContours: (() => void) | undefined;
let updateTerrain: (() => void) | undefined;

// Keep both ends of the route clear of the terrain switch, camera buttons and credits.
const padding = { top: 66, right: 66, bottom: 42, left: 32 };
function fit() {
    map?.fitBounds(bounds, { padding, maxZoom: 17, duration: 0 });
}
function centre() {
    if (!map) return;
    const { lng, lat } = map.getCenter();
    emit('pick', { lon: lng, lat });
}
defineExpose({ centre });
function position() {
    if (!map || !marker) return;
    if (!props.point) return void marker.remove();
    const { lon, lat } = props.point;
    const center: [number, number] = [lon, lat];
    marker.setLngLat(center);
    if (!marker.getElement().isConnected) marker.addTo(map);
    const { x, y } = map.project(center);
    const box = map.getContainer();
    if (x < 28 || y < 28 || x > box.clientWidth - 28 || y > box.clientHeight - 28) map.jumpTo({ center });
}
watch(() => props.point, position);
watch([() => page.props.locale, () => props.report], () => name?.());
watch(relief, () => updateTerrain?.());
onMounted(async () => {
    try {
        const [engine, outdoor] = await Promise.all([import('../map/live'), fetchStyle()]);
        if (!host.value) return;
        engine.registerProtocols();
        bounds = new engine.LngLatBounds();
        const coordinates = props.lines
            .filter((line) => line.length > 1)
            .map((line) =>
                line.map(([lon, lat]) => {
                    bounds.extend([lon, lat]);
                    return [lon, lat];
                }),
            );
        if (props.review && props.point) bounds.extend([props.point.lon, props.point.lat]);
        const style = engine.liveStyle(outdoor, String(page.props.tilesUrl), location.origin);
        style.sources.placement = { type: 'geojson', data: { type: 'MultiLineString', coordinates } };
        for (const [id, width, colour] of [
            ['placement-edge', 8, '#fff'],
            ['placement-route', 4, '#902969'],
        ] as const) {
            style.layers.push({
                id,
                type: 'line',
                source: 'placement',
                layout: { 'line-cap': 'round', 'line-join': 'round' },
                paint: { 'line-color': colour, 'line-width': width },
            });
        }
        map = new engine.Map({
            container: host.value,
            style,
            bounds,
            fitBoundsOptions: { padding, maxZoom: 17 },
            dragRotate: false,
            attributionControl: { compact: true },
        });
        name = () => {
            if (!map || !host.value) return;
            engine.nameMap(host.value, String(page.props.locale));
            if (props.report) map.getCanvas().setAttribute('aria-label', props.report);
        };
        name();
        const terrain = engine.terrainOf(outdoor, String(page.props.tilesUrl), location.origin);
        engine.watchLostTiles(map, { terrain: terrain.tiles });
        map.on('resize', fit);
        map.once('load', () => {
            // MapLibre creates the credit text only once the style has loaded.
            if (host.value) engine.compactPreviewCredits(host.value);
            updateTerrain = () => {
                if (!map) return;
                stopContours?.();
                map.setLayoutProperty('hillshade', 'visibility', relief.value ? 'visible' : 'none');
                engine.showDetails(map, style.layers, { contours: relief.value, peaks: true, huts: true });
                if (!relief.value || map.getSource(engine.CONTOUR_SOURCE)) return;
                stopContours = engine.whenContours(terrain.tiles, () => {
                    if (!map) return;
                    engine.followContourWorkers(map);
                    engine.installLiveContours(map, style.layers, terrain.credit);
                });
            };
            updateTerrain();
        });
        map.on('click', ({ lngLat }) => emit('pick', { lon: lngLat.lng, lat: lngLat.lat }));
        const element = document.createElement('div');
        element.className = 'photo-map-pin';
        marker = new engine.Marker({ element, draggable: !!props.report });
        if (props.report) {
            marker.on('dragend', () => {
                const { lng, lat } = marker!.getLngLat();
                emit('pick', { lon: lng, lat });
            });
            const canvas = map.getCanvas();
            canvas.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    centre();
                }
            });
        }
        position();
        resize = new ResizeObserver(() => map?.resize());
        resize.observe(host.value);
    } catch {
        failed.value = true;
    }
});
onBeforeUnmount(() => {
    stopContours?.();
    resize?.disconnect();
    marker?.remove();
    map?.remove();
});
</script>

<template>
    <div class="photo-map">
        <p v-if="failed" role="alert">
            {{
                t(
                    report
                        ? 'routes.community.map_failed'
                        : review
                          ? 'admin.reviews.position_failed'
                          : 'community.photos.map_failed',
                )
            }}
        </p>
        <template v-else>
            <div ref="host" class="photo-map-host"></div>
            <span v-if="report" class="report-crosshair" aria-hidden="true"></span>
            <button type="button" class="btn photo-relief" :aria-pressed="relief" @click="relief = !relief">
                <AppIcon name="layers" />{{ t('community.photos.relief') }}
            </button>
            <div class="photo-camera">
                <button
                    type="button"
                    class="square"
                    :aria-label="t('community.editor.preview_zoom_in')"
                    @click="map?.zoomIn({ duration: 0 })"
                >
                    <AppIcon name="plus" />
                </button>
                <button
                    type="button"
                    class="square"
                    :aria-label="t('community.editor.preview_zoom_out')"
                    @click="map?.zoomOut({ duration: 0 })"
                >
                    <AppIcon name="minus" />
                </button>
                <button type="button" class="square" :aria-label="t('community.editor.preview_fit')" @click="fit">
                    <AppIcon name="scan" />
                </button>
            </div>
        </template>
    </div>
</template>
