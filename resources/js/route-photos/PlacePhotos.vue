<script setup lang="ts">
// Use the open route's gallery and account-bound thumbnails. No second request or marker layer.
import { atMarker } from './place';
import { computed } from 'vue';
import type PhotoButton from './PhotoButton.vue';
import PhotoIcon from './PhotoIcon.vue';
import type { PhotoMarker } from './client';
import { useI18n } from '../i18n';

const props = defineProps<{ place: PhotoMarker; album: InstanceType<typeof PhotoButton>; canAdd: boolean }>();
const { t } = useI18n();
const items = computed(() => props.album.published.filter((photo) => atMarker(photo, props.place)));
</script>
<template>
    <div v-if="items.length || canAdd" class="place-photos">
        <component
            v-if="album.Carousel && items.length"
            :is="album.Carousel"
            :photos="items"
            :marks="album.marks"
            :busy="album.busy"
            :place="() => place.name"
            @open="album.openPlace(place, $event)"
        />
        <button
            v-if="canAdd"
            type="button"
            class="btn outline"
            :aria-disabled="album.busy || undefined"
            data-testid="add-place-photos"
            aria-haspopup="dialog"
            @click="album.openPlace(place)"
        >
            <PhotoIcon />{{ t('photos.add') }}
        </button>
        <p v-if="album.failed" role="alert">{{ t('photos.failed') }}</p>
    </div>
</template>
