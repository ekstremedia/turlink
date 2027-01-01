<script setup vapor lang="ts">
// Placing a hidden zone (R19, R20): the settings close, the map shows under a crosshair, and the circle follows the middle of
// the map while the person pans and zooms to the place; the slider resizes it (100 m to 1 km) and one press makes the zone
// there. The circle drawn is the one the person chose, never the shifted circle the cut will use. Nothing here leaves the
// device. The middle of the map comes from the map's view handle: the map's own code is a later chunk.
//
// The bar gets the focus when it comes, and the map is one Shift and Tab before it, where the arrow keys move the place under
// the crosshair. One press on the map brings that place to the crosshair too (`map/live-map.ts`), and Escape is Cancel
// (`MapScreen.vue`). In a window so low that the bar would cover the middle of the map, the crosshair stands in the middle of
// what is left above it, and the map follows (`view.foot`).
//
// The buttons that move the map (`MapPad.vue`, asked for in the settings) stand on the map beside the bar. In a window with
// too few lines for both, as at 400 % zoom, the bar has them among its own parts, and scrolls.
import { computed, nextTick, onBeforeUnmount, useTemplateRef, watch } from 'vue';
import { focusFirst } from '../../focus';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { ZONE_MAX_M, ZONE_MIN_M } from '../../record/zones';
import MapPad from './MapPad.vue';
import { useMedia, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView }>();
const { t, number } = useI18n();

const bar = useTemplateRef<HTMLElement>('bar');
const { shown: placing, leaving } = useLeaving(() => props.ctl.state.placing, bar);
const out = computed(() => leaving.value || props.ui.fullscreen);
const low = useMedia('(max-height: 22em) and (max-height: 600px)');
/** A phone on its side: room for the bar on one line, or for the buttons, but with wide spacing not for both. */
const aside = useMedia('(max-height: 24.5em) and (max-height: 600px) and (min-width: 600px)');
const pad = computed(() => props.ctl.state.settings.pad && (low.value || aside.value));

/** What the crosshair needs of free map under it, in px. */
const CLEAR = 30;
/** The map has the bar over its middle: how much of its foot the bar takes. */
function measure() {
    const [pane, map] = [bar.value, bar.value?.offsetParent as HTMLElement | null];
    if (!pane || !map || leaving.value) return;
    const top = pane.offsetTop;
    props.view.foot = top < map.clientHeight / 2 + CLEAR ? map.clientHeight - top : 0;
}
const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
watch(
    () => props.ctl.state.placing !== null,
    async (now) => {
        sizes?.disconnect();
        props.view.foot = 0;
        if (!now) return;
        await nextTick();
        if (!bar.value) return;
        for (const part of [bar.value, bar.value.offsetParent]) if (part) sizes?.observe(part);
        measure();
        focusFirst([() => bar.value], { preventScroll: true });
    },
    { immediate: true, flush: 'post' },
);
onBeforeUnmount(() => sizes?.disconnect());

function confirm() {
    const place = props.view.centre();
    if (place) void props.ctl.confirmPlacing(place);
}
</script>

<template>
    <div v-if="placing" class="map-placing" :style="{ '--covered': `${view.foot}px` }" data-testid="map-zone-placing">
        <span class="map-crosshair comes" :inert="out" aria-hidden="true"></span>
        <div
            ref="bar"
            class="map-placing-bar comes from-below"
            :class="{ whole: low || pad }"
            :inert="out"
            role="group"
            aria-labelledby="map-placing-hint"
            aria-describedby="map-placing-keys"
        >
            <p id="map-placing-hint">{{ t('map.zone.place_hint') }}</p>
            <p id="map-placing-keys" class="sr-only">{{ t('map.about.keys') }}</p>
            <MapPad
                v-if="pad"
                :bearing="view.bearing"
                :pitch="view.mode === '3d' ? view.pitch : undefined"
                :at-min-zoom="view.atMinZoom"
                :at-max-zoom="view.atMaxZoom"
                @pan="(x, y) => view.pan(x, y)"
                @turn="(step) => view.turn(step)"
                @tilt="(step) => view.tilt(step)"
                @zoom="(step) => (step > 0 ? view.zoomIn() : view.zoomOut())"
            />
            <label class="map-field">
                <span>{{ t('map.zone.radius', { metres: number(placing.radius) }) }}</span>
                <input
                    type="range"
                    :min="ZONE_MIN_M"
                    :max="ZONE_MAX_M"
                    step="50"
                    :value="placing.radius"
                    data-testid="map-zone-radius"
                    @input="props.ctl.setPlacingRadius(Number(($event.target as HTMLInputElement).value))"
                />
            </label>
            <div class="row">
                <button type="button" class="btn primary" data-testid="map-zone-confirm" @click="confirm">
                    {{ t('map.zone.place_confirm') }}
                </button>
                <button type="button" class="btn" data-testid="map-zone-cancel" @click="props.ctl.cancelPlacing()">
                    {{ t('map.zone.place_cancel') }}
                </button>
            </div>
        </div>
    </div>
</template>
