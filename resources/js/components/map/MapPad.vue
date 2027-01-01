<script setup vapor lang="ts">
// Buttons for what else takes a drag or two fingers on the map: move it, turn it, zoom, and north up again (WCAG 2.5.1 and
// 2.5.7). The last row tilts a 3D map. A person asks for them in the settings, and
// until then the map has none. They only say what was pressed: the map screen and the GPX tool each move a map of their own.
import { useTemplateRef, watch } from 'vue';
import { MAX_PITCH } from '../../map/view-link';
import { useI18n } from '../../i18n';
import '../../map/pad-icons';
import '../../../css/map-pad.css';
import AppIcon from '../ui/AppIcon.vue';

const props = defineProps<{ bearing: number; pitch?: number; atMinZoom?: boolean; atMaxZoom?: boolean }>();
const emit = defineEmits<{
    /** Which way to look: a step to the right and a step down, each -1, 0 or 1. */
    pan: [x: number, y: number];
    zoom: [step: 1 | -1];
    tilt: [step: 1 | -1];
    /** An eighth of a turn with the clock (1) or against it (-1), or north up (0). */
    turn: [step: 1 | 0 | -1];
}>();
const { t } = useI18n();

// A key can make the map flat while a tilt button has the focus. It goes to the button over it before that one is gone.
const zoomIn = useTemplateRef<HTMLButtonElement>('zoomIn');
watch(
    () => props.pitch === undefined,
    (flat) => {
        if (flat && document.activeElement?.matches('[data-testid^="map-tilt-"]')) zoomIn.value?.focus();
    },
);
</script>

<template>
    <div class="map-pad glass" role="group" :aria-label="t('map.pad.name')" data-testid="map-pad">
        <!-- The map turns with the clock when what one looks towards turns against it. -->
        <button
            type="button"
            :aria-label="t('map.pad.turn_left')"
            :title="t('map.pad.turn_left')"
            @click="emit('turn', 1)"
        >
            <AppIcon name="rotate-ccw" />
        </button>
        <button type="button" :aria-label="t('map.pad.up')" :title="t('map.pad.up')" @click="emit('pan', 0, -1)">
            <AppIcon name="chevron-up" />
        </button>
        <button
            type="button"
            :aria-label="t('map.pad.turn_right')"
            :title="t('map.pad.turn_right')"
            @click="emit('turn', -1)"
        >
            <AppIcon name="rotate-cw" />
        </button>
        <button type="button" :aria-label="t('map.pad.left')" :title="t('map.pad.left')" @click="emit('pan', -1, 0)">
            <AppIcon name="chevron-left" />
        </button>
        <button
            type="button"
            data-testid="map-pad-north"
            :aria-label="t('map.pad.north')"
            :title="t('map.pad.north')"
            @click="emit('turn', 0)"
        >
            <AppIcon name="navigation-2" class="map-needle" :style="{ rotate: `${-bearing}deg` }" />
        </button>
        <button type="button" :aria-label="t('map.pad.right')" :title="t('map.pad.right')" @click="emit('pan', 1, 0)">
            <AppIcon name="chevron-right" />
        </button>
        <!-- At the end of the range a zoom button says so and stays, so that the focus on it is not dropped. -->
        <button
            type="button"
            :aria-label="t('map.tools.zoom_out')"
            :title="t('map.tools.zoom_out')"
            :aria-disabled="atMinZoom || undefined"
            @click="atMinZoom || emit('zoom', -1)"
        >
            <AppIcon name="minus" />
        </button>
        <button type="button" :aria-label="t('map.pad.down')" :title="t('map.pad.down')" @click="emit('pan', 0, 1)">
            <AppIcon name="chevron-down" />
        </button>
        <button
            ref="zoomIn"
            type="button"
            :aria-label="t('map.tools.zoom_in')"
            :title="t('map.tools.zoom_in')"
            :aria-disabled="atMaxZoom || undefined"
            @click="atMaxZoom || emit('zoom', 1)"
        >
            <AppIcon name="plus" />
        </button>
        <template v-if="pitch !== undefined">
            <button
                type="button"
                data-testid="map-tilt-down"
                :aria-label="t('map.pad.tilt_down')"
                :title="t('map.pad.tilt_down')"
                :aria-disabled="pitch <= 0 || undefined"
                @click="pitch > 0 && emit('tilt', -1)"
            >
                <AppIcon name="tilt-down" />
            </button>
            <output>{{ pitch }}°</output>
            <button
                type="button"
                data-testid="map-tilt-up"
                :aria-label="t('map.pad.tilt_up')"
                :title="t('map.pad.tilt_up')"
                :aria-disabled="pitch >= MAX_PITCH || undefined"
                @click="pitch < MAX_PITCH && emit('tilt', 1)"
            >
                <AppIcon name="tilt-up" />
            </button>
        </template>
    </div>
</template>
