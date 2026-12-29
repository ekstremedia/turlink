<script setup lang="ts">
// The place list and picker use the same symbols as the trip map.
import { computed } from 'vue';
import { placeColour, placeKind, placePaths } from '../place-icons';

const props = defineProps<{ kind: string; badge?: boolean }>();
const symbol = computed(() => placeKind(props.kind));
</script>
<template>
    <svg
        :width="badge ? 28 : 21"
        :height="badge ? 28 : 21"
        :viewBox="badge ? '-6 -6 36 36' : '0 0 24 24'"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
    >
        <circle v-if="badge" cx="12" cy="12" r="17" :fill="placeColour(symbol)" stroke="none" />
        <path
            :d="placePaths[symbol]"
            :stroke="badge ? 'white' : undefined"
            :stroke-width="badge ? (symbol === 'parking' ? 3.4 : 2.2) : undefined"
        />
    </svg>
</template>
