<script setup lang="ts">
// The place on the map screen where the weather stands, when the site has it or the danger warnings switched on. The chip is a
// piece of its own (`WeatherChip.vue`) and so are its texts (`/map/weather-texts`): both are fetched the first time the map
// stops close enough for there to be a "here", and nothing of them is in the page's first load or its document. A fetch that
// fails is tried again when the map has stopped later, not before a minute has passed; the map says nothing of it.
//
// With the weather off the chip is fetched all the same, without the weather's texts, for the warnings' sign (R52): at the
// same moment whatever is warned there, so that the request says nothing about the place.
//
// The forecast panel (`WeatherBox.vue`, `/map/weather-box-texts`) is fetched once the chip is about to be pressed (a pointer
// over it or down on it, or the focus), so that the first press answers at once: it says nothing of a place. With the browser's
// data saver on it waits for the press. It shows the chip's answer: it asks nothing itself. A fetch ahead that fails is silent;
// the press tries again, and says so in the chip's words if that fails too. Whether it is
// open is the screen's (`ui.weatherOpen`), because the chip, the bar, the finder and Escape all go by it.
//
// It is a virtual-DOM component for the reason `ShareHost.vue` gives: a Vapor `<component :is>` for a piece that loads later
// costs every page's first file 2.4 KB.
import { onBeforeUnmount, shallowRef, watch, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { MapView } from '../../map/view';
import { mayFetchAhead } from '../../record/ahead';
import type { Controller } from '../../record/controller';
import type { Shown } from '../../weather/model';
import { closeWeather, type ScreenUi } from './screen';
import { twice } from './share-sheet-source';
import { MIN_ZOOM, weatherSource } from './weather-source';

const props = withDefaults(defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; weather?: boolean }>(), {
    weather: true,
});

const page = useI18n();
const { source } = usePanelTexts(page);
const loadTexts = source(() => weatherSource.texts(page.path('/map/weather-texts')));
const loadBoxTexts = source(() => twice(() => weatherSource.texts(page.path('/map/weather-box-texts'))));
const Chip = shallowRef<Component | null>(null);
/** No new try before this time; `Infinity` while one is on its way and once the chip is here. */
let notBefore = 0;
let gone = false;

watch(
    () => props.view.at,
    async (at) => {
        if (!at || at.zoom < MIN_ZOOM || Date.now() < notBefore) return;
        notBefore = Infinity;
        try {
            const [module] = await Promise.all([weatherSource.chip(), props.weather && loadTexts()]);
            if (gone) return;
            Chip.value = module.default;
        } catch {
            notBefore = Date.now() + 60_000;
        }
    },
    { immediate: true },
);

/** The chip's answer. An open panel keeps the last one to ease out with; a closed one holds nothing the chip has not. */
const forecast = shallowRef<Shown | null>(null);
const Box = shallowRef<Component | null>(null);
/** The panel's code and texts on their way, asked for ahead or by a press. */
let coming: Promise<void> | null = null;
let fetching = false;
/** The press that waits for the panel to be fetched is still wanted. */
let wanted = false;
// A panel that comes late would cover what has been opened or begun since the press: the finder, or a walk.
watch(
    () => [props.ctl.state.panel === 'finder', props.ctl.state.recorder.phase !== 'idle'],
    (now, before) => {
        if (now.some((on, at) => on && !before[at])) wanted = false;
    },
);

function keep(shown: Shown | null) {
    props.ui.yrCell = shown?.cell;
    if (shown || !props.ui.weatherOpen) forecast.value = shown;
}

function show(failed: string) {
    if (Box.value) props.ui.weatherOpen = true;
    else {
        wanted = true;
        void fetchBox(failed);
    }
}

async function load() {
    const [module] = await Promise.all([twice(() => weatherSource.box()), loadBoxTexts()]);
    if (gone) return;
    Box.value = module.default;
}
/** One fetch at a time; one that failed is not kept. */
function loaded() {
    return (coming ??= load().finally(() => (coming = null)));
}

function ahead() {
    if (!Box.value && mayFetchAhead()) loaded().catch(() => {});
}

async function fetchBox(failed: string) {
    if (fetching) return;
    fetching = true;
    try {
        // One on its way since before the press may fail: the press has a try of its own.
        await (coming ? coming.catch(loaded) : loaded());
        if (gone) return;
        // The chip can have gone while the panel was fetched, with the forecast or for full screen, the review or a zone being
        // placed: opened now, or left to open for a later forecast, it would come out of nowhere. And the person can have gone
        // on to something else, a field or the layers menu, which the panel would take the focus from.
        const chip = document.querySelector('[data-testid="map-weather"]:not([inert])');
        const waiting = !document.activeElement || [document.body, chip].includes(document.activeElement);
        props.ui.weatherOpen = wanted && !!chip && waiting && !props.ui.layersOpen;
    } catch {
        if (!gone && wanted) props.ui.say(failed);
    } finally {
        fetching = false;
    }
}

onBeforeUnmount(() => {
    gone = true;
    props.ui.yrCell = undefined;
    props.ui.weatherOpen = false;
});
</script>

<template>
    <!-- The panel first: the chip's words fade over it while the one becomes the other (`weather-grow.ts`). -->
    <!-- The radar joins the forecast here on wide maps. The two cards then share a scrollbar. -->
    <div v-if="Box && forecast" class="wx-stack">
        <div class="wx-cards">
            <component
                :is="Box"
                :shown="forecast"
                :open="props.ui.weatherOpen"
                :warnings="props.ui.warnedHere"
                :radar="props.ui.radar ? { on: props.ui.radarOn, offer: props.ui.radarOffer } : undefined"
                @radar="props.ui.radarOn = !props.ui.radarOn"
                @close="(takeFocus?: boolean) => closeWeather(props.ui, takeFocus)"
            />
        </div>
    </div>
    <component
        :is="Chip"
        v-if="Chip"
        :ctl="props.ctl"
        :ui="props.ui"
        :view="props.view"
        :weather="props.weather"
        @forecast="keep"
        @open="show"
        @near="ahead"
    />
</template>
