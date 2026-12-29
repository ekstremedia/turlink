<script setup lang="ts">
// Keep both ends tied to the map while the reviewer pans. The upper label points up and the lower one down,
// so a very small displacement is still legible when the map reaches its closest zoom.
import type { Map as MapLibre } from 'maplibre-gl';
import { onBeforeUnmount, shallowRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { PlaceMove } from '../../route-library/revision-diff';
import PlaceIcon from '../PlaceIcon.vue';

const props = defineProps<{ map: MapLibre; move: PlaceMove }>();
const { t } = useI18n();
const sides = ['before', 'after'] as const;
function position(side: (typeof sides)[number]) {
    const { lon, lat } = props.move[side].place;
    return props.map.project([lon, lat]);
}
const project = () => ({ before: position('before'), after: position('after') });
const points = shallowRef(project());
function update() {
    points.value = project();
}
watch(() => props.move, update);
props.map.on('move', update);
onBeforeUnmount(() => props.map.off('move', update));
</script>

<template>
    <div class="review-move-overlay">
        <svg width="100%" height="100%" aria-hidden="true">
            <line
                v-for="stroke of ['halo', 'dash']"
                :key="stroke"
                :class="stroke"
                :x1="points.before.x"
                :y1="points.before.y"
                :x2="points.after.x"
                :y2="points.after.y"
            />
        </svg>
        <div
            v-for="side in sides"
            :key="side"
            class="review-move-end"
            :class="[side, { upper: points.before.y <= points.after.y === (side === 'before') }]"
            :style="{ transform: 'translate(' + points[side].x + 'px,' + points[side].y + 'px)' }"
            :data-testid="'review-move-' + side"
        >
            <span><PlaceIcon :kind="move[side].place.kind" badge />{{ t(`admin.reviews.${side}`) }}</span>
        </div>
    </div>
</template>
