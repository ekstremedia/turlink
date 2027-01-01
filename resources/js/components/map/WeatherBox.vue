<script setup vapor lang="ts">
// The forecast panel (`map-weather-box`), opened by a press on the weather chip: the weather now, the radar's rain for the
// next two hours (`WeatherRain.vue`), a tab for each of seven
// days with today's open, and the chosen day drawn (`WeatherDay.vue`). No modal dialog: the map beside it stays in use.
// Escape, its button and a click outside it close it; dragging the map does not, since the panel follows the map. It asks
// nothing: `shown` is the chip's answer, and a newer one replaces it while the panel is open. An answer can be kept over
// midnight, so what is listed is chosen by the clock (`weather/box.ts`), and every time is Norway's. What is
// unknown is said to be unknown.
//
// Fetched, with its texts, once the chip is about to be pressed (`WeatherHost.vue`). It stays mounted when closed; what it draws
// eases out and is then gone. It grows out of the chip and closes round it (`weather-grow.ts`); with no chip to go back to, it
// leaves as any other part does (`motion.css`).
//
// It starts with the danger warnings where the map looks, when the site has them on (R52): `warnings` holds their words,
// made by their own code, and a press on one opens the whole warning. Where they cannot be had, that is said.
//
// Where the site has the precipitation radar (R54), the next two hours have a switch for it, while
// there is something to see of it.
import { computed, nextTick, onBeforeUnmount, ref, useId, useTemplateRef, watch } from 'vue';
import '../../../css/weather-box.css';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import type { Here } from '../../warnings/applies';
import { daysFrom, osloDate, sunToday } from '../../weather/box';
import { weatherFormat } from '../../weather/format';
import { currentHour, KEPT_AFTER_MS, symbolWords, type Shown } from '../../weather/model';
import AppIcon from '../ui/AppIcon.vue';
import { grow } from './weather-grow';
import WarningSign from './WarningSign.vue';
import WeatherDay from './WeatherDay.vue';
import WeatherRain from './WeatherRain.vue';
import WeatherSymbol from './WeatherSymbol.vue';
import WeatherValue from './WeatherValue.vue';

const props = defineProps<{
    shown: Shown;
    open: boolean;
    warnings?: Here | null;
    /**
     * Where the site has the precipitation radar (R54): whether it is on the map, and whether there is something to see of it.
     */
    radar?: { on: boolean; offer: boolean };
}>();
/** `takeFocus` is false where nobody asked for the close: then a focus that is elsewhere stays there. */
const emit = defineEmits<{ close: [takeFocus?: boolean]; radar: [] }>();
const i18n = useI18n();
const { t, number } = i18n;
const { whole, degrees, clock, dateName, capital } = weatherFormat(i18n);

/** MET's page, where the credit links (`laravel_yr::credit::URL`; `tests/map.rs` holds the two together). */
const MET = 'https://www.met.no/en';
/** Yr's table of a place by its coordinates, in the page's language. Yr has no Spanish. Nothing is fetched from it. */
const YR: Record<string, string> = {
    nb: 'nb/v%C3%A6rvarsel/daglig-tabell',
    nn: 'nn/v%C3%AArvarsel/dagleg-tabell',
    en: 'en/forecast/daily-table',
};
/** A tab for each, today among them: 44 px wide on the narrowest phone, and no weekday twice. */
const TABS = 7;
/** The sun's arrow over the horizon, up and down. */
const UP = 'M12 10V3m-3 3 3-3 3 3';
const DOWN = 'M12 3v7m3-3-3 3-3-3';

// The clock: read when the panel opens and when a newer answer comes, and once a minute while it is open, for the hour and
// the day that pass. An answer that gets too old closes the panel, as it takes the chip away.
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | undefined;
function tick() {
    now.value = Date.now();
    if (now.value >= Date.parse(props.shown.answer.expires) + KEPT_AFTER_MS) emit('close', false);
}
watch(
    () => [props.open, props.shown] as const,
    ([open]) => {
        now.value = Date.now();
        clearInterval(ticker);
        if (open) ticker = setInterval(tick, 60_000);
    },
    { immediate: true },
);
onBeforeUnmount(() => clearInterval(ticker));

const panel = useTemplateRef<HTMLElement>('panel');
/**
 * Where a click outside the panel began. Told as the mouse goes down (a tap has that too): then what is pressed is still in the
 * page, and a press on the chip finds the panel closed. The forecast can stay beside the radar while either is used.
 */
let outside: { x: number; y: number } | null = null;
function down({ target, clientX: x, clientY: y }: MouseEvent) {
    const on = target as Element;
    outside =
        props.open && !panel.value?.contains(on) && !on.closest('dialog, .map-radar, .map-radar-toggle')
            ? { x, y }
            : null;
}
/**
 * The end of it, before what was pressed has its click: Fit then has the panel's room too. One that moved was a drag (MapLibre's
 * own limit is 3 px as well).
 */
