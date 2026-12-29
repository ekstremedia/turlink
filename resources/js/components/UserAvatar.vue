<script setup vapor lang="ts">
// The name beside the photo identifies the person. Keep initials visible during a first lookup or if it misses.
import { ref, watch } from 'vue';

const props = defineProps<{ photo: string | null | undefined; initials: string }>();
const state = ref<'waiting' | 'ready' | 'missing'>('waiting');
watch(
    () => props.photo,
    () => (state.value = 'waiting'),
);
</script>

<template>
    <span aria-hidden="true">
        <img
            v-if="photo && state !== 'missing'"
            :key="photo"
            :src="'/avatars/' + photo"
            :hidden="state !== 'ready'"
            alt=""
            @load="state = 'ready'"
            @error="state = 'missing'"
        />
        <template v-if="!photo || state !== 'ready'">{{ initials }}</template>
    </span>
</template>
