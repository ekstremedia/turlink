<script setup lang="ts">
// Public previews and amendment editors load markers. The uploader’s pending pins use account-bound reads.
import type { PhotoMarker } from './client';
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { hasAccountHint } from '../account';
import { useI18n } from '../i18n';
import PhotoIcon from './PhotoIcon.vue';
import type { TripMap } from '../map/trip-map';
import type { MapView } from '../map/view';
import type { PhotoPin } from './markers';
import type { Photo, PhotoTarget } from './client';
import type { PhotoRoute } from './prepare';

const props = defineProps<{
    target?: PhotoTarget;
    route: () => PhotoRoute | Promise<PhotoRoute>;
    view?: MapView;
    title?: string;
    editing?: boolean;
    admin?: boolean;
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
const Carousel = shallowRef<typeof import('./PhotoCarousel.vue').default>();
const published = shallowRef<Photo[]>([]);
const marker = shallowRef<PhotoMarker>();
const selectedId = ref<string>();
const initialIds = shallowRef<string[]>();
const focused = shallowRef<PhotoPin>();
const pins = shallowRef<PhotoPin[]>([]);
const highlighted = ref<string>();
defineExpose({
    open: () => open(),
    published,
    Carousel,
    busy,
    failed,
    openPlace: (place: PhotoMarker, id?: string) => open(id ? [id] : undefined, id, place),
});
const refresh = ref(0);
let arrivals = new Set<string>();
function changed(added: Photo[] = []) {
    arrivals = new Set(added.map((item) => item.id));
    refresh.value++;
}
function reset() {
    turn++;
    highlighted.value = undefined;
    focused.value = undefined;
    route.value = undefined;
    failed.value = busy.value = false;
}
onBeforeUnmount(reset);
watch(
    () => [props.target?.id, props.target?.revision] as const,
    (now, old) => {
        if (now[0] !== old[0] || now[1] !== old[1]) {
            reset();
            refresh.value = 0;
            arrivals.clear();
        }
    },
);
async function open(ids?: string[], selected?: string, place?: PhotoMarker) {
    if (busy.value || route.value) return;
    if (ids && props.preview && !place) emit('reveal');
    marker.value = place;
    initialIds.value = ids;
    selectedId.value = selected;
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
function locate(point: PhotoPin & Pick<Photo, 'place_kind'>) {
    props.editor?.focusPlace(point, new MouseEvent('click'));
    const camera = props.view?.camera();
    if (camera) props.view?.setCamera({ ...camera, lon: point.lon, lat: point.lat, zoom: Math.max(16, camera.zoom) });
    // The place already has its own icon. Zoom to it without covering it with a second pin.
    focused.value = point.place_kind ? undefined : point;
}

// A map can arrive after its deep-linked preview. Never replay a late answer on another selection.
watch(
    [() => props.target?.id, () => props.target?.revision, refresh, () => props.admin],
    async ([id], _, cleanup) => {
        highlighted.value = undefined;
        pins.value = [];
        published.value = [];
        const target = props.target;
        const may = props.preview;
        if (target?.kind !== 'route' || !id) return;
        if (!props.editing && (!props.view || (!may && !refresh.value))) return;
        const request = new AbortController();
        cleanup(() => request.abort());
        try {
            const { publicPhotos, pendingPhotos, publicPins, PhotoCarousel } = await import('./markers');
            if ((may && !(await may())) || request.signal.aborted) return;
            let photos = await publicPhotos(target, request.signal);
            if (request.signal.aborted) return;
            if (props.admin || hasAccountHint() || arrivals.size) {
                const retire = () => {
                    if (request.signal.aborted) return;
                    request.abort();
                    published.value = [];
                    pins.value = [];
                    focused.value = undefined;
                };
                const pending = await pendingPhotos(target, request.signal, retire, props.admin);
                const ids = new Set(pending.map((photo) => photo.id));
                photos = [...pending, ...photos.filter((photo) => !ids.has(photo.id))];
            }
            if (request.signal.aborted || (may && !(await may())) || request.signal.aborted) return;
            if (may) Carousel.value = PhotoCarousel;
            // Put a new photo on top when it shares a marker with an earlier upload.
            photos.sort((a, b) => Number(arrivals.has(b.id)) - Number(arrivals.has(a.id)));
            published.value = photos;
            pins.value = publicPins(photos);
        } catch {
            // The line and its controls work offline. The gallery has its own error and retry.
        }
    },
    { immediate: true },
);

// getMap() alone is not reactive. The album may arrive before the editor creates its map.
const editorMap = shallowRef<import('maplibre-gl').Map>();
watch(
    () => props.editor,
    (editor, _, cleanup) => {
        editorMap.value = undefined;
        if (editor) cleanup(editor.viewer.onStyleLoad(({ map }) => (editorMap.value = map)));
    },
    { immediate: true },
);
watch(
    [() => props.view?.live()?.map ?? editorMap.value, focused, pins],
    async ([map, point, all], _, cleanup) => {
        if (!map?.project || !map.getContainer || (!point && !all.length)) return;
        let gone = false;
        let remove: (() => void) | undefined;
        cleanup(() => {
            gone = true;
            remove?.();
        });
        const layer = await import('./markers').catch(() => null);
        if (gone || !layer) return;
        // A group uses its first photo as the cover. Keep the chosen point first at every zoom.
        const visible = point ? [point, ...all.filter((pin) => pin.id !== point.id)] : all;
        remove = layer.showPins(map, visible, !!point, locale, open, arrivals);
        arrivals = new Set();
    },
    { immediate: true },
);
watch([highlighted, () => props.view?.live()?.map, route], async ([id, map, gallery], _, cleanup) => {
    const pin = pins.value.find((item) => item.id === id);
    if (!map || !pin || gallery) return;
    let gone = false;
    let remove: (() => void) | undefined;
    cleanup(() => {
        gone = true;
        remove?.();
    });
    const layer = await import('./markers');
    if (!gone) remove = layer.highlightPin(map, pin);
});
</script>

<template>
    <component
        v-if="Carousel && published.length"
        :is="Carousel"
        :photos="published"
        :busy="busy"
        @highlight="highlighted = $event"
        @open="
            open(
                published.map((item) => item.id),
                $event,
            )
        "
    />
    <button
        v-else-if="!preview"
        type="button"
        :class="editing ? 'walk-action' : 'btn outline'"
        :disabled="busy"
        aria-haspopup="dialog"
        data-testid="open-route-photos"
        @click="open()"
    >
        <PhotoIcon />
        {{ t('photos.button') }}
    </button>
    <p v-if="failed" role="alert">{{ t('photos.failed') }}</p>
    <component
        v-if="Gallery && route && target"
        :is="Gallery"
        :route="route"
        :target="marker ? { ...target, place: marker } : target"
        :title="marker?.name ?? title"
        :amending="editing && target.kind === 'route'"
        :can-locate="!marker && (!!view || !!editor)"
        :reviews="admin ? published.filter((photo) => photo.forReview) : undefined"
        :initial-ids="initialIds"
        :selected-id="selectedId"
        @changed="changed"
        @locate="locate"
        @close="route = undefined"
    />
</template>
