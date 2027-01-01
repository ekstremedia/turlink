<script setup vapor lang="ts">
// The chosen day of the forecast panel (`WeatherBox.vue`), drawn on one axis (`weather/plot.ts`): the temperature as a line,
// the rain as bars, the wind as arrows, with the day's sums beside them. A step is read by pointing at it, or with the arrow
// keys; its numbers then take the day's place in the same rows. The day as a whole is the step before the first: a mouse that
// leaves, a finger on the picked step once more and the left arrow all come back to it. The panel makes a new one for each day, so that no day starts
// with another's step picked, and each is drawn from left to right as it comes (`wx-drawn` in `weather-box.css`).
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { arrowTurn, comesFrom, osloDate } from '../../weather/box';
import { weatherFormat } from '../../weather/format';
import { symbolWords, type Answer, type Day } from '../../weather/model';
import { blockAt, LINE_HEIGHT, plotOf, sumOf, type Block } from '../../weather/plot';
import WeatherSymbol from './WeatherSymbol.vue';
import WeatherValue from './WeatherValue.vue';

const props = defineProps<{ answer: Answer; day: Day; name: string; now: number }>();
const i18n = useI18n();
const { t, number } = i18n;
const { whole, degrees, hourOf, dateName, capital } = weatherFormat(i18n);

const today = computed(() => props.day.date === osloDate(props.now));
const plot = computed(() => plotOf(props.answer, props.day.date, props.now));
/** A new day is drawn. What a newer answer or a new hour changes in it afterwards is there at once. */
const fresh = ref(true);
watch(
    () => [props.answer, plot.value?.blocks[0]?.from],
    () => (fresh.value = false),
);
/** The start of the picked step: found by its time, so that a newer answer or a passing hour never moves the choice. */
const picked = ref<number | null>(null);
const pick = computed(() => plot.value?.blocks.findIndex(({ from }) => from === picked.value) ?? -1);
const block = computed(() => plot.value?.blocks[pick.value]);
/** Six of MET's hours as one step, and not one. */
const isLong = ({ hour }: Block) => (hour.span ?? 1) > 1;

function pickAt(at: number) {
    const blocks = plot.value?.blocks;
    if (blocks?.length) picked.value = blocks[Math.max(0, Math.min(blocks.length - 1, at))]!.from;
}

const drawing = useTemplateRef<HTMLElement>('drawing');
/** A finger or a pen is down on the step that was picked before it came, and has not been on another. */
let again = false;
function point(event: PointerEvent) {
    const mouse = event.pointerType === 'mouse';
    // A finger or a pen reads where it is down; a mouse wherever it is.
    if (!mouse && event.type === 'pointermove' && !event.buttons) return;
    const { left, width } = drawing.value!.getBoundingClientRect();
    if (!plot.value || !width) return;
    const before = picked.value;
    pickAt(blockAt(plot.value.blocks, ((event.clientX - left) / width) * 100));
    again = !mouse && picked.value === before && (again || event.type === 'pointerdown');
}
/** Lifted there, it shows the day again. */
function lift() {
    if (again) picked.value = null;
    again = false;
}
/** A mouse that leaves shows the day again; what a finger picked stays until it is pressed once more. */
function unpoint(event: PointerEvent) {
    if (event.pointerType === 'mouse') picked.value = null;
}
function key(event: KeyboardEvent) {
    const last = (plot.value?.blocks.length ?? 0) - 1;
    const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
    if (event.key === 'Home') pickAt(0);
    else if (event.key === 'End') pickAt(last);
    else if (!step) return;
    else if (pick.value + step < 0) picked.value = null;
    else pickAt(pick.value + step);
    event.preventDefault();
}

/** The rain and its chance, the word for none, or `null` when unknown. */
function fallen(rain: number | undefined, chance: number | undefined) {
    if (rain === undefined) return null;
    if (rain === 0) return t('weather.box.dry');
    const amount = `${number(rain, { maximumFractionDigits: 1 })} mm`;
    return chance === undefined ? amount : `${amount}, ${number(chance)} %`;
}
const speed = (wind: number) => `${whole(wind)} m/s`;
const gusting = (wind: string, gust: number | undefined) =>
    gust === undefined ? wind : `${wind}, ${t('weather.box.gust', { value: whole(gust)! })}`;

