<script setup vapor lang="ts">
// The weather where the map looks (`map-weather`), top left over the map: the symbol of MET's code, whole degrees, and
// the rain when it rains, or in its place the radar's word on when rain starts or stops within two hours
// (`weather/rain.ts`), counted down each minute. A button whose name says it all in words. It follows the map once the
// map has stopped, and it is gone, asking nothing, while the page is hidden, in full screen, in the review and while a
// zone is placed, and where the finder leaves too little map for it; it stays while a walk is recorded. What may be
// asked and when is `resources/js/weather/`'s; here is only what is on screen.
//
// A press opens the forecast panel, which the host (`WeatherHost.vue`) fetches when a press is `near`: `forecast` gives it the
// answer this chip has, and `open` carries what to say where the panel cannot be fetched. The chip grows into it
// (`weather-grow.ts`). While it is open the chip is off the screen, and goes on asking as before; whatever would take
// the chip away closes the panel.
//
// Where the danger warnings have something where the map looks (`ui.warnedHere`, R52), their sign is on the chip and its
// levels first in the name. Where the weather is silent (MET down, unreadable storage, `weather` off) the sign stands alone, and
// a press opens the whole warning. The warnings ask about no place, so nothing of the weather's zone rules is theirs.
//
// The finder's preview of a reviewed outing says where it begins (`ui.startAt`), and this, which holds the one client, asks
// about the rain there and answers how long to wait (`ui.startWait`): never while a walk is recorded, in any window.
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import '../../../css/weather.css';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { createWeather } from '../../weather/client';
import { currentHour, OSLO, symbolWords, type Shown } from '../../weather/model';
import { chipSentence, startWait, type Rain } from '../../weather/rain';
import { closeWeather, useMedia, type ScreenUi } from './screen';
import WarningSign from './WarningSign.vue';
import WeatherSymbol from './WeatherSymbol.vue';

const props = defineProps<{
    ctl: Controller;
    ui: ScreenUi;
    view: MapView;
    /** The site has the weather on; without it nothing of it is asked, and the chip is the warnings' sign alone. */
    weather: boolean;
}>();
const emit = defineEmits<{ forecast: [shown: Shown | null]; open: [failed: string]; near: [] }>();
const i18n = useI18n();
const { t, number, date } = i18n;

const forecast = shallowRef<Shown | null>(null);
/** The rain where the previewed outing begins. */
const ahead = shallowRef<Rain | null>(null);
const weather = props.weather
    ? createWeather({
          zones: () => props.ctl.zonesNow(),
          // The route catalogue's gate (`routes/discovery.ts`): a walk in another window too, and unread counts as one.
          walking: async () => (await props.ctl.gateState()).recording !== false,
          show: (shown) => {
              forecast.value = shown;
              emit('forecast', shown);
          },
          showStart: (rain) => (ahead.value = rain),
      })
    : null;

const pageShown = ref(!document.hidden);
function look(event: Event) {
    pageShown.value = event.type !== 'pagehide' && !document.hidden;
}
onMounted(() => {
    document.addEventListener('visibilitychange', look);
    window.addEventListener('pagehide', look);
    window.addEventListener('pageshow', look);
});
onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', look);
    window.removeEventListener('pagehide', look);
    window.removeEventListener('pageshow', look);
    weather?.dispose();
});

// A phone on its side: the finder leaves it a strip of map 60 px high, where the chip would cover the scale and the credits.
const low = useMedia('(max-height: 510px) and (max-width: 743.98px)');
/** The map is in use. */
const inUse = computed(
    () => pageShown.value && !props.ui.fullscreen && !props.ctl.trips.state.review && !props.ctl.state.placing,
);
/** And there is room for the chip. */
const active = computed(() => inUse.value && !(low.value && props.ctl.state.panel === 'finder'));
// A change of the zones looks again, so that a request which waits is held back; it sends nothing (`weather/memory.ts`).
watch(
    () => [active.value ? props.view.at : null, props.ctl.state.zones] as const,
    ([at]) => void weather?.look(at),
    { immediate: true },
);

// Its preview scrolls, so the chip's room is not asked for; and a change of the zones is the client's to hear of, not
// this watch's, which asks.
watch(
    () => (inUse.value && props.ctl.state.recorder.phase === 'idle' ? (props.ui.startAt ?? null) : null),
    (at) => void weather?.start(at),
    { immediate: true },
);

/** Counts the minutes while the radar has steps: what they say changes with the clock, a sentence or none. */
const minute = ref(0);

/** What the chip says now, or `null` for no chip. Every showing is a new object, so the clock is read again with it. */
const card = computed(() => {
    void minute.value;
    const shown = active.value ? forecast.value : null;
    if (!shown) return null;
    const hour = currentHour(shown.answer, Date.now());
    if (hour.t === undefined) return null;
    // `+ 0`: a rounded -0 would be written with a minus.
    const degrees = number(Math.round(hour.t) + 0);
    // What the radar has to say stands in the mm's place (`chipSentence`).
    const next = shown.rain ? chipSentence(i18n, shown.rain, Date.now()) : null;
    const rain = next === null && hour.rain ? number(hour.rain, { maximumFractionDigits: 1 }) : null;
    // Norway's time on a 24-hour clock, as the panel says it.
    const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: OSLO } as const;
    const fetched = shown.old ? date(shown.answer.fetched, clock) : null;
    // "from 02:58": a time on its own would read as a clock.
    const since = fetched && t('weather.chip.since', { time: fetched });
    const seen = [`${degrees}°`, next ?? (rain && `${rain} mm`), since].filter(Boolean).join(' ');
    const sky = [symbolWords(i18n, hour.sym), fetched && t('weather.chip.old', { time: fetched })]
        .filter(Boolean)
        .join(', ');
    return { sym: hour.sym, degrees, rain, next, since, seen, sky, stepped: shown.rain?.radar === 'ok' };
});

