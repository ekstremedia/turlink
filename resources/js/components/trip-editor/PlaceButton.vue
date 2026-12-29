<script setup vapor lang="ts">
// The same launcher fits the drawing dock or the short toolbar at the top of a phone map.
import type { Editing } from '../../gpx/editing';
import { useI18n } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{ editing: Editing }>();
const { addPlace } = props.editing;
const { t } = useI18n();
</script>

<template>
    <button
        type="button"
        data-testid="add-place"
        data-edit="add-place"
        aria-expanded="false"
        :aria-label="t('trip.page.add')"
        :data-caption="t('trip.page.add')"
        :disabled="!addPlace"
        @click="addPlace?.($event)"
    >
        <AppIcon name="map-pin" /><span>{{ t('trip.page.add') }}</span>
    </button>
</template>