/** One step: when it is, what it is like, and its own rain and wind. */
function ofStep(step: Block) {
    const { hour, from, to, after } = step;
    const date = osloDate(from);
    const day = date === osloDate(props.now) ? t('weather.box.today') : capital(dateName(date, { weekday: 'long' }));
    const starts = degrees(hour.t);
    const ends = isLong(step) ? degrees(after) : null;
    const compass = hour.dir === undefined ? null : t(`weather.box.from.${comesFrom(hour.dir)}`);
    const wind =
        hour.wind === undefined ? null : gusting([speed(hour.wind), compass].filter(Boolean).join(' '), hour.gust);
    return {
        title: isLong(step)
            ? t('weather.box.between', { day, from: hourOf(from), to: hourOf(to) })
            : t('weather.box.at', { day, time: hourOf(from) }),
        temperature: starts && ends && starts !== ends ? t('weather.box.span', { from: starts, to: ends }) : starts,
        words: symbolWords(i18n, hour.sym)?.toLocaleLowerCase(i18n.locale),
        rain: hour.rain,
        chance: hour.chance,
        wind,
    };
}

/** The day as a whole. Today's drawing is the next twelve hours, over midnight too, so its sums are theirs and not the date's. */
function ofDay() {
    const total = today.value && plot.value ? sumOf(plot.value.blocks) : props.day;
    const wind =
        total.wind === undefined ? null : gusting(t('weather.box.up_to', { wind: speed(total.wind) }), total.gust);
    return {
        title: props.name,
        temperature: null,
        words: symbolWords(i18n, props.day.sym),
        rain: total.rain,
        chance: total.chance,
        wind,
    };
}

const reading = computed(() => (block.value ? ofStep(block.value) : ofDay()));
/** What stands to the right of the title: the day's weather, or the picked step's temperature and weather. */
const words = computed(() => {
    const { temperature, words } = reading.value;
    if (!block.value) return words;
    return [temperature ?? '–', words].filter(Boolean).join(', ');
});
/** All of the reading in one line, for a screen reader: the rows under the drawing are hidden from it, being in a slider. */
const said = computed(() => {
    const { title, temperature, words, rain, chance, wind } = reading.value;
    const unknown = t('weather.box.unknown');
    const sky = [block.value ? (temperature ?? unknown) : null, words].filter(Boolean).join(', ');
    const parts = [
        sky,
        `${t('weather.box.rain')} ${fallen(rain, chance) ?? unknown}`,
        `${t('weather.box.wind')} ${wind ?? unknown}`,
    ];
    return `${title}: ${parts.filter(Boolean).join('. ')}`;
});

const ticks = computed(() =>
    (plot.value?.ticks ?? []).map((tick, i) => ({
        time: tick.time,
        x: `${tick.x}%`,
        at: tick.x / 100,
        sky: tick.sky === null ? null : `${tick.sky}%`,
        sym: tick.hour.sym,
        label: !i && today.value ? t('weather.box.now') : hourOf(tick.time),
        temperature: degrees(tick.hour.t),
        top: `${tick.y ?? LINE_HEIGHT / 2}px`,
        wind: whole(tick.hour.wind),
        from:
            tick.hour.dir === undefined
                ? undefined
                : `${t('weather.box.wind')} ${t(`weather.box.from.${comesFrom(tick.hour.dir)}`)}`,
        turn: tick.hour.dir === undefined ? null : `${arrowTurn(tick.hour.dir)}deg`,
    })),
);
const bars = computed(() =>
    (plot.value?.blocks ?? [])
        .filter(({ bar }) => bar)
        .map((step) => ({
            from: step.from,
            dim: !!block.value && block.value.from !== step.from,
            style: {
                '--at': step.x / 100,
                left: `${step.x}%`,
                // The wide bars of six hours leave less air between them than the thin ones of an hour.
                width: `${step.width * (isLong(step) ? 0.76 : 0.62)}%`,
                height: `max(2px, ${step.bar! * 100}%)`,
            },
        })),
);
/** The pale band over the picked step, never thinner than a finger can follow. */
const band = computed(() => block.value && { left: `${block.value.x}%`, width: `max(14px, ${block.value.width}%)` });
/** The dot on the line, at an hour whose temperature is known: six hours have no single point on it. */
const dot = computed(() => {
    const step = block.value;
    return !step || isLong(step) || step.y === null ? null : { left: `${step.x}%`, top: `${step.y}px` };
});
</script>