let ticker: ReturnType<typeof setInterval> | undefined;
watch(
    () => !!card.value?.stepped || ahead.value?.radar === 'ok',
    (stepped) => {
        clearInterval(ticker);
        if (stepped) ticker = setInterval(() => minute.value++, 60_000);
    },
    { immediate: true },
);
onBeforeUnmount(() => clearInterval(ticker));

/** Counted down with the clock, as the chip's sentence is. */
const wait = computed(() => {
    void minute.value;
    return startWait(ahead.value, Date.now());
});
watch(wait, (said) => (props.ui.startWait = said), { immediate: true });
onBeforeUnmount(() => (props.ui.startWait = null));

// Not for a hidden page, though the chip is away from one: the panel's link to MET opens another tab, and coming back to a
// closed panel would be a surprise.
watch(
    () => pageShown.value && !card.value,
    (away) => away && props.ui.weatherOpen && closeWeather(props.ui, false),
);

const sign = computed(() => (active.value ? (props.ui.warnedHere?.sign ?? null) : null));

const chip = useTemplateRef<HTMLElement>('chip');
// Temperature, rain and warnings can change its width while a selection is on the map. Large text makes it higher, and the
// radar's strip stands under it (`radar.css`).
watch(chip, (button, _, clean) => {
    if (!button || typeof ResizeObserver === 'undefined') return;
    const screen = button.closest<HTMLElement>('.map-screen');
    const sizing = new ResizeObserver(([entry]) => {
        props.ui.weatherWidth = entry?.borderBoxSize?.[0]?.inlineSize ?? button.offsetWidth;
        screen?.style.setProperty('--chip', `${button.offsetHeight}px`);
    });
    sizing.observe(button);
    clean(() => {
        sizing.disconnect();
        props.ui.weatherWidth = 0;
    });
});
// Only what is drawn gives way to the panel: what is asked (above) goes on whether it is open or not (R46).
const { shown, leaving } = useLeaving(
    () => (!props.ui.weatherOpen && (card.value || sign.value) ? { card: card.value, sign: sign.value } : null),
    chip,
    // Where the panel takes the chip's place, it takes the focus too.
    () => (props.ui.weatherOpen ? null : document.querySelector<HTMLElement>('[data-testid="map-layers"]')),
);
// The sign eases in and out on a chip that stays; on one that goes it goes with it.
const mark = useTemplateRef<HTMLElement>('mark');
const { shown: signed, leaving: unsigning } = useLeaving(() => shown.value?.sign, mark);
// The radar's sentence too, and the mm that takes its place waits until it has gone.
const words = useTemplateRef<HTMLElement>('words');
const { shown: sentence, leaving: unsaying } = useLeaving(() => shown.value?.card?.next, words);

/**
 * What is seen on the chip stands together in its name, in the order it is seen (WCAG 2.5.3, "Label in Name"), and the sky in
 * words after it. The sign has a number from two warnings on.
 */
const name = computed(() => {
    const { card = null, sign = null } = shown.value ?? {};
    const count = sign && sign.count > 1 && t('weather.chip.warnings', { count: number(sign.count) });
    const said = sign?.said ?? [];
    if (!card) return [...(count ? [{ text: `${count}. ` }] : []), ...said];
    const seen = [card.seen, count].filter(Boolean).join(' ');
    const weather = t('weather.chip.label', { weather: [seen, card.sky].filter(Boolean).join('. ') });
    // A danger warning is heard first.
    return [...said, { text: said.length ? `. ${weather}` : weather }];
});
/** The warnings' sign alone opens a warning, not the panel. */
function near() {
    if (shown.value?.card) emit('near');
}
function press() {
    if (shown.value?.card) emit('open', t('weather.chip.failed'));
    else shown.value?.sign?.open();
}
</script>

<template>
    <button
        v-if="shown"
        ref="chip"
        type="button"
        class="map-weather glass comes from-left"
        :class="{ 'map-weather-alone': !shown.card }"
        :inert="leaving"
        data-testid="map-weather"
        aria-haspopup="dialog"
        @click="press"
        @pointerenter="near"
        @pointerdown="near"
        @focus="near"
    >
        <!-- The name, as text and not a label: a label cannot say that an area's name is in another language. -->
        <span class="sr-only" data-testid="map-weather-name"
            ><span v-for="(part, at) in name" :key="at" :lang="'lang' in part ? part.lang : undefined">{{
                part.text
            }}</span></span
        >
        <template v-if="shown.card">
            <WeatherSymbol :code="shown.card.sym" :size="28" />
            <span class="map-weather-degrees" aria-hidden="true">{{ shown.card.degrees }}°</span>
            <span v-if="sentence" ref="words" class="map-weather-next comes" :inert="unsaying" aria-hidden="true">{{
                sentence
            }}</span>
            <span v-else-if="shown.card.rain" class="map-weather-rain" aria-hidden="true"
                >{{ shown.card.rain }} mm</span
            >
            <span v-if="shown.card.since" class="map-weather-since" aria-hidden="true">{{ shown.card.since }}</span>
        </template>
        <span v-if="signed" ref="mark" class="map-weather-sign comes from-button" :inert="unsigning" aria-hidden="true">
            <WarningSign :level="signed.level" :count="signed.count" />
        </span>
    </button>
</template>
