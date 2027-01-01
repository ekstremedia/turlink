<script setup vapor lang="ts">
// The foot of the map: the scale bar at the left and the credits at the right (R42), on one line without a pane. The credits in
// short are the button (`map-credits-button`: "© OpenMapTiles © OpenStreetMap", over Satellite "© Esri © OpenStreetMap" on paper,
// because Esri asks for its name to be on the map as long as its photographs are). A press grows the line's button into a box
// with the whole text and an OK (`map-credits-box`), and OK shrinks it into the button again. The text and the scale are
// MapLibre's own elements (`view.credits`, `view.scale`), which follow the map; the line, the box and the button are ours,
// because the library's button shuts at every drag of the map and rings blue at a click.
//
// While the danger warnings are drawn (R52) NVE is credited on both, and MET Norway while the radar is on (R54): a line over the
// short one, and the whole words with a link in the box, for the radar with its licence. The radar's strip names MET Norway in
// its key: while that is there the line does not say it again.
//
// Satellite's box is open until the person has pressed OK on it once; that is kept on the device. After that, and on Outdoor, the
// credits start as the button. The person shuts the box with OK or Escape, and full screen (R38) and the placing of a hidden
// zone shut it too. That is no OK: Satellite's is open again afterwards.
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useCreditMotion } from './credit-motion';
import type { Controller } from '../../record/controller';
import { visibleLayer } from '../../record/satellite';
import { useMedia, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; pane: boolean }>();
const page = useI18n();
const { t } = page;

const box = useTemplateRef<HTMLElement>('box');
const text = useTemplateRef<HTMLElement>('text');
const scale = useTemplateRef<HTMLElement>('scale');
const ok = useTemplateRef<HTMLButtonElement>('ok');
const button = useTemplateRef<HTMLButtonElement>('button');

/** The person opened the box with the button. */
const asked = ref(false);
const satellite = computed(() => visibleLayer(props.ctl.state) === 'satellite');
/** The day of the catalogue's data, while its paths or an outing from it are drawn. */
const dataDay = computed(() =>
    props.ctl.state.panel === 'finder' || props.ui.previewRoute || props.ctl.trips.state.follow?.source === 'outing'
        ? props.view.sourceDay
        : '',
);
/** The warnings whose layers are on, and NVE's words for each (R52). */
const warned = computed(() => {
    if (!props.ui.warnings) return [];
    const { avalanche, flood, landslide } = props.ctl.state.settings;
    const sources = [
        { on: avalanche, text: t('map.warnings.credit'), page: '' },
        { on: flood, text: t('map.warnings.credit_flood'), page: 'flom-og-jordskred/varsling/' },
        { on: landslide, text: t('map.warnings.credit_landslide'), page: 'flom-og-jordskred/varsling/' },
    ];
    return sources.filter((source) => source.on);
});
/** What our own layers show, in short, while they are on. */
const short = computed(() =>
    [warned.value.length > 0 && t('map.warnings.credit_short'), props.ui.radarCredit && t('map.radar.credit_short')]
        .filter(Boolean)
        .join(' · '),
);
/** NVE's warnings in Norwegian or English, as they are read. */
const varsom = computed(() =>
    page.locale === 'nb' || page.locale === 'nn' ? 'https://www.varsom.no/' : 'https://www.varsom.no/en/',
);
const wanted = computed(() => asked.value || (satellite.value && !props.ctl.state.settings.creditsRead));
/** In full screen, and while a zone is placed, the box is asked for there, or it is shut. */
const apart = computed(() => props.ui.fullscreen || props.ctl.state.placing !== null);
const askedApart = ref(false);
/**
 * With a pane at its foot a low map has no room for the box and a toast: the box gives way while something
 * is said, and is back after it.
 */
const low = useMedia('(max-height: 612px)');
const saying = computed(() => low.value && props.pane && props.ui.toasts.messages.length > 0);
const open = computed(() => (apart.value ? askedApart.value : wanted.value && !saying.value));

// The library's elements go into their places when the map is up, and again if the map is started anew.
watch(
    () => [props.view.credits, text.value, props.view.scale, scale.value] as const,
    ([credits, place, bar, slot]) => {
        if (credits) place?.replaceChildren(credits);
        if (bar) slot?.replaceChildren(bar);
    },
    { immediate: true, flush: 'post' },
);

useCreditMotion(() => open.value, button, box);
watch(
    () => [props.ui.fullscreen, props.ctl.state.placing !== null],
    ([, placing]) => {
        askedApart.value = false;
        if (placing) asked.value = false;
    },
);

/**
 * The second of two fast presses lands on what the first one brought: it would select a word there, or follow a link. Only that
 * one is stopped: with the first one stopped too the browser takes the focus that `show` gives for a
 * keyboard's, and draws the ring.
 */
function pressed(event: MouseEvent) {
    if (event.detail > 1) event.preventDefault();
}

/** OK or the button: the other one takes its place, with the focus. */
async function show(opened: boolean) {
    if (apart.value) askedApart.value = opened;
    asked.value = opened;
    if (!opened && satellite.value) props.ctl.setSetting('creditsRead', true);
    await nextTick();
    (opened ? ok : button).value?.focus({ preventScroll: true });
}
</script>

<template>
    <!-- No map, no credits: the texts come with it. -->
    <div v-show="view.credits" class="map-credits" data-testid="map-credits" :data-state="open ? 'open' : 'shut'">
        <div
            v-show="open"
            ref="box"
            class="map-credits-box glass"
            role="group"
            :aria-label="t('map.credits.label')"
            data-testid="map-credits-box"
            @mousedown="pressed"
            @click="pressed"
            @keydown.esc.prevent="show(false)"
        >
            <div class="map-credits-sources">
                <div ref="text" class="map-credits-text"></div>
                <p v-if="dataDay" data-testid="map-credits-day">Turrutebasen, {{ dataDay }}</p>
                <p v-for="source in warned" :key="source.text" data-testid="map-credits-warnings">
                    <a
                        :href="source.page ? `https://www.varsom.no/${source.page}` : varsom"
                        target="_blank"
                        rel="noopener noreferrer"
                        >{{ source.text }}</a
                    >
                </p>
                <p v-if="ui.radarOn" data-testid="map-credits-radar">
                    <a href="https://www.met.no/en" target="_blank" rel="noopener noreferrer">{{
                        t('map.radar.credit')
                    }}</a>
                    (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer"
                        >CC BY 4.0</a
                    >)
                </p>
            </div>
            <button ref="ok" type="button" class="btn outline" data-testid="map-credits-ok" @click="show(false)">
                {{ t('map.credits.ok') }}
            </button>
        </div>
        <div v-show="!open" class="map-credits-line">
            <span class="sr-only">{{ t('map.credits.scale') }}: </span>
            <div ref="scale" class="map-scale"></div>
            <button
                ref="button"
                type="button"
                class="map-credits-button"
                :class="{ 'on-paper': satellite }"
                aria-expanded="false"
                :title="t('map.credits.label')"
                data-testid="map-credits-button"
                @mousedown="pressed"
                @click="show(true)"
            >
                <span v-if="short" class="map-credits-warned">{{ short }}</span>
                <span
                    ><span class="sr-only">{{ t('map.credits.label') }}: </span
                    >{{ satellite ? t('map.credits.satellite') : t('map.credits.outdoor') }}</span
                >
            </button>
        </div>
    </div>
</template>
