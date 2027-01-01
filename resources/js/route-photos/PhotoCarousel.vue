<script setup lang="ts">
// The public preview shares its thumbnails with the map, including photos without a pin in this row.
import { onBeforeUnmount, onMounted, shallowRef, ref, useTemplateRef } from 'vue';
import AppIcon from '../components/ui/AppIcon.vue';
import { loadCommunityTexts } from '../community';
import { useI18n, type I18n } from '../i18n';
import { thumbnail, type Photo } from './client';
import type { Mark } from './marks';
import { alongText, photoWords } from './words';

defineProps<{
    photos: Photo[];
    busy: boolean;
    marks?: ReadonlyMap<string, Mark>;
    /** What the place a photo is from is called, where that is known. */
    place?: (photo: Photo) => string | undefined;
    /** How many metres along the route a photo is, by its id, where that is known. */
    along?: ReadonlyMap<string, number>;
}>();
const emit = defineEmits<{ open: [id: string]; highlight: [id?: string] }>();
const locale = useI18n();
const words = shallowRef<I18n>();
const frame = useTemplateRef<HTMLElement>('frame');
const track = useTemplateRef<HTMLElement>('track');
const row = useTemplateRef<HTMLElement>('row');
const overflow = ref(false);
const start = ref(true);
const end = ref(false);
let observer: ResizeObserver | undefined;

function measure() {
    if (!frame.value || !track.value || !row.value) return;
    // Measure against the space without arrows so they disappear again when the panel grows.
    overflow.value = row.value.offsetWidth > frame.value.clientWidth;
    const { scrollLeft, clientWidth, scrollWidth } = track.value;
    start.value = scrollLeft < 1;
    end.value = scrollLeft + clientWidth >= scrollWidth - 1;
}

onMounted(() => {
    void loadCommunityTexts(locale)
        .then((texts) => (words.value = texts))
        .catch(() => {});
    observer = new ResizeObserver(measure);
    observer.observe(frame.value!);
    observer.observe(track.value!);
    observer.observe(row.value!);
});
onBeforeUnmount(() => observer?.disconnect());

function step(direction: number) {
    const items = row.value!.children;
    if (items.length < 2) return;
    const distance = items[1]!.getBoundingClientRect().left - items[0]!.getBoundingClientRect().left;
    track.value!.scrollBy({ left: direction * distance });
}
</script>

<template>
    <!-- `aria-disabled`, not `disabled`: an arrow at the end and a photo that is being opened keep the focus. -->
    <div class="photo-carousel" data-testid="photo-carousel" role="group" :aria-label="locale.t('photos.button')">
        <div ref="frame" class="photo-carousel-frame">
            <button
                v-if="overflow"
                type="button"
                class="square"
                :aria-disabled="start || undefined"
                :aria-label="words?.t('community.photos.previous') ?? '‹'"
                @click="start || step(-1)"
            >
                <AppIcon name="chevron-right" class="back" />
            </button>
            <div ref="track" class="photo-track" @scroll="measure">
                <div ref="row" class="photo-row">
                    <button
                        v-for="(photo, i) in photos"
                        :key="photo.id"
                        type="button"
                        aria-haspopup="dialog"
                        :aria-disabled="busy || undefined"
                        @pointerenter="$event.pointerType === 'mouse' && emit('highlight', photo.id)"
                        @pointerleave="emit('highlight')"
                        @focus="emit('highlight', photo.id)"
                        @blur="emit('highlight')"
                        @click="busy || emit('open', photo.id)"
                    >
                        <img
                            :src="thumbnail(photo)"
                            loading="lazy"
                            decoding="async"
                            :alt="
                                words
                                    ? photoWords(words.t, photo, i + 1, photos.length, [
                                          place?.(photo),
                                          alongText(words.t, locale.number, along?.get(photo.id)),
                                      ])
                                    : photo.description || locale.t('photos.button')
                            "
                        />
                        <span
                            v-if="photo.review === 'pending' || marks?.has(photo.id)"
                            class="photo-status"
                            :class="photo.review !== 'pending' && marks?.get(photo.id)"
                            >{{ locale.t(photo.review === 'pending' ? 'photos.pending' : 'photos.approved') }}</span
                        >
                    </button>
                </div>
            </div>
            <button
                v-if="overflow"
                type="button"
                class="square"
                :aria-disabled="end || undefined"
                :aria-label="words?.t('community.photos.next') ?? '›'"
                @click="end || step(1)"
            >
                <AppIcon name="chevron-right" />
            </button>
        </div>
    </div>
</template>
