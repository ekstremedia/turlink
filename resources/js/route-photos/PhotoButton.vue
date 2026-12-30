<script setup lang="ts">
// Only a selected public preview asks for its markers. The gallery and private photos wait for a press.
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from '../i18n';
import type { TripMap } from '../map/trip-map';
import type { MapView } from '../map/view';
import type { PhotoPin } from './markers';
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
    /** Permission to load public markers for the current map preview, including a collapsed one. */
    preview?: () => Promise<boolean>;
}>();
const emit = defineEmits<{ save: []; reveal: [] }>();
const locale = useI18n();
const { t } = locale;
const busy = ref(false);
const failed = ref(false);
const Gallery = shallowRef<typeof import('./RoutePhotos.vue').default>();
const route = shallowRef<PhotoRoute>();
let turn = 0;
const initialIds = shallowRef<string[]>();
const focused = shallowRef<PhotoPin>();
const pins = shallowRef<PhotoPin[]>([]);
const refresh = ref(0);
function reset() {
    turn++;
    focused.value = undefined;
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
async function open(ids?: string[]) {
    if (busy.value || route.value) return;
    if (ids && props.preview) emit('reveal');
    initialIds.value = ids;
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
function locate(point: PhotoPin) {
    props.editor?.focusPlace(point, new MouseEvent('click'));
    const camera = props.view?.camera();
    if (camera) props.view?.setCamera({ ...camera, lon: point.lon, lat: point.lat, zoom: Math.max(16, camera.zoom) });
    focused.value = point;
}

// A map can arrive after its deep-linked preview. Never replay a late answer on another selection.
watch(
    [() => props.preview && props.target?.id, () => props.target?.revision, refresh],
    async ([id], _, cleanup) => {
        pins.value = [];
        const target = props.target;
        const may = props.preview;
        if (!id || !may || !props.view || target?.kind !== 'route') return;
        const request = new AbortController();
        cleanup(() => request.abort());
        try {
            const { publicPhotos, publicPins } = await import('./markers');
            if (!(await may()) || request.signal.aborted) return;
            const photos = await publicPhotos(target, request.signal);
            if (!request.signal.aborted && (await may()) && !request.signal.aborted) pins.value = publicPins(photos);
        } catch {
            // The line and its controls work offline. The gallery has its own error and retry.
        }
    },
    { immediate: true },
);

watch(
    [() => props.view?.live()?.map ?? props.editor?.viewer.getMap(), focused, pins],
    async ([map, point, all], _, cleanup) => {
        if (!map?.project || !map.getContainer || (!point && !all.length)) return;
        let gone = false;
        let remove: (() => void) | undefined;
        cleanup(() => {
            gone = true;
            remove?.();
        });
        const layer = await import('./markers').catch(() => null);
        if (!gone && layer) remove = layer.showPins(map, point ? [point] : all, !!point, locale, open);
    },
    { immediate: true },
);
</script>

<template>
    <button
        type="button"
        :class="editing ? 'walk-action' : 'btn outline'"
        :disabled="busy"
        aria-haspopup="dialog"
        data-testid="open-route-photos"
        @click="open()"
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
        :initial-ids="initialIds"
        @changed="refresh++"
        @locate="locate"
        @close="route = undefined"
    />
</template>