function up({ clientX: x, clientY: y }: MouseEvent) {
    if (props.open && outside && Math.hypot(x - outside.x, y - outside.y) < 3) emit('close', false);
    outside = null;
}
document.addEventListener('mousedown', down, true);
document.addEventListener('click', up, true);
onBeforeUnmount(() => {
    document.removeEventListener('mousedown', down, true);
    document.removeEventListener('click', up, true);
});
const cross = useTemplateRef<HTMLButtonElement>('cross');

/**
 * Under 744 px the panel is a sheet that the map ends at, and it keeps the height it opened with: one that grew or shrank with
 * a line that wraps, in a newer answer, would resize the map past the screen's own way of doing that (`stage.ts`), and the
 * ground would jump. A longer answer scrolls in it. A turned window is measured anew.
 */
function holdHeight() {
    const element = panel.value;
    if (!element || !props.open) return;
    element.style.height = '';
    if (matchMedia('(max-width: 743.98px)').matches && element.offsetHeight)
        element.style.height = `${element.offsetHeight}px`;
}
addEventListener('resize', holdHeight);
onBeforeUnmount(() => removeEventListener('resize', holdHeight));
/** What is on the screen: the last answer eases out with the panel. */
const { shown: drawn, leaving } = useLeaving(() => (props.open ? props.shown : null), panel);
/** The panel and the chip are one thing just now; else it goes the way every part goes. */
const grown = ref(true);
watch(drawn, (now) => now || (grown.value = true));
// After the page is drawn, when both are laid out, and before `useLeaving` asks what it has to wait for.
watch(
    () => props.open,
    (open) => {
        if (!panel.value || !grown.value) return;
        const found = grow(panel.value, open);
        if (!open) grown.value = found;
    },
    { immediate: true, flush: 'post' },
);
const answer = computed(() => (drawn.value ?? props.shown).answer);
const rain = computed(() => (drawn.value ?? props.shown).rain);
/** The warnings' part over everything, while there is something to say. */
const block = useTemplateRef<HTMLElement>('block');
const { shown: warned, leaving: unwarned } = useLeaving(
    () => (props.warnings && (props.warnings.notes.length || props.warnings.rows.length) ? props.warnings : null),
    block,
    () => cross.value,
);
// Keep the shortcut in place. Only the current answer's cleared cell may appear in a link to Yr.
const yr = computed(() => {
    const cell = props.shown.cell;
    const lang = i18n.locale === 'es' ? 'en' : i18n.locale;
    return 'https://www.yr.no/' + (cell ? `${YR[lang]}/${cell.lat},${cell.lon}` : lang);
});

/** The chosen day's date; `null` is the first listed, today. */
const chosen = ref<string | null>(null);
const tabs = useTemplateRef<HTMLElement>('tabs');
const tabAt = (at: number) => tabs.value?.children[at] as HTMLElement | undefined;

/** Whether all of `part` can be seen in what scrolls: the panel's own room, or the column it shares with the radar. */
function inSight(part: HTMLElement) {
    const { top, bottom } = part.getBoundingClientRect();
    return ['.wx-room', '.wx-stack'].every((scroller) => {
        const room = part.closest(scroller)?.getBoundingClientRect();
        // The column is no box of its own while the panel is alone in it (`weather-box.css`).
        return !room?.height || (top >= room.top - 1 && bottom <= room.bottom + 1);
    });
}

/**
 * Every opening starts with today, and with the focus on its tab, so that the arrow keys and Escape work at once. In a low
 * window the days are further down in the panel, which opens at its top: there the close button has the focus instead, where it
 * is seen, with all of the forecast after it. So it has for an answer with no days, and so no tabs.
 */
watch(
    () => props.open,
    async (open) => {
        if (!open) return;
        chosen.value = null;
        await nextTick();
        holdHeight();
        // A phone's sheet is still below the screen, on its way up: a focus that scrolled to it would take the map screen along.
        const first = tabAt(0);
        (first && inSight(first) ? first : cross.value)?.focus({ preventScroll: true });
    },
    { immediate: true },
);

const current = computed(() => {
    const hour = currentHour(answer.value, now.value);
    const feels = whole(hour.feels);
    return {
        code: hour.sym,
        degrees: degrees(hour.t),
        words: symbolWords(i18n, hour.sym),
        feels: feels && t('weather.box.feels', { value: feels }),
    };
});

const place = computed(() => {
    const { place: known, height } = answer.value;
    const name = known && (i18n.locale === 'en' ? known.name_en : known.name);
    const near = name ? t('weather.box.near', { name }) : t('weather.box.here');
    return height === undefined ? near : `${near}, ${t('weather.box.masl', { m: number(height) })}`;
});

