<script setup lang="ts">
// Keep dynamic components in the existing virtual DOM runtime. Vapor's dynamic bridge costs every page 2.4 kB.
import { onMounted, shallowRef, type Component, ref } from 'vue';
import type { Track } from '../gpx/track';
import type { TripMap } from '../map/trip-map';
import { useI18n } from '../i18n';

defineProps<{ track: Track; map: TripMap | null; name: string; original?: ArrayBuffer }>();
const files = shallowRef<Component>();
const { t } = useI18n();
const failed = ref(false);
onMounted(async () => {
    try {
        files.value = (await import('./RouteFiles.vue')).default;
    } catch {
        failed.value = true;
    }
});
</script>
<template>
    <component v-if="files" :is="files" :map="map" :track="track" :name="name" :original="original" />
    <p v-else role="status">{{ t(failed ? 'gpx.picture.failed' : 'gpx.export.working') }}</p>
</template>
