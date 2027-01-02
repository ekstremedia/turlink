<script setup vapor lang="ts">
// Opens the Trim tool. Like the pin it stands in the drawing dock, or in the short toolbar at the top of a phone's map.
import type { Editing } from '../../gpx/editing';
import { useI18n } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{ editing: Editing }>();
const { canTrim } = props.editing;
const { t } = useI18n();
/** Fetched as the pointer or the focus comes, so that it moves at the press. `TripMap.vue` says so when it cannot be had. */
const fetchTool = () => void import('../TrimTool.vue').catch(() => {});
</script>

<template>
    <button
        type="button"
        data-edit="trim"
        :disabled="!canTrim"
        @pointerenter="fetchTool"
        @focus="fetchTool"
        @click="editing.startTrim()"
    >
        <AppIcon name="scissors" /><span>{{ t('gpx.edit.trim') }}</span>
    </button>
</template>
