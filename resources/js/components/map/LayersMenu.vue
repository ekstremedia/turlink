<script setup vapor lang="ts">
// The layers panel (`map-layers-menu`, R35), which grows out of the layers button beside the tools. At the top Outdoor and
// Satellite, side by side: a choice of one (toggle buttons, `aria-pressed`). Under them are the groups of switches. All of it is
// remembered on the device, and all but the radar on the account of somebody signed in (R25a):
//
// **Trips.** My tracks (`map-tracks`) lays the owner's trips on the map (R41); turned on with nothing to draw it says so in the
// toast. The heatmap is for an account: a guest who presses it is asked to sign in (R10, `map-heat-signin`), and a signed-in
// person switches it on or off, with "include friends' trips" under it, which waits, disabled, while the heatmap is off. The
// cells are the trips model's (`trips/model.ts`); when the view is wider than the server will count (64 tiles, R30) or they could
// not be had, a line says so (`map-heat-note`) and nothing is drawn. Nothing that a press brings may move the switch from under
// the pointer: the panel hangs from the top, so the line and the prompt come below the switches.
//
// **Weather** (R54), where the site has the precipitation radar: its switch. `RadarHost.vue` remembers it on the device and
// fetches what draws it (`RadarOnMap.vue`).
//
// **Warnings** (R52), where the site has them on: a switch each for NVE's avalanche, flood and landslide warnings, and under
// them the day they are for and the list of all of them. The row is always there and disabled while every layer is off, so
// that no press moves a switch. What draws them is `WarningsOnMap.vue`, fetched when a layer is first on.
//
// **Map details.** Contour lines, huts and peaks are available on either base map.
//
// **Buttons to move the map** (`MapPad.vue`), for whoever cannot drag or use two fingers (WCAG 2.5.1 and 2.5.7).
//
// At the foot are Full screen (R38) and, on a touch screen, whose pinch needs two fingers, minus and plus (WCAG 2.5.1; the
// stylesheet decides who sees them). While a route is followed on a phone (`bare`, R27) 3D and Share this view are here too.
import { routeSelection } from '../../routes/selection';
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { chooseLayer, visibleLayer } from '../../record/satellite';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import SatellitePrivacy from './SatellitePrivacy.vue';
import { focusTestId, type ScreenUi } from './screen';
import WarningDays from './WarningDays.vue';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; bare: boolean }>();
const emit = defineEmits<{ share: [] }>();
const { t, path } = useI18n();

const root = useTemplateRef<HTMLElement>('root');
const { shown, leaving } = useLeaving(() => props.ui.layersOpen, root);
/** Whether this opening offers Full screen: there it is a tool, and the row must not change on the panel's way out. */
const offersFull = ref(true);
/** A guest who pressed the heatmap: the prompt that says what signing in is for. */
const asking = ref(false);
watch(
    () => props.ui.layersOpen,
    (open) => {
        if (!open) return;
        offersFull.value = !props.ui.fullscreen;
        asking.value = false;
    },
);

const routes = routeSelection(props.ctl).state;
const settings = computed(() => props.ctl.state.settings);
const shownLayer = computed(() => visibleLayer(props.ctl.state));
const shownDetails = computed(() => ({
    contours: props.ctl.state.viewOverlay.contours ?? settings.value.contours,
    huts: props.ctl.state.viewOverlay.huts ?? settings.value.huts,
    peaks: props.ctl.state.viewOverlay.peaks ?? settings.value.peaks,
}));
const signedIn = computed(() => props.ctl.state.account.kind === 'account');
const heatOn = computed(() => signedIn.value && settings.value.heat);
/** Why nothing is drawn, while the heatmap is on: the view is too wide for it, or the server could not give the walks. */
const heatNote = computed(() => {
    if (!heatOn.value) return null;
    const status = props.ctl.trips.state.heat.status;
    if (status === 'too-wide') return t('map.layers.heat_too_wide');
    return status === 'failed' ? t('map.layers.heat_failed') : null;
});

const LAYERS = [
    { layer: 'outdoor', icon: 'mountain-snow', text: 'map.layers.outdoor' },
    { layer: 'satellite', icon: 'globe', text: 'map.layers.satellite' },
] as const;
/** Each is a setting, and its name is the text `map.layers.<detail>`. */
const DETAILS = [
    { detail: 'contours', icon: 'contours' },
    { detail: 'huts', icon: 'house' },
    { detail: 'peaks', icon: 'mountain' },
] as const;

/** Each is a setting, and its name is the text `map.warnings.<source>`. */
const WARNINGS = [
    { source: 'avalanche', icon: 'triangle-alert' },
    { source: 'flood', icon: 'waves' },
    { source: 'landslide', icon: 'rockslide' },
] as const;
const warned = computed(() => WARNINGS.some(({ source }) => settings.value[source]));

