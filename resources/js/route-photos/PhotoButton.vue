<script setup lang="ts">
// Keep the gallery, camera tools and album requests off the map until someone opens Photos.
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from '../i18n';
import type { TripMap } from '../map/trip-map';
import type { MapView } from '../map/view';
import type { LatLon } from '../record/types';
import type { PhotoTarget } from './client';
import type { PhotoRoute } from './prepare';

const props = defineProps<{
    target?: PhotoTarget;
    route: () => PhotoRoute | Promise<PhotoRoute>;
    view?: MapView;
    title?: string;
    editing?: boolean;
    editor?: TripMap | null;
    start?: boolean;
}>();
const emit = defineEmits<{ save: [] }>();
const { t } = useI18n();
const busy = ref(false);
const failed = ref(false);
const Gallery = shallowRef<typeof import('./RoutePhotos.vue').default>();
const route = shallowRef<PhotoRoute>();
let turn = 0;
let remove: (() => void) | undefined;
function reset() {
    turn++;
    remove?.();
    route.value = undefined;
    failed.value = busy.value = false;
}
onBeforeUnmount(reset);
watch(
    () => [props.target?.id, props.target?.revision] as const,
    (now, old) => {
        if (now[0] !== old[0] || now[1] !== old[1]) reset();
    },
);
async function open() {
    if (!props.target) return emit('save');
    reset();
    const mine = turn;
    busy.value = true;
    try {
        const [module, path] = await Promise.all([import('./RoutePhotos.vue'), props.route()]);
        if (turn !== mine) return;
        Gallery.value = module.default;
        route.value = path;
    } catch {
        if (turn === mine) failed.value = true;
    } finally {
        if (turn === mine) busy.value = false;
    }
}
onMounted(() => {
    if (props.start) void open();
});
function locate(point: LatLon) {
    props.editor?.focusPlace(point, new MouseEvent('click'));
    const camera = props.view?.camera();
    if (camera) props.view?.setCamera({ ...camera, lon: point.lon, lat: point.lat, zoom: Math.max(16, camera.zoom) });
    const map = props.view?.live()?.map ?? props.editor?.viewer.getMap();
    if (!map) return;
    remove?.();
    const dot = document.createElement('span');
    dot.className = 'route-photo-pin';
    dot.dataset.testid = 'route-photo-pin';
    dot.ariaHidden = 'true';
    map.getContainer().append(dot);
    const move = () => {
        const { x, y } = map.project([point.lon, point.lat]);
        dot.style.transform = `translate(${x}px, ${y}px)`;
    };
    move();
    map.on('move', move);
    remove = () => {
        dot.remove();
        map.off('move', move);
        remove = undefined;
    };
}
</script>

<template>
    <button
        type="button"
        :class="editing ? 'walk-action' : 'btn outline'"
        :disabled="busy"
        aria-haspopup="dialog"
        data-testid="open-route-photos"
        @click="open"
    >
        <svg
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            aria-hidden="true"
        >
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <circle cx="8" cy="9" r="1.5" />
            <path d="m3 17 5-4 3 2 5-6 6 7" />
        </svg>
        {{ t('photos.button') }}
    </button>
    <p v-if="failed" role="alert">{{ t('photos.failed') }}</p>
    <component
        v-if="Gallery && route && target"
        :is="Gallery"
        :route="route"
        :target="target"
        :title="title"
        :can-locate="!!view || !!editor"
        @locate="locate"
        @close="route = undefined"
    />
</template>
