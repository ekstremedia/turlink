<script setup lang="ts">
// An automatic summary line can point to a marker, including one removed from the draft.
import { useI18n } from '../i18n';
import AppIcon from '../components/ui/AppIcon.vue';
import type { Place } from './route';

defineProps<{ text: string; place?: Place }>();
const emit = defineEmits<{ show: [place: Place] }>();
const { t } = useI18n();
</script>

<template>
    <button
        v-if="place"
        type="button"
        class="amendment-place"
        data-testid="amendment-place"
        :aria-label="text + ' ' + t('community.editor.amend_zoom')"
        @click="emit('show', place)"
    >
        <span>{{ text }}</span>
        <AppIcon name="map-pinned" :size="18" />
    </button>
    <template v-else>{{ text }}</template>
</template>
