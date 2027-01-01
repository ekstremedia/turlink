<script setup vapor lang="ts">
// One result in the list and in the chooser: its drawing, what it is called and its facts. A button.
// The pointer on it, and focus that is shown, lift it on the map, and its marker's lifts it.
import type { Fact } from '../../routes/describe';
import AppIcon from '../ui/AppIcon.vue';
import RouteFacts from './RouteFacts.vue';

defineProps<{
    row: {
        id: string;
        title: string;
        facts: Fact[];
        path: string;
        walk?: boolean;
        source?: string;
        contributed?: boolean;
        waiting?: boolean;
    };
    testid: string;
    lifted?: boolean;
    /** The current page in the chooser, independent of which item has focus. */
    current?: boolean;
    /** What the small star of a favourite is read out as; a row of another has no star. */
    starred?: string;
}>();
const emit = defineEmits<{ press: []; point: [on: boolean] }>();

/** Focus lifts where it is shown: not on a row that Back gave the focus after a press with a pointer. */
function focused({ target }: FocusEvent) {
    if ((target as Element).matches(':focus-visible')) emit('point', true);
}
</script>

<template>
    <li>
        <button
            type="button"
            class="map-trip"
            :class="{ 'trip-lifted': lifted || current, arrives: row.waiting }"
            :aria-current="current || undefined"
            :data-testid="testid"
            @click="emit('press')"
            @pointerenter="emit('point', true)"
            @pointerleave="emit('point', false)"
            @pointercancel="emit('point', false)"
            @focus="focused"
            @blur="emit('point', false)"
        >
            <svg
                v-if="row.path"
                class="map-trip-drawing"
                :class="{ 'route-drawing': !row.walk }"
                :viewBox="row.walk ? '0 0 48 48' : '-30 -30 300 300'"
                aria-hidden="true"
            >
                <path :d="row.path" />
            </svg>
            <span v-else class="map-trip-drawing route-symbol"><AppIcon name="route" :size="24" /></span>
            <span class="map-trip-text">
                <strong>{{ row.title }}</strong>
                <span
                    v-if="row.source"
                    class="route-source"
                    data-testid="route-row-source"
                    :class="{ 'from-walkers': row.contributed, 'in-review': row.waiting }"
                    >{{ row.source }}</span
                >
                <RouteFacts :facts="row.facts" />
                <span v-if="starred" class="sr-only route-starred">{{ starred }}</span>
            </span>
        </button>
    </li>
</template>
