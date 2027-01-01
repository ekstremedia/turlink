<script setup vapor lang="ts">
// The tools on the map, at the top right (`map.css`), buttons of 44 px with a label for a screen reader and a tooltip.
// `map-tools` is always there: the layers, 3D (a toggle that gives the map terrain and a tilt), with a mouse zoom in and out
// (which are disabled at the ends of the range; a finger has the pinch and the two buttons in the layers panel), and last, Share
// this view (`map-view-share`), which shares or copies the address of what is on show. Under them stands a second group of what
// is there at times: Exit full screen and My position in full screen, whose places in the layers panel and the navbar are away
// then, and Fit in the review (it frames what is drawn, R38, and releases follow). The layers button opens the panel beside the
// tools; it closes on a press outside, on the focus leaving it and on Escape (R35, the screen's handler). While a route is
// followed on a phone (`bare`, R27) there are two: My position, whose navbar is away, and the layers, whose panel has the others.
// The radar adds a tool while its controls can be shown (R54). In the lowest windows (400 % zoom) the column would then reach
// out of the map, so the panel has the others there too.
//
// Whoever cannot drag or use two fingers asks in the settings for buttons that move and turn the map (`MapPad.vue`). They
// stand under the tools, or beside them in a low window. Without them a compass joins the tools while north is not up.
import { computed, ref, toRef, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import AppIcon from '../ui/AppIcon.vue';
import { closeWhenLeft } from './dismiss';
import LayersMenu from './LayersMenu.vue';
import LocateButton from './LocateButton.vue';
import MapPad from './MapPad.vue';
import { focusTestId, useMedia, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; reviewing: boolean; bare: boolean }>();
const emit = defineEmits<{ share: [] }>();
const { t } = useI18n();

const root = useTemplateRef<HTMLElement>('root');
const focusOut = closeWhenLeft(root, toRef(props.ui, 'layersOpen'));

const extra = useTemplateRef<HTMLElement>('extra');
const { shown: more, leaving } = useLeaving(() => {
    const full = props.ui.fullscreen;
    const fit = props.reviewing;
    return (full || fit) && { full, fit, locate: full && !props.reviewing && !props.bare };
}, extra);
/** A map lower than the tools are, with the header over it and the actions under it. */
const lowest = useMedia('(max-height: 303px)');
const few = computed(() => props.bare || (lowest.value && !!props.ui.radarTool));
/** What the layers panel has while the tools are few. They make room for it, and close up after it. */
const { shown: rest, leaving: restLeaves } = useLeaving(() => !few.value, useTemplateRef<HTMLElement>('restPart'));
const { shown: locate, leaving: locateLeaves } = useLeaving(
    () => props.bare,
    useTemplateRef<HTMLElement>('locatePart'),
);
const { shown: radar, leaving: radarLeaves } = useLeaving(
    () => props.ui.radarTool,
    useTemplateRef<HTMLElement>('radarPart'),
    () => toLayers(),
);
const { shown: pad, leaving: padLeaves } = useLeaving(
    () => props.ctl.state.settings.pad,
    useTemplateRef<HTMLElement>('padPart'),
);
const toLayers = () => root.value?.querySelector<HTMLElement>('[data-testid="map-layers"]');
const { shown: compass, leaving: compassLeaves } = useLeaving(
    () => props.view.bearing !== 0 && !props.ctl.state.settings.pad,
    useTemplateRef<HTMLElement>('compassPart'),
    toLayers,
);
/** What is there when the page opens is there in its first picture. Only what comes later opens the column. */
const later = ref(false);
watch(few, () => (later.value = true));

function exit() {
    props.ui.fullscreen = false;
    // The button that did it goes: its place outside full screen is in the panel this one opens.
    focusTestId('map-layers');
}
</script>

<template>
    <div ref="root" class="map-tools-wrap" @focusout="focusOut">
        <div class="map-tools glass" data-testid="map-tools">
            <div v-if="locate" ref="locatePart" class="map-tools-part" :class="{ later }" :inert="locateLeaves">
                <div><LocateButton :ctl="ctl" tool /></div>
            </div>
            <button
                type="button"
                class="map-tool"
                data-testid="map-layers"
                :aria-label="t('map.layers.open')"
                :title="t('map.layers.open')"
                :aria-expanded="ui.layersOpen"
                aria-controls="map-layers-menu"
                @click="ui.layersOpen = !ui.layersOpen"
            >
                <AppIcon name="layers" :size="21" />
            </button>
            <div v-if="radar" ref="radarPart" class="map-tools-part later" :inert="radarLeaves">
                <div>
                    <button
                        type="button"
                        class="map-tool map-radar-toggle"
                        data-testid="map-radar-toggle"
                        :aria-label="radar"
                        :title="radar"
                        :aria-expanded="ui.radarOn"
                        :aria-controls="ui.radarOn ? 'map-radar' : undefined"
                        @click="ui.radarMode = ui.radarOn ? 'hidden' : 'open'"
                    >
                        <AppIcon name="cloud-rain" :size="21" />
                    </button>
                </div>
            </div>
            <div v-if="rest" ref="restPart" class="map-tools-part" :class="{ later }" :inert="restLeaves">
                <div>
                    <button
                        type="button"
                        class="map-tool map-tool-3d"
                        data-testid="map-3d"
                        :data-state="view.mode === '3d' ? 'on' : 'off'"
                        :aria-pressed="view.mode === '3d'"
                        :aria-label="t('map.tools.three_d')"
                        :title="t('map.tools.three_d')"
                        @click="view.setMode(view.mode === '3d' ? '2d' : '3d')"
                    >
                        <span aria-hidden="true">3D</span>
                    </button>
                    <button
                        type="button"
                        class="map-tool map-tool-zoom"
                        data-testid="map-zoom-in"
                        :aria-label="t('map.tools.zoom_in')"
                        :title="t('map.tools.zoom_in')"
                        :disabled="view.atMaxZoom"
                        @click="view.zoomIn()"
                    >
                        <AppIcon name="plus" :size="21" />
                    </button>
                    <button
                        type="button"
                        class="map-tool map-tool-zoom"
                        data-testid="map-zoom-out"
                        :aria-label="t('map.tools.zoom_out')"
                        :title="t('map.tools.zoom_out')"
                        :disabled="view.atMinZoom"
                        @click="view.zoomOut()"
                    >
                        <AppIcon name="minus" :size="21" />
                    </button>
                    <button
                        type="button"
                        class="map-tool"
                        data-testid="map-view-share"
                        :aria-label="t('map.tools.share')"
                        :title="t('map.tools.share')"
                        @click="emit('share')"
                    >
                        <AppIcon name="link-2" :size="21" />
                    </button>
                </div>
            </div>
            <div v-if="compass" ref="compassPart" class="map-tools-part map-tools-north later" :inert="compassLeaves">
                <div>
                    <button
                        type="button"
                        class="map-tool"
                        data-testid="map-north"
                        :aria-label="t('map.pad.north')"
                        :title="t('map.pad.north')"
                        @click="view.turn(0)"
                    >
                        <AppIcon name="navigation-2" class="map-needle" :style="{ rotate: `${-view.bearing}deg` }" />
                    </button>
                </div>
            </div>
        </div>
        <div v-if="more" ref="extra" class="map-tools glass comes from-right" :inert="leaving">
            <button
                v-if="more.full"
                type="button"
                class="map-tool"
                :data-testid="ui.fullscreen ? 'map-fullscreen' : undefined"
                data-state="on"
                :aria-label="t('map.tools.full_exit')"
                :title="t('map.tools.full_exit')"
                @click="exit"
            >
                <AppIcon name="minimize-2" :size="21" />
            </button>
            <LocateButton v-if="more.locate" :ctl="ctl" tool :away="!ui.fullscreen" />
            <button
                v-if="more.fit"
                type="button"
                class="map-tool"
                data-testid="map-fit"
                :aria-label="t('map.tools.fit')"
                :title="t('map.tools.fit')"
                @click="view.fit()"
            >
                <AppIcon name="scan" :size="21" />
            </button>
        </div>
        <div v-if="pad" ref="padPart" class="map-tools-pad comes from-right" :inert="padLeaves">
            <MapPad
                :bearing="view.bearing"
                :pitch="view.mode === '3d' ? view.pitch : undefined"
                :at-min-zoom="view.atMinZoom"
                :at-max-zoom="view.atMaxZoom"
                @pan="(x, y) => view.pan(x, y)"
                @turn="(step) => view.turn(step)"
                @tilt="(step) => view.tilt(step)"
                @zoom="(step) => (step > 0 ? view.zoomIn() : view.zoomOut())"
            />
        </div>
        <LayersMenu :ctl="ctl" :ui="ui" :view="view" :bare="few" @share="emit('share')" />
    </div>
</template>
