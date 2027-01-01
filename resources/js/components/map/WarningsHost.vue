<script setup lang="ts">
// The place of the danger warnings on the map screen (R52), when the site has them switched on. What draws them and asks for
// them (`WarningsOnMap.vue`, `resources/js/warnings/`) and their texts (`/map/warning-texts`) are fetched the first time the
// layer is on, the map stops close enough for a "here" (the chip's sign needs them then, wherever that is), a route is
// previewed (its warnings are listed, whichever route it is) or a walk is recorded or a route followed (they are then kept on
// the device), and nothing of it is in the page's first load. While the layer is on, a fetch that fails is said on the map, so
// that an empty map is not read as nothing warned, and one that takes long, of that code or of the warnings themselves, is said
// too. The forecast panel is told both. A failed fetch is tried again when the network is back, when the layer is pressed again,
// and when the map stops after a minute.
//
// It is a virtual-DOM component for the reason `ShareHost.vue` gives: a Vapor `<component :is>` for a piece that loads later
// costs every page's first file 2.4 KB.
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { useSlowMapLoad, type ScreenUi } from './screen';
import { twice } from './share-sheet-source';
import { warningsSource } from './warnings-source';
import { MIN_ZOOM } from './weather-source';

/** `weather` is the site's switch for MET's warnings (`YR_ENABLED`, with the warnings' own). */
const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; weather?: boolean }>();
const page = useI18n();
const { t } = page;
const { source } = usePanelTexts(page);
const loadTexts = source(() => twice(() => warningsSource.texts(page.path('/map/warning-texts'))));

const on = computed(() => {
    const { avalanche, flood, landslide } = props.ctl.state.settings;
    return props.ui.warnings && (avalanche || flood || landslide);
});
/** The map has stopped close enough for a "here", as the weather's chip asks of it. It says nothing about where. */
const near = ref(false);
/** A route has been previewed: from then on the warnings are wanted as after such a stop. */
const previewed = ref(false);
const walking = computed(() => props.ctl.state.recorder.phase !== 'idle' || !!props.ctl.trips.state.follow);
const OnMap = shallowRef<Component | null>(null);
const failed = ref(false);
/** A fetch is on its way, or what it was to bring is here. */
let taken = false;
/** A map that stops tries a failed fetch again only from this time on. */
let notBefore = 0;

async function fetchCode() {
    if (!(on.value || near.value || previewed.value || walking.value) || taken) return;
    taken = true;
    try {
        const [module] = await Promise.all([twice(() => warningsSource.map()), loadTexts()]);
        OnMap.value = module.default;
        failed.value = false;
    } catch {
        failed.value = true;
        notBefore = Date.now() + 60_000;
        taken = false;
    }
}
watch(on, fetchCode, { immediate: true });
watch(walking, fetchCode, { immediate: true });
watch(
    () => props.view.at,
    (at) => {
        if (!at || at.zoom < MIN_ZOOM) return;
        near.value = true;
        if (Date.now() >= notBefore) void fetchCode();
    },
    { immediate: true },
);
watch(
    () => !!props.ui.routeLine,
    (open) => {
        if (!open) return;
        previewed.value = true;
        if (Date.now() >= notBefore) void fetchCode();
    },
    { immediate: true },
);
// The preview, which is there before that code, says the same of it as the panel below.
watch(
    () => [!!props.ui.routeLine, failed.value, OnMap.value, page.locale] as const,
    ([open, failed, code]) => {
        if (code) return;
        const note = failed
            ? { text: t('map.warnings.failed'), href: 'https://www.varsom.no/' }
            : { text: t('map.warnings.fetching') };
        props.ui.warnedAlong = open ? { title: t('map.warnings.group'), rows: [], notes: [note], foot: null } : null;
    },
    { immediate: true },
);
// Until that code can say what is warned here, the panel says that it is on its way or could not be had.
watch(
    () => [near.value, failed.value, OnMap.value, page.locale] as const,
    ([near, failed, code]) => {
        if (code || !near) return;
        const note = { text: t(failed ? 'map.warnings.failed' : 'map.warnings.fetching') };
        props.ui.warnedHere = { sign: null, rows: [], notes: [note], foot: null };
    },
    { immediate: true },
);
onBeforeUnmount(() => (props.ui.warnedHere = props.ui.warnedAlong = null));

/** Whether what is to be drawn is still on its way; `WarningsOnMap.vue` says when it is not. */
const waiting = ref(true);
const slow = useSlowMapLoad(() => on.value && !failed.value && waiting.value);
const late = useTemplateRef<HTMLElement>('late');
const { shown: fetching, leaving } = useLeaving(() => slow.value && t('map.warnings.fetching'), late);

window.addEventListener('online', fetchCode);
onBeforeUnmount(() => window.removeEventListener('online', fetchCode));
</script>

<template>
    <component
        :is="OnMap"
        v-if="OnMap"
        :ctl="props.ctl"
        :ui="props.ui"
        :view="props.view"
        :on="on"
        :near="near || previewed"
        :walking="walking"
        :weather="!!props.weather"
        @waiting="waiting = $event"
    />
    <!-- There before its words, or they would not be read out (`SaidLine.vue`), and without room of its own while it is empty. -->
    <div role="status" class="flex flex-col items-center gap-2 empty:absolute">
        <p v-if="!OnMap && failed && on" class="map-note comes from-below" data-testid="map-warnings-note">
            {{ t('map.warnings.failed') }}
        </p>
        <p
            v-if="fetching"
            ref="late"
            class="map-note comes from-below"
            :inert="leaving"
            data-testid="map-warnings-fetching"
        >
            {{ fetching }}
        </p>
    </div>
</template>