/** Today's sun: the times it rises and sets, or the line that it does neither. */
const sun = computed(() => {
    const today = sunToday(answer.value, now.value);
    if (!today) return null;
    if (today.state === 'midnight_sun') return { line: t('weather.box.midnight_sun'), times: [] };
    if (today.state === 'polar_night') return { line: t('weather.box.polar_night'), times: [] };
    const times = [];
    if (today.rise) {
        const at = clock(today.rise);
        times.push({ at, said: t('weather.box.sunrise', { time: at }), arrow: UP });
    }
    if (today.set) {
        const at = clock(today.set);
        times.push({ at, said: t('weather.box.sunset', { time: at }), arrow: DOWN });
    }
    return { line: null, times };
});

const days = computed(() => {
    const today = osloDate(now.value);
    const unknown = t('weather.box.unknown');
    return daysFrom(answer.value, now.value)
        .slice(0, TABS)
        .map((day) => {
            const first = day.date === today;
            const name = first
                ? t('weather.box.today')
                : capital(dateName(day.date, { weekday: 'long', day: 'numeric', month: 'long' }));
            const [low, high] = [degrees(day.tmin), degrees(day.tmax)];
            const range = `${t('weather.box.low_high')} ${low ?? unknown} / ${high ?? unknown}`;
            // Some languages end a short weekday with a full stop, which a tab has no room for.
            const short = first ? name : dateName(day.date, { weekday: 'short' }).replace(/\.$/, '');
            // The tab's name begins with exactly what is seen (WCAG 2.5.3, "Label in Name"), and then says it in words.
            const tabbed = `${short} ${high ?? unknown} ${low ?? unknown}`;
            return {
                day,
                name,
                low,
                high,
                short,
                said: [tabbed, first ? null : name, symbolWords(i18n, day.sym), range].filter(Boolean).join(', '),
            };
        });
});
/** The open tab's place: the chosen date while it is listed, else the first. */
const openAt = computed(() =>
    Math.max(
        0,
        days.value.findIndex(({ day }) => day.date === chosen.value),
    ),
);
const selected = computed(() => days.value[openAt.value]);

// A new forecast or midnight can remove a focused tab or drawing. Keep focus in the panel.
watch(
    () => days.value.map(({ day }) => day.date).join(),
    async () => {
        if (!props.open || !panel.value?.contains(document.activeElement)) return;
        await nextTick();
        if (panel.value?.contains(document.activeElement)) return;
        // The panel is at rest by now, and may have been scrolled: the focus brings its place into view.
        (tabAt(openAt.value) ?? cross.value)?.focus();
    },
);

function tabKey(event: KeyboardEvent) {
    const last = days.value.length - 1;
    const at = openAt.value;
    const to = { ArrowLeft: at ? at - 1 : last, ArrowRight: at < last ? at + 1 : 0, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    chosen.value = days.value[to]!.day.date;
    tabAt(to)?.focus();
}

/** Escape closes the panel wherever the focus is in it, and only the panel: the screen's own steps wait. */
function escape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    emit('close');
}

/** A time of today on its own; another day's with its weekday. */
const stamp = (value: string) =>
    clock(value, osloDate(Date.parse(value)) === osloDate(now.value) ? {} : { weekday: 'short' });

const id = useId();
</script>