<template>
    <div class="wx-day" :class="{ 'wx-drawn': fresh }">
        <div class="wx-title">
            <h2 data-testid="map-weather-title">{{ reading.title }}</h2>
            <p :class="{ picked: !!block }" data-testid="map-weather-reading">{{ words }}</p>
        </div>
        <div
            ref="drawing"
            class="wx-plot"
            :role="plot ? 'slider' : undefined"
            :tabindex="plot ? 0 : undefined"
            :aria-label="plot ? t('weather.box.hours') : undefined"
            :aria-valuemin="plot ? 0 : undefined"
            :aria-valuemax="plot ? plot.blocks.length : undefined"
            :aria-valuenow="plot ? pick + 1 : undefined"
            :aria-valuetext="plot ? said : undefined"
            data-testid="map-weather-hours"
            @keydown="key"
            @pointerdown="point"
            @pointermove="point"
            @pointerup="lift"
            @pointerleave="unpoint"
        >
            <div v-if="band" class="wx-band" :style="band"></div>
            <div class="wx-clock">
                <span
                    v-for="tick in ticks"
                    :key="tick.time"
                    class="wx-at wx-tick"
                    :style="{ '--at': tick.at, left: tick.x }"
                    >{{ tick.label }}</span
                >
            </div>
            <div class="wx-sky">
                <template v-for="tick in ticks" :key="tick.time">
                    <span v-if="tick.sky !== null" class="wx-at wx-tick" :style="{ '--at': tick.at, left: tick.sky }">
                        <WeatherSymbol :code="tick.sym" :size="30" />
                    </span>
                </template>
            </div>
            <div class="wx-warmth">
                <p v-if="!plot" class="wx-none" data-testid="map-weather-none">{{ t('weather.box.no_hours') }}</p>
                <template v-else>
                    <div v-if="plot.zero !== null" class="wx-zero" :style="{ top: `${plot.zero}px` }"></div>
                    <svg :viewBox="`0 0 100 ${LINE_HEIGHT}`" preserveAspectRatio="none" aria-hidden="true">
                        <path class="wx-ground" :d="plot.area" />
                        <path class="wx-line" :d="plot.line" />
                    </svg>
                    <span v-if="dot" class="wx-at wx-dot" :style="dot"></span>
                    <span
                        v-for="tick in ticks"
                        :key="tick.time"
                        class="wx-at wx-tick wx-temperature"
                        :style="{ '--at': tick.at, left: tick.x, top: tick.top }"
                        ><WeatherValue :value="tick.temperature"
                    /></span>
                </template>
            </div>
            <p class="wx-row">
                <span>{{ t('weather.box.rain') }}</span>
                <strong :class="{ 'wx-wet': !!reading.rain }" data-testid="map-weather-rain"
                    ><WeatherValue :value="fallen(reading.rain, reading.chance)"
                /></strong>
            </p>
            <div class="wx-bars">
                <span
                    v-for="bar in bars"
                    :key="bar.from"
                    class="wx-at"
                    :class="{ dim: bar.dim }"
                    :style="bar.style"
                ></span>
            </div>
            <p class="wx-row">
                <span>{{ t('weather.box.wind') }}</span>
                <strong data-testid="map-weather-wind"><WeatherValue :value="reading.wind" /></strong>
            </p>
            <div class="wx-winds">
                <span
                    v-for="tick in ticks"
                    :key="tick.time"
                    class="wx-at wx-tick"
                    :style="{ '--at': tick.at, left: tick.x }"
                    :title="tick.from"
                >
                    <svg
                        v-if="tick.turn !== null"
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        :style="{ '--turn': tick.turn }"
                    >
                        <path d="M12 1.5 20 22l-8-4.5L4 22Z" />
                    </svg>
                    <WeatherValue :value="tick.wind" />
                </span>
            </div>
        </div>
    </div>
</template>
