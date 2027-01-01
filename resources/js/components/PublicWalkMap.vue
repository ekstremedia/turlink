<script setup lang="ts">
// The visitor's map draws only what this link shares. Its camera and layers belong to this tab.
import { computed, nextTick, onMounted, onBeforeUnmount, reactive, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { AttributionControl, GeoJSONSource, Map, Marker } from 'maplibre-gl';
import '../../css/public-walk-map.css';
import '../map-icons';
import '../map/pad-icons';
import { fetchStyle } from '../gpx/map-style';
import type { BaseLayer } from '../map/live';
import { createRetry, inTime } from '../map/retry';
import type { StyleJson } from '../map/style';
import { chooseLayer, satelliteAccess, SATELLITE_KEY } from '../record/satellite';
import { loadSettings, saveSettings } from '../record/settings';
import { PANE_MS, reducedMotion, useLeaving } from '../motion';
import { TOLD_ANEW_M } from '../map/near-name';
import { wayText } from '../record/format';
import { metresApart } from '../trips/drawn';
import { placeOnRoute } from '../trips/route-place';
import { useI18n } from '../i18n';
import type { XY, Snapshot } from '../trips/public-walk';
import { useCreditMotion } from './map/credit-motion';
import { closeWhenLeft } from './map/dismiss';
import SatellitePrivacy from './map/SatellitePrivacy.vue';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{
    tilesUrl: string;
    satelliteEnabled?: boolean;
    lines: XY[][];
    route: XY[][];
    position?: Snapshot['position'];
}>();
const i18n = useI18n();
const { t, number } = i18n;
const host = useTemplateRef<HTMLElement>('host');
const full = defineModel<boolean>('full', { required: true });
const follow = ref(false);
const failed = ref(false);
const atMin = ref(false);
const atMax = ref(false);
const layers = ref(false);
const trigger = useTemplateRef<HTMLButtonElement>('trigger');
const focusOut = closeWhenLeft(useTemplateRef<HTMLElement>('layerBox'), layers);
const { shown, leaving } = useLeaving(
    () => layers.value,
    useTemplateRef<HTMLElement>('panel'),
    () => trigger.value,
);
/** The buttons that move, turn and zoom the map with single presses, as on the map screen: this device remembers the choice. */
const pad = ref(loadSettings().pad);
const Pad = shallowRef<typeof import('./map/MapPad.vue').default>();
const { shown: padShown, leaving: padLeaves } = useLeaving(
    () => pad.value && !!Pad.value,
    useTemplateRef<HTMLElement>('padPart'),
    () => trigger.value,
);
const bearing = ref(0);
const planned = ref(true);
const layer = ref<BaseLayer>('outdoor');
const picker = {
    state: reactive({ satelliteAccess: satelliteAccess(!!props.satelliteEnabled) }),
    setSetting(_key: 'layer', next: BaseLayer) {
        layer.value = next;
        layers.value = false;
    },
};
const credits = useTemplateRef<HTMLElement>('credits');
const creditOpen = ref(false);
useCreditMotion(
    () => creditOpen.value && !layers.value,
    useTemplateRef<HTMLButtonElement>('creditLine'),
    useTemplateRef<HTMLElement>('creditBox'),
);
const satellite = ref(false);
const details = reactive({ contours: false, huts: true, peaks: true });
const switches = computed(
    () =>
        [
            { key: 'contours', icon: 'contours', label: t('walk.contours') },
            { key: 'huts', icon: 'house', label: t('walk.huts') },
            { key: 'peaks', icon: 'mountain', label: t('walk.peaks') },
        ] as const,
);
let engine: typeof import('../map/live');
let map: Map | undefined, marker: Marker | undefined;
let frame = 0;
let ready = false;
let framed = true;
let drawn: XY[][] | undefined;
let style: ReturnType<typeof engine.liveStyle>;
let outdoorStyle: typeof style;
let terrain: ReturnType<typeof engine.terrainOf>;
let attribution: AttributionControl | undefined;
let change = 0;
let stopContours: (() => void) | undefined;

const satelliteAllowed = () => !!props.satelliteEnabled && picker.state.satelliteAccess === 'allowed';

/** A grant in another tab must never select a layer here. A withdrawal applies immediately. */
function permissionChanged(event: StorageEvent) {
    if ((event.key === null || event.key === SATELLITE_KEY) && event.newValue !== 'yes') {
        if (picker.state.satelliteAccess === 'allowed') picker.state.satelliteAccess = 'off';
        layer.value = 'outdoor';
    }
}

/** Keep the same canvas and camera. A delayed style must never undo a return to Outdoor. */
async function changeLayer(next: BaseLayer) {
    const turn = ++change;
    if (!map || satellite.value === (next === 'satellite')) return;
    try {
        const chosen =
            next === 'outdoor'
                ? outdoorStyle
                : engine.liveStyle(await engine.fetchStyle(next), props.tilesUrl, location.origin, next);
        if (!map || turn !== change || layer.value !== next) return;
        if (next === 'satellite' && !satelliteAllowed()) {
            layer.value = 'outdoor';
            return;
        }
        ready = false;
        drawn = undefined;
        style = chosen;
        satellite.value = next === 'satellite';
        creditOpen.value = satellite.value && !loadSettings().creditsRead;
        map.setStyle(style, { diff: false });
    } catch {
        if (turn === change) layer.value = 'outdoor';
    }
}

function closeCredits() {
    creditOpen.value = false;
    if (satellite.value) saveSettings({ ...loadSettings(), creditsRead: true });
}

function escape() {
    if (layers.value) layers.value = false;
    else full.value = false;
}

/** Few ask for the buttons, so nobody else fetches them. Lost on the way, they come with the next press of the switch. */
async function loadPad() {
    if (pad.value) Pad.value ??= (await import('./map/MapPad.vue').catch(() => null))?.default;
}

function switchPad() {
    pad.value = !pad.value;
    saveSettings({ ...loadSettings(), pad: pad.value });
    void loadPad();
    if (!pad.value) return;
    // The menu would lie over them, and the lowest map has room for them only in full screen (`public-walk-map.css`).
    layers.value = false;
    if (host.value && host.value.clientHeight < 202) full.value = true;
}

/** A press of theirs is the visitor's own move, so it lets go of the walker as a drag does. */
const own = () => ({ originalEvent: new Event('click') });
function pan(x: number, y: number) {
    if (map) engine.panStep(map, x, y, own());
}
function turn(way: 1 | 0 | -1) {
    if (map) engine.turnStep(map, way, own());
}

function fit() {
    if (!map || !ready || !host.value) return;
    framed = true;
    follow.value = false;
    const bounds = new engine.LngLatBounds();
    for (const line of props.lines) for (const xy of line) bounds.extend(xy);
    if (planned.value) for (const line of props.route) for (const xy of line) bounds.extend(xy);
    const pos = props.position;
    if (pos) bounds.extend([pos.lon, pos.lat]);
    const padding = Math.min(76, host.value.clientHeight / 4, host.value.clientWidth / 4);
    if (!bounds.isEmpty()) map.fitBounds(bounds, { padding, maxZoom: 16, duration: 0 });
}

function center() {
    if (!map || !props.position) return;
    framed = false;
    follow.value = true;
    map.easeTo({ center: [props.position.lon, props.position.lat], duration: reducedMotion() ? 0 : PANE_MS });
}

function zoom(direction: 'zoomIn' | 'zoomOut') {
    framed = false;
    map?.[direction]({ duration: reducedMotion() ? 0 : PANE_MS });
}

/** Leave the terrain worker asleep until a visitor asks for contour lines. They come when it does, while they are wanted. */
function applyDetails() {
    stopContours?.();
    if (!map || !ready) return;
    engine.showDetails(map, style.layers, details);
    if (!details.contours || map.getSource(engine.CONTOUR_SOURCE)) return;
    stopContours = engine.whenContours(terrain.tiles, () => {
        // Another style is on its way: the contours are asked for again when it is there.
        if (!map || !ready) return;
        engine.followContourWorkers(map);
        engine.installLiveContours(map, style.layers, terrain.credit);
    });
}

/** The planned route is dashed under the solid walk, even when it is first shared mid-walk. */
function path(source: 'planned' | 'walk', lines: XY[][]) {
    if (!map) return;
    const data = { type: 'MultiLineString' as const, coordinates: lines.filter((line) => line.length > 1) };
    const existing = map.getSource<GeoJSONSource>(source);
    if (existing) {
        existing.setData(data);
        return;
    }
    if (!data.coordinates.length) return;
    map.addSource(source, { type: 'geojson', data });
    const route = source === 'planned';
    const before = route && map.getLayer('walk-case') ? 'walk-case' : undefined;
    const colours = getComputedStyle(document.documentElement);
    for (const [id, colour, far, near] of [
        [source + '-case', '--ring', 4, 8],
        [source, route ? '--follow' : '--route', 2, 5],
    ] as const)
        map.addLayer(
            {
                id,
                type: 'line',
                source,
                layout: { 'line-cap': 'round', 'line-join': 'round' },
                paint: {
                    'line-color': colours.getPropertyValue(colour).trim(),
                    'line-width': ['interpolate', ['linear'], ['zoom'], 9, far, 13, near],
                    ...(route && id === source && { 'line-dasharray': [2, 2] }),
                },
            },
            before,
        );
}

function drawRoute() {
    if (!ready) return;
    path('planned', planned.value ? props.route : []);
    if (framed) fit();
}

function draw() {
    if (!map || !ready) return;
    const changed = drawn !== props.lines;
    if (changed) {
        drawn = props.lines;
        path('walk', props.lines);
    }
    const pos = props.position;
    if (framed && changed) fit();
    cancelAnimationFrame(frame);
    if (!pos) {
        marker?.remove();
        marker = undefined;
        follow.value = false;
        return;
    }
    const xy: XY = [pos.lon, pos.lat];
    const from = marker?.getLngLat();
    if (!marker) {
        const dot = document.createElement('div');
        dot.className = 'walk-dot';
        marker = new engine.Marker({ element: dot }).setLngLat(xy).addTo(map);
    }
    // Interpolate only on a measured, uninterrupted leg. Never animate across a hidden gap.
    const tail = props.lines.at(-1);
    const prev = tail?.at(-2);
    if (
        from &&
        prev &&
        prev[0] === from.lng &&
        prev[1] === from.lat &&
        tail?.at(-1)?.[0] === xy[0] &&
        tail.at(-1)?.[1] === xy[1] &&
        !reducedMotion()
    ) {
        const start = performance.now();
        function tick(now: number) {
            const f = Math.min(1, (now - start) / PANE_MS);
            marker?.setLngLat([prev![0] + (xy[0] - prev![0]) * f, prev![1] + (xy[1] - prev![1]) * f]);
            if (f < 1) frame = requestAnimationFrame(tick);
        }
        frame = requestAnimationFrame(tick);
    } else marker.setLngLat(xy);
    if (follow.value) center();
}

/**
 * Where the walker is, for the words about the map: the nearest name on it, and where that is on the planned route. Worked out
 * anew when somebody comes to the map or the walker has come some way, and not for each position. It is the canvas's description
 * and no live region, so it is read when it is asked for.
 */
const place = shallowRef<{
    at: XY;
    name: { name: string; awayM: number } | null;
    route: ReturnType<typeof placeOnRoute>;
} | null>(null);
function locate(asked = false) {
    const pos = props.position;
    if (!pos) return void (place.value = null);
    const at: XY = [pos.lon, pos.lat];
    const route = planned.value ? placeOnRoute(props.route, at) : null;
    const before = place.value;
    const moved = !before || metresApart(before.at, at) >= TOLD_ANEW_M;
    const strayed = !before?.route !== !route || !before?.route?.awayM !== !route?.awayM;
    if (!asked && !moved && !strayed && before.name) return;
    place.value = { at, name: map && ready ? engine.nameNear(map, at) : null, route };
}
const about = computed(() => {
    if (!place.value) return t('walk.place.none');
    const { at, name, route } = place.value;
    const degrees = (value: number) => number(value, { maximumFractionDigits: 3 });
    const way = (metres: number) => wayText(metres, number);
    return [
        name
            ? t('map.live.place.near', { distance: way(name.awayM), place: name.name })
            : t('map.live.place.at', { lat: degrees(at[1]), lon: degrees(at[0]) }),
        !route
            ? ''
            : route.awayM
              ? t('walk.place.off', { distance: way(route.awayM) })
              : route.alongM === null
                ? t('walk.place.on')
                : t('walk.place.along', { distance: way(route.alongM), length: way(route.lengthM) }),
    ]
        .filter(Boolean)
        .join(' ');
});
watch([() => props.position, () => props.route, planned], () => locate(), { immediate: true });

watch(
    () => i18n.locale,
    () => {
        if (map && host.value) engine.nameMap(host.value, i18n.locale);
    },
);
watch(details, applyDetails);
watch(layer, changeLayer);
watch([() => props.route, planned], drawRoute);
watch(
    () => [props.lines, props.position],
    () => {
        // A reading that came says that the network works.
        retry.soon();
        draw();
    },
);
/** The map's code or its style can be lost while the readings, which are tiny, still arrive. */
const retry = createRetry(start);
let starting = false;
async function start() {
    if (map || starting) return;
    starting = true;
    let outdoor: StyleJson;
    try {
        [engine, outdoor] = await inTime(Promise.all([import('../map/live'), fetchStyle()]));
    } catch {
        // The sentence stands until the map is there, so that it is not read aloud at every try.
        failed.value = true;
        return retry.failed();
    } finally {
        starting = false;
    }
    if (!host.value) return;
    retry.dispose();
    failed.value = false;
    // The credits' box is in the part that the sentence stood in for.
    await nextTick();
    try {
        make(outdoor);
    } catch {
        // No WebGL: another try would end the same way.
        failed.value = true;
    }
}

function make(outdoor: StyleJson) {
    if (!host.value) return;
    outdoorStyle = style = engine.liveStyle(outdoor, props.tilesUrl, location.origin);
    terrain = engine.terrainOf(outdoor, props.tilesUrl, location.origin);
    engine.registerProtocols();
    map = new engine.Map({
        container: host.value,
        style,
        center: [10, 61],
        zoom: 6,
        attributionControl: props.satelliteEnabled ? false : { compact: true },
    });
    engine.nameMap(host.value, i18n.locale);
    const canvas = host.value.querySelector('canvas');
    canvas?.setAttribute('aria-describedby', 'walk-map-about');
    canvas?.addEventListener('focus', () => locate(true));
    // The names are there once the map has been drawn.
    map.on('idle', () => locate());
    engine.watchLostTiles(map, { terrain: terrain.tiles, satelliteAllowed });
    // Having a listener keeps MapLibre from writing every error to the console; a lost tile is expected, the rest is logged.
    map.on('error', (event) => {
        if (!engine.isLostTile(event)) console.error(event.error);
    });
    if (credits.value) {
        attribution = new engine.AttributionControl({ compact: false });
        credits.value.replaceChildren(attribution.onAdd(map));
    } else {
        map.once('load', () => {
            if (host.value) engine.compactPreviewCredits(host.value);
        });
    }
    map.on('movestart', (event) => {
        if (event.originalEvent) framed = follow.value = false;
    });
    map.on('zoom', () => {
        if (!map) return;
        atMin.value = map.getZoom() <= map.getMinZoom() + 0.01;
        atMax.value = map.getZoom() >= map.getMaxZoom() - 0.01;
    });
    map.on('rotate', () => (bearing.value = map?.getBearing() ?? 0));
    // MapLibre observes the canvas host. Keep the whole walk in a resized pane until the visitor takes the camera.
    map.on('resize', () => {
        if (framed) fit();
    });
    // Draw as soon as the style exists, even on a slow basemap connection.
    map.on('style.load', () => {
        if (!map) return;
        ready = true;
        if (details.contours || !details.huts || !details.peaks) applyDetails();
        draw();
        drawRoute();
    });
    if (layer.value === 'satellite') void changeLayer(layer.value);
}

onMounted(() => {
    if (props.satelliteEnabled) window.addEventListener('storage', permissionChanged);
    void start();
    void loadPad();
});
onBeforeUnmount(() => {
    window.removeEventListener('storage', permissionChanged);
    retry.dispose();
    stopContours?.();
    attribution?.onRemove();
    cancelAnimationFrame(frame);
    marker?.remove();
    map?.remove();
    map = undefined;
});
</script>
<template>
    <section class="walk-map" :class="{ expanded: full }" :aria-label="t('walk.map')" @keydown.esc.stop="escape">
        <div ref="host" class="walk-canvas"></div>
        <p id="walk-map-about" class="sr-only" data-testid="walk-map-about">{{ about }}</p>
        <p v-if="failed" role="alert">{{ t('walk.map_failed') }}</p>
        <div v-else class="walk-tools">
            <div ref="layerBox" @focusout="focusOut">
                <button
                    ref="trigger"
                    type="button"
                    data-testid="walk-layers"
                    :title="t('walk.layers')"
                    :aria-label="t('walk.layers')"
                    :aria-expanded="layers"
                    aria-controls="walk-layers-menu"
                    @click="layers = !layers"
                >
                    <AppIcon name="layers" :size="21" />
                </button>
                <div
                    v-if="shown"
                    id="walk-layers-menu"
                    ref="panel"
                    class="walk-layers comes from-button"
                    :inert="leaving"
                    role="group"
                    :aria-label="t('walk.layers')"
                >
                    <div v-if="satelliteEnabled" class="walk-bases">
                        <button
                            type="button"
                            data-testid="walk-layer-outdoor"
                            :aria-pressed="layer === 'outdoor'"
                            @click="chooseLayer(picker, 'outdoor')"
                        >
                            <AppIcon name="mountain-snow" />{{ t('map.layers.outdoor') }}
                        </button>
                        <button
                            type="button"
                            data-testid="walk-layer-satellite"
                            aria-describedby="walk-satellite-notice"
                            :aria-pressed="layer === 'satellite'"
                            @click="chooseLayer(picker, 'satellite')"
                        >
                            <AppIcon name="globe" />{{ t('map.layers.satellite') }}
                        </button>
                        <SatellitePrivacy
                            id="walk-satellite-notice"
                            class="col-span-full"
                            data-testid="map-satellite-notice"
                        />
                    </div>
                    <button
                        v-if="route.length"
                        type="button"
                        data-testid="walk-planned-route"
                        role="switch"
                        :aria-checked="planned"
                        @click="planned = !planned"
                    >
                        <AppIcon name="route" />
                        <span>{{ t('walk.planned_route') }}</span>
                        <i aria-hidden="true"></i>
                    </button>
                    <button
                        v-for="item in switches"
                        :key="item.key"
                        type="button"
                        :data-testid="'walk-' + item.key"
                        role="switch"
                        :aria-checked="details[item.key]"
                        @click="details[item.key] = !details[item.key]"
                    >
                        <AppIcon :name="item.icon" />
                        <span>{{ item.label }}</span>
                        <i aria-hidden="true"></i>
                    </button>
                    <button type="button" data-testid="walk-pad" role="switch" :aria-checked="pad" @click="switchPad">
                        <AppIcon name="move" />
                        <span>{{ t('map.pad.switch') }}</span>
                        <i aria-hidden="true"></i>
                    </button>
                </div>
            </div>
            <button
                type="button"
                data-testid="walk-zoom-in"
                :title="t('map.tools.zoom_in')"
                :aria-label="t('map.tools.zoom_in')"
                :disabled="atMax"
                @click="zoom('zoomIn')"
            >
                <AppIcon name="plus" :size="21" />
            </button>
            <button
                type="button"
                data-testid="walk-zoom-out"
                :title="t('map.tools.zoom_out')"
                :aria-label="t('map.tools.zoom_out')"
                :disabled="atMin"
                @click="zoom('zoomOut')"
            >
                <AppIcon name="minus" :size="21" />
            </button>
            <button
                v-if="position"
                type="button"
                data-testid="walk-follow"
                :title="t('walk.follow')"
                :aria-label="t('walk.follow')"
                :aria-pressed="follow"
                @click="follow ? (follow = false) : center()"
            >
                <AppIcon :name="follow ? 'locate-fixed' : 'locate'" :size="21" />
            </button>
            <button
                type="button"
                data-testid="walk-fit"
                :title="t('walk.fit')"
                :aria-label="t('walk.fit')"
                @click="fit"
            >
                <AppIcon name="scan" :size="21" />
            </button>
            <button
                type="button"
                data-testid="walk-full"
                :title="t('walk.full')"
                :aria-label="t('walk.full')"
                :aria-pressed="full"
                @click="full = !full"
            >
                <AppIcon :name="full ? 'minimize-2' : 'maximize-2'" :size="21" />
            </button>
        </div>
        <div v-if="padShown && !failed" ref="padPart" class="walk-pad comes from-right" :inert="padLeaves">
            <component
                :is="Pad"
                :bearing="bearing"
                :at-min-zoom="atMin"
                :at-max-zoom="atMax"
                @pan="pan"
                @turn="turn"
                @zoom="(way: number) => zoom(way > 0 ? 'zoomIn' : 'zoomOut')"
            />
        </div>
        <div v-if="satelliteEnabled && !failed" class="walk-credits">
            <div
                v-show="creditOpen && !layers"
                ref="creditBox"
                class="walk-credits-box"
                role="group"
                :aria-label="t('map.credits.label')"
                data-testid="walk-credits-box"
            >
                <div ref="credits"></div>
                <button type="button" class="btn outline" data-testid="walk-credits-ok" @click="closeCredits">
                    {{ t('map.credits.ok') }}
                </button>
            </div>
            <button
                v-show="!creditOpen || layers"
                type="button"
                ref="creditLine"
                class="walk-credit-line"
                :title="t('map.credits.label')"
                data-testid="walk-credits-button"
                @click="creditOpen = true"
            >
                <span>{{ satellite ? t('map.credits.satellite') : t('map.credits.outdoor') }}</span>
            </button>
        </div>
    </section>
</template>