/** My tracks is on and there is none to draw. It is said here: the toast would come up under the panel. */
const noTracks = ref(false);
watch(
    () => props.ui.layersOpen && settings.value.tracks,
    () => (noTracks.value = false),
);
async function tracks() {
    const next = !settings.value.tracks;
    props.ctl.setSetting('tracks', next);
    if (!next) return;
    // "Nothing to draw" is what the map would be given (a trip whose every fix is hidden has no line), not whether trips exist.
    const lines = await props.ctl.tracks();
    noTracks.value = lines.length === 0 && settings.value.tracks && props.ui.layersOpen;
}
function heat() {
    if (!signedIn.value) {
        asking.value = true;
        return;
    }
    props.ctl.setSetting('heat', !settings.value.heat);
}
function share() {
    props.ui.layersOpen = false;
    focusTestId('map-layers');
    emit('share');
}
function full() {
    props.ui.layersOpen = false;
    props.ui.fullscreen = true;
    focusTestId('map-fullscreen');
}
</script>

<template>
    <div
        v-if="shown"
        id="map-layers-menu"
        ref="root"
        class="map-layers-menu glass comes from-button"
        :inert="leaving"
        data-testid="map-layers-menu"
        role="group"
        :aria-label="t('map.layers.open')"
    >
        <div v-if="ctl.state.satelliteAccess !== 'disabled'" class="map-bases">
            <button
                v-for="{ layer, icon, text } in LAYERS"
                :key="layer"
                type="button"
                class="map-base"
                :data-testid="`map-layer-${layer}`"
                :data-state="shownLayer === layer ? 'on' : 'off'"
                :aria-pressed="shownLayer === layer"
                :aria-describedby="layer === 'satellite' ? 'map-satellite-notice' : undefined"
                @click="chooseLayer(ctl, layer)"
            >
                <AppIcon :name="icon" /><span>{{ t(text) }}</span>
            </button>
        </div>
        <SatellitePrivacy
            v-if="ctl.state.satelliteAccess !== 'disabled'"
            id="map-satellite-notice"
            class="map-satellite-notice"
            data-testid="map-satellite-notice"
        />
        <hr v-if="ctl.state.satelliteAccess !== 'disabled'" class="map-rule" />
        <div role="group" aria-labelledby="map-layers-trips">
            <p id="map-layers-trips" class="map-layers-title">{{ t('map.layers.trips') }}</p>
            <button
                type="button"
                class="map-layer"
                role="switch"
                data-testid="map-routes"
                :data-state="settings.routes ? 'on' : 'off'"
                :aria-checked="settings.routes"
                @click="ctl.setSetting('routes', !settings.routes)"
            >
                <AppIcon name="signpost" /><span
                    >{{ t('map.finder.tab_public')
                    }}<small v-if="routes.activity"> · {{ routes.activity }}</small></span
                ><i aria-hidden="true"></i>
            </button>
            <button
                type="button"
                class="map-layer"
                role="switch"
                data-testid="map-tracks"
                :data-state="settings.tracks ? 'on' : 'off'"
                :aria-checked="settings.tracks"
                @click="tracks"
            >
                <AppIcon name="route" /><span>{{ t('map.tracks.switch') }}</span><i aria-hidden="true"></i>
            </button>
            <SaidLine
                :text="noTracks && t('map.tracks.none')"
                class="map-ask"
                role="status"
                data-testid="map-tracks-none"
            />
            <button
                type="button"
                class="map-layer"
                role="switch"
                data-testid="map-layer-heatmap"
                :data-state="heatOn ? 'on' : 'off'"
                :aria-checked="heatOn"
                @click="heat"
            >
                <AppIcon name="flame" /><span>{{ t('map.layers.heatmap') }}</span><i aria-hidden="true"></i>
            </button>
            <div v-if="heatOn" class="heat-legend" data-testid="map-heat-legend">
                <span>{{ t('map.layers.heat_one') }}</span><span>{{ t('map.layers.heat_many') }}</span>
            </div>
            <button
                v-if="signedIn"
                type="button"
                class="map-layer map-layer-part"
                role="switch"
                data-testid="map-heat-friends"
                :data-state="settings.heatFriends ? 'on' : 'off'"
                :aria-checked="settings.heatFriends"
                :disabled="!heatOn"
                @click="props.ctl.setSetting('heatFriends', !settings.heatFriends)"
            >
                <span>{{ t('map.layers.heat_friends') }}</span><i aria-hidden="true"></i>
            </button>
            <SaidLine :text="heatNote" class="map-ask" role="status" data-testid="map-heat-note" />
            <p v-if="asking" class="map-ask comes" data-testid="map-heat-signin">
                {{ t('map.guest.sign_in_for') }}
                <a class="btn primary" :href="path('/logg-inn')">{{ t('nav.login') }}</a>
            </p>
        </div>
        <div v-if="ui.radar" role="group" aria-labelledby="map-layers-weather">
            <p id="map-layers-weather" class="map-layers-title">{{ t('map.radar.group') }}</p>
            <button
                type="button"
                class="map-layer"
                role="switch"
                data-testid="map-layer-radar"
                :data-state="ui.radarOn ? 'on' : 'off'"
                :aria-checked="ui.radarOn"
                @click="props.ui.radarOn = !ui.radarOn"
            >
                <AppIcon name="cloud-rain" /><span>{{ t('map.radar.switch') }}</span><i aria-hidden="true"></i>
            </button>
        </div>
        <div v-if="ui.warnings" role="group" aria-labelledby="map-layers-warnings">
            <p id="map-layers-warnings" class="map-layers-title">{{ t('map.warnings.group') }}</p>
            <button
                v-for="{ source, icon } in WARNINGS"
                :key="source"
                type="button"
                class="map-layer"
                role="switch"
                :data-testid="`map-layer-${source}`"
                :data-state="settings[source] ? 'on' : 'off'"
                :aria-checked="settings[source]"
                @click="props.ctl.setSetting(source, !settings[source])"
            >
                <AppIcon :name="icon" /><span>{{ t(`map.warnings.${source}`) }}</span><i aria-hidden="true"></i>
            </button>
            <div class="map-warning-row">
                <WarningDays
                    :day="ui.warningDay"
                    :disabled="!warned"
                    testid="map-warning-day"
                    @day="props.ui.warningDay = $event"
                />
                <button
                    type="button"
                    class="map-warning-list"
                    data-testid="map-warning-list"
                    :aria-label="t('map.warnings.regions')"
                    :title="t('map.warnings.regions')"
                    :disabled="!warned"
                    @click="props.ui.warningList = true"
                >
                    <AppIcon name="list" />
                </button>
            </div>
        </div>
        <div role="group" aria-labelledby="map-layers-details">
            <p id="map-layers-details" class="map-layers-title">{{ t('map.layers.details') }}</p>
            <button
                v-for="{ detail, icon } in DETAILS"
                :key="detail"
                type="button"
                class="map-layer"
                role="switch"
                :data-testid="`map-layer-${detail}`"
                :data-state="shownDetails[detail] ? 'on' : 'off'"
                :aria-checked="shownDetails[detail]"
                @click="props.ctl.setSetting(detail, !shownDetails[detail])"
            >
                <AppIcon :name="icon" /><span>{{ t(`map.layers.${detail}`) }}</span><i aria-hidden="true"></i>
            </button>
            <button
                type="button"
                class="map-layer"
                role="switch"
                data-testid="map-pad-switch"
                :data-state="settings.pad ? 'on' : 'off'"
                :aria-checked="settings.pad"
                @click="ctl.setSetting('pad', !settings.pad)"
            >
                <AppIcon name="move" /><span>{{ t('map.pad.switch') }}</span><i aria-hidden="true"></i>
            </button>
        </div>
        <hr class="map-rule" :class="{ 'map-layers-zoom': !offersFull && !bare }" />
        <div v-if="bare" class="map-layers-more">
            <button
                type="button"
                class="map-layer"
                role="switch"
                data-testid="map-3d"
                :data-state="view.mode === '3d' ? 'on' : 'off'"
                :aria-checked="view.mode === '3d'"
                @click="view.setMode(view.mode === '3d' ? '2d' : '3d')"
            >
                <AppIcon name="mountain-snow" /><span>{{ t('map.tools.three_d') }}</span><i aria-hidden="true"></i>
            </button>
            <button type="button" class="map-layer" data-testid="map-view-share" @click="share">
                <AppIcon name="link-2" /><span>{{ t('map.tools.share') }}</span>
            </button>
        </div>
        <div class="map-layers-foot">
            <button
                v-if="offersFull"
                type="button"
                class="map-layer"
                :data-testid="ui.fullscreen ? undefined : 'map-fullscreen'"
                data-state="off"
                @click="full"
            >
                <AppIcon name="maximize-2" /><span>{{ t('map.tools.full') }}</span>
            </button>
            <div class="map-layers-zoom">
                <button
                    type="button"
                    data-testid="map-layers-zoom-out"
                    :aria-label="t('map.tools.zoom_out')"
                    :disabled="view.atMinZoom"
                    @click="view.zoomOut()"
                >
                    <AppIcon name="minus" />
                </button>
                <button
                    type="button"
                    data-testid="map-layers-zoom-in"
                    :aria-label="t('map.tools.zoom_in')"
                    :disabled="view.atMaxZoom"
                    @click="view.zoomIn()"
                >
                    <AppIcon name="plus" />
                </button>
            </div>
        </div>
    </div>
</template>
