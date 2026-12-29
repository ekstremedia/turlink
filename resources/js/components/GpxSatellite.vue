<script setup lang="ts">
// Optional imagery for a single open file. A saved map preference never selects it for an editor.
import { onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue';
import '../../css/gpx-satellite.css';
import '../camera-icons';
import { useI18n } from '../i18n';
import type { TripMap } from '../map';
import type { StyleJson } from '../map/style';
import { useLeaving } from '../motion';
import { chooseLayer, satelliteAccess, SATELLITE_KEY } from '../record/satellite';
import { loadSettings, saveSettings } from '../record/settings';
import { closeWhenLeft } from './map/dismiss';
import SatellitePrivacy from './map/SatellitePrivacy.vue';
import AppIcon from './ui/AppIcon.vue';

const props = defineProps<{ host: HTMLElement; trip: TripMap }>();
const { t } = useI18n();
const tools = useTemplateRef<HTMLElement>('tools');
const toggle = useTemplateRef<HTMLButtonElement>('toggle');
const shortCredit = useTemplateRef<HTMLButtonElement>('shortCredit');
const layers = ref(false);
const focusOut = closeWhenLeft(tools, layers);
const { shown, leaving } = useLeaving(
    () => layers.value,
    useTemplateRef<HTMLElement>('menu'),
    () => toggle.value,
);
const selected = ref(false);
const credit = ref('');
const expanded = ref(false);
const failed = ref(false);
const picker = {
    state: { satelliteAccess: satelliteAccess(true) },
    setSetting(_key: 'layer', layer: 'satellite' | 'outdoor') {
        layers.value = false;
        if (layer === 'satellite' && selected.value) return;
        void switchLayer(layer === 'satellite');
    },
};

function escape(event: KeyboardEvent) {
    if (!layers.value) return;
    event.stopPropagation();
    event.preventDefault();
    layers.value = false;
}

let turn = 0;
async function switchLayer(satellite: boolean) {
    const mine = ++turn;
    selected.value = satellite;
    failed.value = false;
    if (!satellite) {
        props.trip.setSatellite(null);
        credit.value = '';
        return;
    }
    try {
        const response = await fetch('/map/satellite.json', { credentials: 'omit' });
        if (!response.ok) throw new Error('Missing satellite style');
        const style = (await response.json()) as StyleJson;
        // Permission can be withdrawn here or in another tab while the local file is on its way.
        if (mine !== turn || picker.state.satelliteAccess !== 'allowed') return;
        const source = style.sources.imagery;
        if (source?.type !== 'raster' || !source.attribution) throw new Error('Missing imagery credit');
        props.trip.setSatellite(style);
        credit.value = source.attribution;
        expanded.value = !loadSettings().creditsRead;
    } catch {
        if (mine !== turn) return;
        props.trip.setSatellite(null);
        selected.value = false;
        failed.value = true;
    }
}

function acknowledge() {
    expanded.value = false;
    saveSettings({ ...loadSettings(), creditsRead: true });
}

function withdraw() {
    if (picker.state.satelliteAccess !== 'allowed') return;
    picker.state.satelliteAccess = 'off';
    if (selected.value) void switchLayer(false);
}

function permissionChanged(event: StorageEvent) {
    if (event.key !== null && event.key !== SATELLITE_KEY) return;
    if (event.newValue !== 'yes') withdraw();
}

function restored(event: PageTransitionEvent) {
    if (event.persisted && satelliteAccess(true) !== 'allowed') withdraw();
}

onMounted(() => {
    // Keep Layers first in kart3d's rail even when the controls wrap into several columns.
    const rail = props.host.querySelector('.kart3d-rail');
    rail?.prepend(tools.value!);
    rail?.append(shortCredit.value!);
    window.addEventListener('storage', permissionChanged);
    window.addEventListener('pageshow', restored);
});
onBeforeUnmount(() => {
    ++turn;
    tools.value?.remove();
    shortCredit.value?.remove();
    window.removeEventListener('pageshow', restored);
    window.removeEventListener('storage', permissionChanged);
});
</script>

<template>
    <div ref="tools" class="gpx-layer-tools" @focusout="focusOut" @keydown.esc="escape">
        <button
            ref="toggle"
            class="kart3d-button"
            type="button"
            data-testid="gpx-layers"
            :title="t('map.layers.open')"
            :aria-label="t('map.layers.open')"
            :aria-expanded="layers"
            aria-controls="gpx-layers-menu"
            @click="layers = !layers"
        >
            <AppIcon name="layers" :size="21" />
        </button>
        <div
            v-if="shown"
            id="gpx-layers-menu"
            ref="menu"
            class="gpx-layers-menu comes from-button"
            :inert="leaving"
            data-testid="gpx-layers-menu"
            role="group"
            :aria-label="t('map.layers.open')"
        >
            <div class="gpx-bases">
                <button
                    type="button"
                    data-testid="gpx-outdoor"
                    :aria-pressed="!selected"
                    @click="chooseLayer(picker, 'outdoor')"
                >
                    <AppIcon name="mountain-snow" />{{ t('map.layers.outdoor') }}
                </button>
                <button
                    type="button"
                    data-testid="gpx-satellite"
                    :aria-pressed="selected"
                    :aria-busy="(selected && !credit) || undefined"
                    aria-describedby="gpx-satellite-notice"
                    @click="chooseLayer(picker, 'satellite')"
                >
                    <AppIcon name="globe" />{{ t('map.layers.satellite') }}
                </button>
            </div>
            <div id="gpx-satellite-notice" data-testid="map-satellite-notice">
                <SatellitePrivacy />
            </div>
        </div>
    </div>
    <button
        :hidden="!credit || (expanded && !layers)"
        ref="shortCredit"
        type="button"
        class="kart3d-button gpx-credit"
        :title="t('map.credits.label')"
        data-testid="gpx-satellite-credit"
        @click="expanded = true"
    >
        {{ t('gpx.satellite.credit') }}
    </button>
    <div
        v-if="!layers && ((credit && expanded) || failed)"
        class="gpx-imagery"
        role="group"
        :aria-label="t('map.credits.label')"
    >
        <p v-if="failed" role="status">{{ t('gpx.satellite.failed') }}</p>
        <div v-else data-testid="gpx-satellite-credits">
            <p>{{ credit }}</p>
            <button type="button" data-testid="gpx-satellite-ok" @click="acknowledge">
                {{ t('map.credits.ok') }}
            </button>
        </div>
    </div>
</template>
