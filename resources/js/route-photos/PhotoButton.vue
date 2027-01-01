<script setup lang="ts">
// Public previews and amendment editors load markers. The uploader’s pending pins use account-bound reads.
import type { PhotoMarker } from './client';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useDialogDraft } from '../dialog-draft';
import type { PhotoDraft } from './RoutePhotos.vue';
import { hasAccountHint } from '../account';
import { giveFocus, holdFocus } from '../focus';
import { useI18n } from '../i18n';
import { onRouteDecided } from '../routes/decided';
import { placeOnRoute } from '../trips/route-place';
import PhotoIcon from './PhotoIcon.vue';
import type { TripMap } from '../map/trip-map';
import type { MapView } from '../map/view';
import { useMarks } from './marks';
import { atMarker } from './place';
import type { PhotoPin } from './markers';
import type { Photo, PhotoTarget, Suggested } from './client';
import type { PhotoRoute } from './prepare';
import type { XY } from '../trips/public-walk';

const props = defineProps<{
    target?: PhotoTarget;
    route: () => PhotoRoute | Promise<PhotoRoute>;
    view?: MapView;
    title?: string;
    editing?: boolean;
    admin?: boolean;
    /** The route itself waits for a reviewer, and has no public photos. */
    waiting?: boolean;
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
// The gallery unmounts between visits. Keep the local selection with the button on this route.
const drafts = useDialogDraft<PhotoDraft>(reset);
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
/**
 * How far along the route the photos are that nobody has described, for their names in the card and on the map. The geometry is
 * read only where the route is at hand, and only for those: it can be long.
 */
const along = computed(() => {
    const known = new Map<string, number>();
    const unsaid = published.value.filter(
        ({ method, place_kind, description }) => method && !place_kind && !description,
    );
    const path = props.preview && unsaid.length ? props.route() : undefined;
    if (!path || !('lines' in path)) return known;
    for (const { id, lon, lat } of unsaid) {
        const place = placeOnRoute(path.lines as XY[][], [lon!, lat!]);
        if (place && place.alongM !== null) known.set(id, place.alongM);
    }
    return known;
});
const highlighted = ref<string>();
const refresh = ref(0);
const decided = ref(0);
const { marks, celebrate, forget } = useMarks(() => show(published.value));
let markers: typeof import('./markers') | undefined;
/** What can have the focus when the thumbnail or the marker that had it is gone: the album, or what leads to it. */
const ENTRIES = [
    '.photo-carousel .photo-row button',
    '[data-testid="open-route-photos"]',
    '[data-testid="route-more"]',
];
function show(photos: Photo[]) {
    // Nobody else's: in the editor the button is made anew after every step, while "Undo" waits for its focus.
    const held = document.activeElement;
    if (held?.closest('.photo-carousel, .photo-anchor')) void holdFocus(held, nextTick(), ENTRIES);
    published.value = photos;
    pins.value = photos.length ? markers!.publicPins(photos, marks.value) : [];
}
/** Places in a version that waits for a reviewer, for its sender and for an admin. `undefined` until somebody may know. */
const suggested = shallowRef<Suggested[]>();
/** What only an account may see goes with the check of that account. */
function conceal() {
    forget();
    suggested.value = undefined;
}
defineExpose({
    open: () => open(),
    published,
    suggested,
    marks,
    Carousel,
    busy,
    failed,
    openPlace: (place: PhotoMarker, id?: string) => open(id ? [id] : undefined, id, place),
});
onBeforeUnmount(
    onRouteDecided(({ id, polled }) => {
        if (props.target?.kind !== 'route' || props.target.id !== id || props.editing) return;
        // Without a socket only somebody who sees something in review here asks again.
        const waits = suggested.value?.length || published.value.some((photo) => photo.review === 'pending');
        if (polled && !waits) return;
        decided.value++;
        refresh.value++;
    }),
);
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
            drafts.reset();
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
function closed() {
    route.value = undefined;
    void nextTick(() => giveFocus(ENTRIES));
}
function locate(point: PhotoPin & Pick<Photo, 'place_kind'>) {
    props.editor?.focusPlace(point, new MouseEvent('click'));
    const camera = props.view?.camera();
    if (camera) props.view?.setCamera({ ...camera, lon: point.lon, lat: point.lat, zoom: Math.max(16, camera.zoom) });
    // The place already has its own icon. Zoom to it without covering it with a second pin.
    focused.value = point.place_kind ? undefined : point;
}

// A map can arrive after its deep-linked preview. Never replay a late answer on another selection.
watch(
    [() => props.target?.id, () => props.target?.revision, refresh, () => props.admin, () => props.waiting],
    async ([id, , , admin], [before, , , wasAdmin], cleanup) => {
        // Read again, the photos stay where they are until the answer is here.
        const quiet = !!(published.value.length || suggested.value?.length) && id === before && admin === wasAdmin;
        if (!quiet) {
            conceal();
            highlighted.value = undefined;
            show([]);
        }
        const target = props.target;
        const may = props.preview;
        if (target?.kind !== 'route' || !id) return;
        if (!props.editing && (!props.view || (!may && !refresh.value))) return;
        const request = new AbortController();
        cleanup(() => request.abort());
        try {
            const { publicPhotos, pendingAlbum, PhotoCarousel } = (markers = await import('./markers'));
            if ((may && !(await may())) || request.signal.aborted) return;
            // The approval of a new version refuses the old one's list before the page has the new version. That says nothing
            // of the account: what it may see is still asked for, and the public photos stay until they are read again.
            const open = await (props.waiting ? Promise.resolve([]) : publicPhotos(target, request.signal)).catch(
                (error) => {
                    if (!quiet) throw error;
                },
            );
            if (request.signal.aborted) return;
            let photos = open ?? published.value.filter((photo) => photo.review !== 'pending');
            if (props.admin || hasAccountHint() || arrivals.size) {
                const retire = () => {
                    if (request.signal.aborted) return;
                    request.abort();
                    conceal();
                    show([]);
                    focused.value = undefined;
                };
                const { photos: pending, places } = await pendingAlbum(target, request.signal, retire, props.admin);
                if (request.signal.aborted) return;
                suggested.value = places;
                if (!open && places) return;
                const ids = new Set(pending.map((photo) => photo.id));
                photos = [...pending, ...photos.filter((photo) => !ids.has(photo.id))];
            }
            if (request.signal.aborted || (may && !(await may())) || request.signal.aborted) return;
            if (may) Carousel.value = PhotoCarousel;
            // Put a new photo on top when it shares a marker with an earlier upload.
            const order = new Map(published.value.map((photo, i) => [photo.id, i]));
            const place = (photo: Photo) => (arrivals.has(photo.id) ? -2 : (order.get(photo.id) ?? -1));
            photos.sort((a, b) => place(a) - place(b));
            const waited = new Set(published.value.flatMap((photo) => (photo.review === 'pending' ? [photo.id] : [])));
            celebrate(photos.flatMap(({ id, review }) => (review !== 'pending' && waited.has(id) ? [id] : [])));
            show(photos);
        } catch {
            // The line and its controls work offline. The gallery has its own error and retry. What only an account may
            // see goes with the check of that account.
            if (!quiet || request.signal.aborted) return;
            suggested.value = undefined;
            show(published.value.filter((photo) => photo.review !== 'pending'));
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
let drawing = 0;
let drawn: { map: unknown; point?: PhotoPin; layer: ReturnType<typeof import('./markers').showPins> } | undefined;
function erase() {
    drawing++;
    drawn?.layer();
    drawn = undefined;
}
onBeforeUnmount(erase);
watch(
    [() => props.view?.live()?.map ?? editorMap.value, focused, pins, along],
    async ([map, point, placed, metres]) => {
        if (!map?.project || !map.getContainer || (!point && !placed.length)) return erase();
        const all = placed.map((pin) => ({ ...pin, alongM: metres.get(pin.id) }));
        // A group uses its first photo as the cover. Keep the chosen point first at every zoom.
        const visible = point
            ? [{ ...all.find((pin) => pin.id === point.id), ...point }, ...all.filter((pin) => pin.id !== point.id)]
            : all;
        // The same markers change in place, so that a colour eases into the next.
        if (drawn?.map === map && drawn.point === point) {
            drawn.layer.update(visible, arrivals);
            arrivals = new Set();
            return;
        }
        const redrawn = drawn?.map === map;
        erase();
        const mine = drawing;
        const layer = await import('./markers').catch(() => null);
        if (mine !== drawing || !layer) return;
        // What a route opens with comes softly. Drawn anew for a chosen point, only what was just sent does.
        const fresh = redrawn ? arrivals : new Set(visible.map((pin) => pin.id));
        drawn = { map, point, layer: layer.showPins(map, visible, !!point, locale, open, fresh) };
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
        :marks="marks"
        :busy="busy"
        :along="along"
        :place="(photo: Photo) => target?.places?.find((place) => atMarker(photo, place))?.name"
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
        :aria-disabled="busy || undefined"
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
        :drafts="drafts"
        :route="route"
        :target="marker ? { ...target, place: marker } : target"
        :title="marker?.name ?? title"
        :amending="editing && target.kind === 'route'"
        :can-locate="!marker && (!!view || !!editor)"
        :marks="marks"
        :album="published"
        :decided="decided"
        :reviews="admin ? published.filter((photo) => photo.forReview) : undefined"
        :initial-ids="initialIds"
        :selected-id="selectedId"
        @changed="changed"
        @locate="locate"
        @close="closed"
    />
</template>
