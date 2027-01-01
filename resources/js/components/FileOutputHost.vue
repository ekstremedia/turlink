<script setup lang="ts">
// Keep dynamic components in the existing virtual DOM runtime. Vapor's dynamic bridge costs every page 2.4 kB.
import { nextTick, onMounted, shallowRef, type Component, ref } from 'vue';
import { giveFocus } from '../focus';
import type { Track } from '../gpx/track';
import type { TripMap } from '../map/trip-map';
import { useI18n } from '../i18n';

defineProps<{ track: Track; map: TripMap | null; name: string; original?: ArrayBuffer }>();
const files = shallowRef<Component>();
const { t } = useI18n();
const failed = ref(false);
const line = ref<HTMLElement>();
onMounted(async () => {
    try {
        files.value = (await import('./RouteFiles.vue')).default;
    } catch {
        failed.value = true;
    }
    // The button that asked for this was in its place.
    await nextTick();
    giveFocus(['.route-files button:not(:disabled)', () => line.value]);
});
</script>
<template>
    <component v-if="files" :is="files" :map="map" :track="track" :name="name" :original="original" />
    <p v-else ref="line" role="status">{{ t(failed ? 'gpx.picture.failed' : 'gpx.export.working') }}</p>
</template>
