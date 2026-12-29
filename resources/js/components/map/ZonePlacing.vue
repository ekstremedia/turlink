<script setup vapor lang="ts">
// Placing a hidden zone (R19, R20): the settings close, the map shows under a crosshair, and the circle follows the middle of
// the map while the person pans and zooms to the place; the slider resizes it (100 m to 1 km) and one press makes the zone
// there. The circle drawn is the one the person chose, never the shifted circle the cut will use. Nothing here leaves the
// device. The middle of the map comes from the map's view handle: the map's own code is a later chunk.
import { computed, useTemplateRef } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { ZONE_MAX_M, ZONE_MIN_M } from '../../record/zones';
import type { ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView }>();
const { t, number } = useI18n();

const bar = useTemplateRef<HTMLElement>('bar');
const { shown: placing, leaving } = useLeaving(() => props.ctl.state.placing, bar);
const out = computed(() => leaving.value || props.ui.fullscreen);

function confirm() {
    const place = props.view.centre();
    if (place) void props.ctl.confirmPlacing(place);
}
</script>

<template>
    <div v-if="placing" class="map-placing" data-testid="map-zone-placing">
        <span class="map-crosshair comes" :inert="out" aria-hidden="true"></span>
        <div ref="bar" class="map-placing-bar comes from-below" :inert="out">
            <p>{{ t('map.zone.place_hint') }}</p>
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