<template>
    <section
        v-if="drawn"
        ref="panel"
        class="wx-panel"
        :class="grown ? 'wx-grown' : 'comes from-button'"
        role="dialog"
        :inert="leaving"
        :aria-label="t('weather.box.title')"
        data-testid="map-weather-box"
        @keydown="escape"
    >
        <div class="wx-pane glass"></div>
        <div class="wx-room">
            <!-- Its parts stand one over the other, or in two columns by the room the panel has (`weather-box.css`). -->
            <div class="wx-body">
                <div class="wx-head">
                    <!-- There as long as the panel is, so that what comes into it is read out: a warning that turns up, or that they
                         cannot be had (`SaidLine.vue` says why). -->
                    <div role="status">
                        <div
                            v-if="warned"
                            ref="block"
                            class="wx-warnings comes"
                            :inert="unwarned"
                            data-testid="map-weather-warnings"
                        >
                            <p v-for="note in warned.notes" :key="note.text" class="wx-warning-note">
                                {{ note.text }}
                                <a v-if="note.href" :href="note.href" target="_blank" rel="noopener noreferrer">{{
                                    note.site ?? 'Varsom.no'
                                }}</a>
                            </p>
                            <button
                                v-for="row in warned.rows"
                                :key="row.key"
                                type="button"
                                class="wx-warning"
                                data-testid="map-weather-warning"
                                aria-haspopup="dialog"
                                @click="row.open()"
                            >
                                <WarningSign :level="row.level" />
                                <span
                                    ><strong>{{ row.title }}</strong>{{ ' '
                                    }}<span
                                        ><span v-if="row.area" :lang="row.area.lang">{{ row.area.text }}</span
                                        >{{ row.area && row.place ? ' · ' : '' }}{{ row.place }}</span
                                    ></span
                                >
                                <AppIcon name="chevron-right" :size="17" />
                            </button>
                        </div>
                    </div>
                    <div class="wx-actions">
                        <!-- MET's terms reserve the Yr logo. Name the destination in TurLink's own type. -->
                        <a
                            class="square map-yr"
                            :href="yr"
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid="map-weather-yr"
                            :aria-label="t('weather.box.yr')"
                            :title="t('weather.box.yr')"
                        >
                            <span>{{ t('weather.box.yr_name') }}</span>
                        </a>
                        <button
                            ref="cross"
                            type="button"
                            class="square wx-close"
                            data-testid="map-weather-close"
                            :aria-label="t('nav.close')"
                            @click="emit('close')"
                        >
                            <AppIcon name="x" :size="22" />
                        </button>
                    </div>
                    <div class="wx-now">
                        <WeatherSymbol :code="current.code" :size="60" />
                        <strong class="wx-degrees"><WeatherValue :value="current.degrees" /></strong>
                        <div>
                            <p v-if="current.words" class="wx-words">{{ current.words }}</p>
                            <p v-if="current.feels" class="wx-feels">{{ current.feels }}</p>
                        </div>
                    </div>
                    <div class="wx-where">
                        <span data-testid="map-weather-place">{{ place }}</span>
                        <span v-if="sun" class="wx-sunline" data-testid="map-weather-sun">
                            <template v-if="sun.line">{{ sun.line }}</template>
                            <span v-for="time in sun.times" :key="time.arrow" class="wx-suntime" :title="time.said">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <path d="M2.5 19.5h19M6.5 19.5a5.5 5.5 0 0 1 11 0" />
                                    <path :d="time.arrow" />
                                </svg>
                                <span aria-hidden="true">{{ time.at }}</span>
                                <span class="sr-only">{{ time.said }}</span>
                            </span>
                        </span>
                    </div>
                    <WeatherRain :rain="rain" :now="now" :radar="radar" @radar="emit('radar')" />
                </div>

                <template v-if="selected">
                    <div
                        ref="tabs"
                        class="wx-days"
                        role="tablist"
                        :aria-label="t('weather.box.choose')"
                        data-testid="map-weather-days"
                        @keydown="tabKey"
                    >
                        <button
                            v-for="(tab, i) in days"
                            :key="tab.day.date"
                            type="button"
                            role="tab"
                            :aria-controls="id"
                            :aria-selected="i === openAt"
                            :aria-label="tab.said"
                            :tabindex="i === openAt ? 0 : -1"
                            @click="chosen = tab.day.date"
                        >
                            <!-- The spaces keep the seen words apart ("fre 0°", not "fre0°"), as the tab's name has them. -->
                            <span>{{ tab.short }}</span>{{ ' ' }}
                            <WeatherSymbol :code="tab.day.sym" :size="30" />
                            <strong><WeatherValue :value="tab.high" /></strong>{{ ' ' }}
                            <span class="wx-low"><WeatherValue :value="tab.low" /></span>
                        </button>
                    </div>
                    <div
                        :id="id"
                        :class="['wx-chosen', { 'wx-first': chosen === null }]"
                        role="tabpanel"
                        :aria-label="selected.name"
                    >
                        <WeatherDay
                            :key="selected.day.date"
                            :answer="answer"
                            :day="selected.day"
                            :name="selected.name"
                            :now="now"
                        />
                    </div>
                </template>

                <p class="wx-foot">
                    <span v-if="warnings?.foot" class="wx-warning-foot" data-testid="map-weather-warning-foot">
                        <span>{{ warnings.foot.safe }}</span>
                        <a
                            v-for="credit in warnings.foot.credits"
                            :key="credit.href"
                            :href="credit.href"
                            target="_blank"
                            rel="noopener noreferrer"
                            >{{ credit.text }}</a
                        >
                    </span>
                    <a :href="MET" target="_blank" rel="noopener noreferrer">{{ t('weather.box.credit') }}</a>
                    <strong v-if="drawn.old" data-testid="map-weather-old">{{
                        t('weather.box.old', { time: stamp(answer.fetched) })
                    }}</strong>
                    <span v-else data-testid="map-weather-updated">{{
                        t('weather.box.updated', { time: stamp(answer.updated) })
                    }}</span>
                </p>
            </div>
        </div>
    </section>
</template>
