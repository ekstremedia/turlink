<script setup lang="ts">
// The place of the precipitation radar on the map screen (R54), when the site has it. What draws it and asks for it
// (`RadarOnMap.vue`, `resources/js/radar/`) and its texts (`/map/radar-texts`) are fetched the first time the layer is on, or
// when the forecast panel opens, which then has a switch for it where there is something to see. Nothing of it is in the page's
// first load. While the layer is on, a fetch that takes long or fails is said on the map, so that an empty map is not read as
// a dry one. A failed fetch is tried again when the network is back, when the layer is switched on again, and when the
// map stops after a minute.
//
// It is a virtual-DOM component for the reason `ShareHost.vue` gives: a Vapor `<component :is>` for a piece that loads later
// costs every page's first file 2.4 KB.
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import { mayFetchAhead } from '../../record/ahead';
import type { Controller } from '../../record/controller';
import { FORGET_EVENT, RADAR_KEY } from '../../weather/forget';
import { radarSource } from './radar-source';
import { useSlowMapLoad, type ScreenUi } from './screen';
import { twice } from './share-sheet-source';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    view: MapView;
    /** A trip is reviewed or a zone placed, and the radar is off the map until that is done. */
    away: boolean;
    /** The strip is one row. */
    compact: boolean;
    /** A sheet or menu needs the strip’s space. The radar stays on. */
    covered: boolean;
}>();
const page = useI18n();
const { t } = page;
const { source } = usePanelTexts(page);
const loadTexts = source(() => twice(() => radarSource.texts(page.path('/map/radar-texts'))));

// Only a site with the radar mounts this host. Restore the latest picture at rest, without replaying the hour.
const restored = ref(false);
try {
    const choice = localStorage.getItem(RADAR_KEY);
    if (choice === 'open' || choice === 'hidden') {
        props.ui.radarMode = choice;
        restored.value = true;
    }
} catch {}
// The map can temporarily hide the layer or the strip. Only the person's switches change this preference.
watch(
    () => props.ui.radarMode,
    (choice) => {
        // A shortcut reopens at the newest picture. Only a fresh start can autoplay.
        if (choice !== 'open') restored.value = choice === 'hidden';
        try {
            if (choice) localStorage.setItem(RADAR_KEY, choice);
            else localStorage.removeItem(RADAR_KEY);
        } catch {}
    },
    { flush: 'sync' },
);
function forget() {
    props.ui.radarOn = false;
}
window.addEventListener(FORGET_EVENT, forget);

const on = computed(() => props.ui.radarOn && !props.away);
// A saved shortcut needs neither the radar chunk nor its pictures until it is pressed.
watch(
    () => (props.ui.radarMode && !props.away && !props.covered ? t('map.radar.switch') : ''),
    (label) => (props.ui.radarTool = label),
    { immediate: true },
);
/** Once the forecast offers the switch it needs no more pictures, even after a press turns the radar off. */
const asked = computed(() => props.ui.weatherOpen && !props.ui.radarOffer);
watch(
    () => props.ui.weatherOpen,
    (open) => {
        // It stays as it was while the panel is on its way out.
        if (open) props.ui.radarOffer = !!props.ui.radarMode || !mayFetchAhead();
    },
    { immediate: true },
);

const OnMap = shallowRef<Component | null>(null);
const failed = ref(false);
/** A fetch is on its way, or what it was to bring is here. */
let taken = false;
/** A map that stops tries a failed fetch again only from this time on. */
let notBefore = 0;

async function fetchCode() {
    if (!(on.value || asked.value) || taken) return;
    taken = true;
    try {
        const [module] = await Promise.all([twice(() => radarSource.map()), loadTexts()]);
        OnMap.value = module.default;
        failed.value = false;
    } catch {
        failed.value = true;
        notBefore = Date.now() + 60_000;
        taken = false;
    }
}
watch([on, asked], fetchCode, { immediate: true });
watch(
    () => props.view.at,
    () => Date.now() >= notBefore && fetchCode(),
);
window.addEventListener('online', fetchCode);

const slow = useSlowMapLoad(() => on.value && !OnMap.value && !failed.value);
const note = useTemplateRef<HTMLElement>('note');
const { shown: said, leaving } = useLeaving(() => {
    if (!on.value || OnMap.value) return null;
    return failed.value ? t('map.radar.failed') : slow.value && t('map.radar.fetching');
}, note);
onBeforeUnmount(() => {
    props.ui.radarTool = '';
    window.removeEventListener(FORGET_EVENT, forget);
    window.removeEventListener('online', fetchCode);
});
</script>

<template>
    <component
        :is="OnMap"
        v-if="OnMap"
        :ctl="props.ctl"
        :ui="props.ui"
        :view="props.view"
        :on="on"
        :restored="restored"
        :asked="asked"
        :compact="props.compact"
        :covered="props.covered"
    />
    <!-- There before its words, or they would not be read out (`SaidLine.vue`), and without room of its own while it is empty. -->
    <div role="status" class="empty:absolute">
        <p v-if="said" ref="note" class="map-note comes from-below" :inert="leaving" data-testid="map-radar-loading">
            {{ said }}
        </p>
    </div>
</template>
