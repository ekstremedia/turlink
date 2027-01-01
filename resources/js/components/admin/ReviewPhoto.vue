<script setup lang="ts">
// Fetch the submitted pin and the currently public line only while this photo is being inspected.
import { computed, onMounted, ref, shallowRef } from 'vue';
import PlaceIcon from '../PlaceIcon.vue';
import { placeKind as symbol } from '../../place-icons';
import { adminRequest, LINE_TIMEOUT_MS } from '../../admin-requests';
import { useI18n } from '../../i18n';
import { BROWSER_MAP } from '../../map-address';
import { distanceKmText, metresText } from '../../record/format';
import type PhotoMap from '../../route-photos/PhotoMap.vue';
import type { PhotoRoute, PhotoPlace, positioner } from '../../route-photos/prepare';

const props = defineProps<{
    photo: string;
    route: string;
    title: string;
    placeKind?: string;
    /** What the sender says the photo shows. It is published with it. */
    description?: string;
    saved?: { along_m: number; revision: string } | null;
}>();
const { t, path, number } = useI18n();
const location = shallowRef<PhotoRoute & { lon: number; lat: number; title?: string; place?: string }>();
const mapComponent = shallowRef<typeof PhotoMap>();
const emit = defineEmits<{ move: [correction: { along_m: number; revision: string } | null] }>();
let revision: string;
const tool = shallowRef<Awaited<ReturnType<typeof positioner>>>();
const original = shallowRef<PhotoPlace | null>();
const moved = shallowRef<PhotoPlace | null>(null);
const active = computed(() => moved.value ?? original.value);
const distance = computed(() => {
    const place = active.value;
    return place
        ? t('community.photos.distance', {
              distance: place.alongM < 1000 ? metresText(place.alongM, number) : distanceKmText(place.alongM, number),
          })
        : '';
});
function move(place: PhotoPlace | null) {
    moved.value = place;
    emit('move', place ? { along_m: place.alongM, revision } : null);
}
function pick(point: Pick<PhotoPlace, 'lat' | 'lon'>) {
    const place = tool.value?.nearest(point);
    if (place) move(place);
}
function slide(event: Event) {
    const place = tool.value?.at((event.target as HTMLInputElement).valueAsNumber);
    if (place) move(place);
}
const failed = ref(false);
onMounted(async () => {
    const answer = await adminRequest('POST', path('/admin/reviews/details'), { photo: props.photo }, LINE_TIMEOUT_MS);
    const point = answer.data;
    if (answer.status !== 200 || !point?.lines?.length || !Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
        failed.value = true;
        return;
    }
    const gallery = await import('../../route-photos/RoutePhotos.vue').catch(() => undefined);
    if (!gallery) {
        failed.value = true;
        return;
    }
    mapComponent.value = gallery.PlacementMap;
    location.value = { lines: point.lines, lon: point.lon, lat: point.lat, title: point.title, place: point.place };
    // A place may be off the route. Its exact pin belongs to the place, even during review.
    if (props.saved && (props.placeKind || props.saved.revision !== point.revision)) move(null);
    if (props.placeKind || typeof point.revision !== 'string') return;
    revision = point.revision;
    try {
        tool.value = await gallery.measurePlacement(location.value);
        original.value = tool.value.nearest(location.value);
        // A distance on a revised line can put the photo in a different place.
        if (props.saved?.revision === revision) move(tool.value.at(props.saved.along_m));
    } catch {
        // The actual pin remains useful even when the distance calculator is unavailable.
    }
});
</script>

<template>
    <div class="review-photo-pair">
        <img class="review-photo" :src="path('/admin/reviews/photos/' + photo)" :alt="title" />
        <component
            :is="mapComponent"
            v-if="location"
            :lines="location.lines"
            :point="moved ?? location"
            :t="t"
            review
            @pick="pick"
        />
        <div role="status" class="empty:absolute">
            <p v-if="!location">{{ t(failed ? 'admin.reviews.position_failed' : 'admin.reviews.loading') }}</p>
        </div>
    </div>
    <p v-if="description" class="review-prose">{{ description }}</p>
    <div class="review-meta">
        <a class="admin-link" :href="path(BROWSER_MAP) + '?r=' + route" target="_blank" rel="noopener noreferrer">{{
            location?.title || title
        }}</a>
        <strong v-if="placeKind" class="review-marker">
            <PlaceIcon :kind="placeKind" badge />
            {{ location?.place?.trim() || t(`trip.story.${symbol(placeKind)}`) }}
        </strong>
        <strong v-if="distance">{{ distance }}</strong>
        <slot />
    </div>
    <div v-if="tool && active" class="review-placement">
        <label for="review-position">{{ t('community.photos.place_map') }}</label>
        <input
            id="review-position"
            type="range"
            min="0"
            :max="tool.lengthM"
            step="any"
            :value="active.alongM"
            :aria-valuetext="distance"
            @input="slide"
        />
        <button v-if="moved" type="button" class="btn outline" @click="move(null)">
            {{ t('admin.reviews.reset_pin') }}
        </button>
    </div>
</template>

<style scoped>
.review-placement {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
}
.review-placement input {
    flex: 1 1 220px;
    min-height: 44px;
    accent-color: var(--accent);
}

.review-photo-pair {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
    gap: 12px;
}
.review-photo-pair > :is(img, .photo-map) {
    height: clamp(260px, 48dvh, 500px);
}
.review-photo-pair + .review-prose {
    margin-top: 10px;
}
/* Leave room for the decision bar even when the two previews stack. */
@media (max-width: 784px) {
    .review-photo-pair > :is(img, .photo-map) {
        height: clamp(190px, calc(45dvh - 96px), 340px);
    }
}
@media (min-width: 580px) and (max-height: 480px) {
    .review-photo-pair {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .review-photo-pair > :is(img, .photo-map) {
        height: clamp(160px, calc(91dvh - 164px), 260px);
    }
}
</style>
