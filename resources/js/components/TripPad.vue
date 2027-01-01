<script setup lang="ts">
// Buttons that move, turn and zoom a trip's map with single presses, for whoever cannot drag or use two fingers (WCAG 2.5.1 and
// 2.5.7). Switched on from a button among kart3d's own and hidden until then. This device remembers the choice, which is the
// same as on the map screen (`map/LayersMenu.vue`).
//
// The switch stands in kart3d's column of buttons and the buttons right after it, for the eye and for Tab. Where they fit is
// CSS alone: under the column where the map is high enough, and beside it where it is not.
import { onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import '../../css/trip-pad.css';
import '../camera-icons';
import { useI18n } from '../i18n';
import type { TripMap } from '../map';
import '../map/pad-icons';
import type { PadView } from '../map/trip-map';
import { useLeaving } from '../motion';
import { glide } from '../motion-places';
import { loadSettings, saveSettings } from '../record/settings';
import MapPad from './map/MapPad.vue';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ host: HTMLElement; trip: TripMap }>();
const { t } = useI18n();
const toggle = useTemplateRef<HTMLButtonElement>('toggle');
const place = useTemplateRef<HTMLElement>('place');
const on = ref(loadSettings().pad);
const view = shallowRef<PadView>({ bearing: 0, atMinZoom: false, atMaxZoom: false });
const { shown, leaving } = useLeaving(
    () => on.value,
    useTemplateRef<HTMLElement>('part'),
    () => toggle.value,
);

function press() {
    on.value = !on.value;
    saveSettings({ ...loadSettings(), pad: on.value });
}

const rail = () => props.host.querySelector<HTMLElement>('.kart3d-rail');

// The column gives up its two zoom buttons to the pad, and glides to where it then stands.
watch(shown, () => {
    const column = rail();
    if (column) void glide([column], () => {});
});

let unwatch: (() => void) | undefined;
onMounted(() => {
    const column = rail();
    (column?.querySelector('.kart3d-fullscreen') ?? column?.querySelector('.kart3d-help-button'))?.before(
        toggle.value!,
    );
    column?.after(place.value!);
    unwatch = props.trip.watchView((now) => (view.value = now));
});
onBeforeUnmount(() => {
    unwatch?.();
    toggle.value?.remove();
    place.value?.remove();
});
</script>

<template>
    <button
        ref="toggle"
        type="button"
        class="kart3d-button trip-pad-switch"
        data-testid="trip-pad-switch"
        :title="t('map.pad.switch')"
        :aria-label="t('map.pad.switch')"
        :aria-pressed="on"
        @click="press"
    >
        <AppIcon name="move" />
    </button>
    <div ref="place" class="trip-pad">
        <div v-if="shown" ref="part" class="comes from-right" :inert="leaving">
            <MapPad
                :bearing="view.bearing"
                :pitch="view.pitch"
                :at-min-zoom="view.atMinZoom"
                :at-max-zoom="view.atMaxZoom"
                @pan="(x, y) => trip.pan(x, y)"
                @turn="(step) => trip.turn(step)"
                @tilt="(step) => trip.tilt(step)"
                @zoom="(step) => trip.zoomBy(step)"
            />
        </div>
    </div>
</template>
