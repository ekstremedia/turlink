<script setup vapor lang="ts">
// "Show the whole route" in the editor: the line, the file's other routes and its places, clear of the tools. It stands in the
// dock, or on the bar over the map where a phone's dock is full, and takes kart3d's own button's place (`edit-dock.css`).
import { computed } from 'vue';
import type { Editing } from '../../gpx/editing';
import type { Track } from '../../gpx/track';
import { useI18n } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{ editing: Editing; track: Track }>();
const { t } = useI18n();
const empty = computed(() => !props.track.pointCount && !props.track.waypoints.length && !props.track.routes.length);
/** Off by `aria-disabled` and not `disabled`: it keeps the focus when the last point goes. */
function show() {
    if (!empty.value) props.editing.map.value?.showWhole();
}
</script>

<template>
    <button
        type="button"
        data-edit="whole"
        :aria-label="t('gpx.edit.whole')"
        :data-caption="t('gpx.edit.whole')"
        :aria-disabled="empty || undefined"
        @click="show"
    >
        <AppIcon name="whole-route" :size="20" />
    </button>
</template>
