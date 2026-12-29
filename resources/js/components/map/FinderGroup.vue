<script setup vapor lang="ts">
// One group of the finder (R39): a heading and its rows. A row is a button of at least 44 px that opens the trip's review: the
// drawing of the route (a small SVG, `trips/geometry.ts`), the name, "{place} · {length}" and a chevron. The walk being recorded
// is a row too, and a disabled one: it has no line to review yet. Which group it is (`map-finder-nearby`, `-mine`, `-shared`) is
// the parent's `testid`; the first group drawn carries the list's id, `map-finder-list`. The pointer on a row, and focus that is
// shown, point at its trip on the map (`point`), and a trip pointed at there lifts its row (`lifted`), as a marked route's.
import AppIcon from '../ui/AppIcon.vue';

export interface GroupRow {
    uuid: string;
    name: string;
    detail: string;
    /** The route as one SVG path in a 48 by 48 box; empty when the row has no line to draw. */
    drawing: string;
    state: 'recording' | 'done';
    openable: boolean;
}

defineProps<{ heading: string; rows: GroupRow[]; testid: string; list?: boolean; lifted?: string | null }>();
const emit = defineEmits<{ open: [uuid: string]; point: [uuid: string | null, button?: Element] }>();

/** A finger does not point: it presses, or it scrolls the list. */
function entered(event: PointerEvent, uuid: string) {
    if (event.pointerType !== 'touch') emit('point', uuid, event.target as Element);
}
/** Focus points where it is shown: not on a row that was given the focus by a press with a pointer. */
function focused({ target }: FocusEvent, uuid: string) {
    if ((target as Element).matches(':focus-visible')) emit('point', uuid, target as Element);
}
</script>

<template>
    <div class="map-finder-group" :data-testid="testid">
        <h3>{{ heading }}</h3>
        <ul class="map-trip-list" :data-testid="list ? 'map-finder-list' : undefined">
            <li v-for="row in rows" :key="row.uuid">
                <button
                    type="button"
                    class="map-trip"
                    :class="{ 'trip-lifted': row.uuid === lifted }"
                    :data-testid="`map-trip-${row.uuid}`"
                    :data-state="row.state"
                    :disabled="!row.openable"
                    @click="emit('open', row.uuid)"
                    @pointerenter="entered($event, row.uuid)"
                    @pointerleave="emit('point', null)"
                    @focus="focused($event, row.uuid)"
                    @focusout="emit('point', null)"
                >
                    <svg class="map-trip-drawing" viewBox="0 0 48 48" aria-hidden="true">
                        <path v-if="row.drawing" :d="row.drawing" />
                    </svg>
                    <span class="map-trip-text">
                        <strong>{{ row.name }}</strong>
                        <span>{{ row.detail }}</span>
                    </span>
                    <AppIcon v-if="row.openable" name="chevron-right" :size="17" />
                </button>
            </li>
        </ul>
    </div>
</template>
