<script setup vapor lang="ts">
// The waiting count on the profile, map and compact menu. A count already waiting
// at sign-in is there from the start. Each later count grows from the corner of the icon.
import { ref, useTemplateRef, watch } from 'vue';
import { useLeaving } from '../../motion';
import { badgeText } from '../../record/badge';

const props = defineProps<{ count: number }>();
const badge = useTemplateRef<HTMLElement>('badge');
const { shown, leaving } = useLeaving(() => props.count, badge);
const changed = ref(false);
watch(
    () => props.count,
    () => (changed.value = true),
);
</script>

<template>
    <span
        v-if="shown"
        :key="shown"
        ref="badge"
        class="map-badge map-request-count"
        :class="{ comes: changed }"
        :inert="leaving"
        aria-hidden="true"
        >{{ badgeText(shown) }}</span
    >
</template>
