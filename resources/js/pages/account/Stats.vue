<script setup lang="ts">
// The owner's walking calendar. Fragments keep visits local. Only day details outside the initial month need a request.
import '../../../css/stats.css';
import { router } from '@inertiajs/vue3';
import { computed, nextTick, ref, shallowRef, onMounted, onBeforeUnmount, watch } from 'vue';
import { accountGeneration, rememberedAccountId } from '../../account';
import { giveFocus, holdFocus } from '../../focus';
import { useI18n, type LanguageLink } from '../../i18n';
import { BROWSER_MAP } from '../../map-address';
import { useLeaving } from '../../motion';
import { formattersFor } from '../../units';
import QuietShell from '../../components/QuietShell.vue';
import AppIcon from '../../components/ui/AppIcon.vue';
import SaidLine from '../../components/ui/SaidLine.vue';
import WalkRidge from '../../components/stats/WalkRidge.vue';
import {
    adjacent,
    changePeriod,
    comparison,
    habits,
    initial,
    lastDate,
    norway,
    peaks,
    period,
    today,
    totals,
    type Detail,
    type Measure,
    type Overview,
    type Period,
} from '../../stats/calendar';

const props = defineProps<{ viewerId: number; languages: LanguageLink[]; overview: Overview; detail: Detail | null }>();
const i18n = useI18n();
const { t, date, number, path } = i18n;
const units = formattersFor(i18n);
const periods = computed<Record<Period, string>>(() => ({
    day: t('stats.day'),
    month: t('stats.month'),
    year: t('stats.year'),
    all: t('stats.all'),
}));
const hints = computed(() => ({
    day: t('stats.by_hour'),
    month: t('stats.by_day'),
    year: t('stats.by_week'),
    all: t('stats.by_month'),
}));
const measures = computed(() => [
    t('stats.distance'),
    t('stats.time'),
    t('stats.steps'),
    t('stats.climb'),
    t('stats.calories'),
]);
const now = today();
const { days, unfinished, records } = props.overview;
const key = ref(initial(location.hash, days, now));
const anchor = ref(key.value.length === 10 ? key.value : '');
const kind = computed(() => period(key.value));
const selected = ref(-1);
const measure = ref<Measure>(0);
const energy = days.some((d) => d[1][4] != null);
const choices = ref<Measure[]>(energy ? [1, 2, 3, 4] : [1, 2, 3]);
const slice = computed(() => (key.value === 'all' ? days : days.filter((d) => d[0].startsWith(key.value))));
const total = computed(() => totals(slice.value));
const starts = computed(() => slice.value.reduce((n, d) => n + d[2], 0));
const coverage = computed(() => (kind.value === 'day' ? slice.value[0]?.[3] : props.overview.coverage[key.value]));
const previous = computed(() => adjacent(key.value, -1, days, now));
const next = computed(() => adjacent(key.value, 1, days, now));
const journey = computed(() => norway(total.value[0]));
const details = new Map<string, Detail>();
if (props.detail) details.set(props.detail.month, props.detail);
const detail = shallowRef<Detail | null>(null);
const failed = ref(false);
const retired = ref(false);
const generation = accountGeneration();
let request: AbortController | undefined;
function checkViewer() {
    if (accountGeneration() !== generation || (rememberedAccountId() ?? props.viewerId) !== props.viewerId) retire();
    return !retired.value;
}
function retire() {
    retired.value = true;
    request?.abort();
    details.clear();
    detail.value = null;
}
async function read() {
    request?.abort();
    failed.value = false;
    const month = key.value.slice(0, 7);
    detail.value = details.get(month) ?? null;
    if (kind.value !== 'day' || detail.value || !slice.value.length || !checkViewer()) return;
    const controller = new AbortController();
    request = controller;
    try {
        const response = await fetch('/account/stats/months/' + month, {
            cache: 'no-store',
            redirect: 'error',
            credentials: 'same-origin',
            signal: controller.signal,
            headers: { Accept: 'application/json', 'X-Expected-Account': String(props.viewerId) },
        });
        if (controller.signal.aborted || !checkViewer()) return;
        if (response.status === 401 || response.status === 412) return retire();
        if (!response.ok) throw new Error();
        const received: Detail = await response.json();
        if (controller.signal.aborted || !checkViewer()) return;
        if (received.month !== month) throw new Error();
        details.set(month, received);
        detail.value = received;
    } catch {
        if (!controller.signal.aborted) failed.value = true;
    }
}
const graph = computed(() => peaks(key.value, slice.value, detail.value, now));
const picked = computed(() => graph.value[selected.value]);
const habitsHere = computed(() => habits(key.value, slice.value, props.overview.months, detail.value));
const value = computed(() => picked.value?.values ?? total.value);
const hour = (n: number) => String(n % 24).padStart(2, '0') + ':00';
const trip = (uuid: string) => path('/turer/' + uuid);
function label(s: string) {
    if (s === 'all') return periods.value.all;
    if (s.length === 4) return s;
    if (s.length <= 2) return hour(Number(s));
    return date(s.length === 7 ? s + '-01' : s, {
        day: s.length === 7 ? undefined : 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
    });
}
const short = (s: string) => date(s, { day: 'numeric', month: 'short', timeZone: 'UTC' });
const heading = computed(() =>
    kind.value === 'all' ? label(days[0]![0]) + ' – ' + label(lastDate(days, now)) : label(key.value),
);
const names = computed(() =>
    graph.value.map((p) => {
        if (kind.value === 'year') return short(p.date) + ' – ' + short(p.end);
        return label(kind.value === 'all' ? p.date.slice(0, 7) : p.date);
    }),
);
const ticks = computed(() => {
    const list = graph.value;
    if (kind.value === 'day') return [0, 6, 12, 18, 23].map((i) => ({ i, text: hour(i) }));
    if (kind.value === 'month') return [0, 7, 14, 21, list.length - 1].map((i) => ({ i, text: String(i + 1) }));
    if (kind.value === 'year')
        return [1, 4, 7, 10, 12].map((m) => ({
            i: list.findIndex((p) => Number(p.end.slice(5, 7)) === m),
            text: date(Date.UTC(2000, m - 1, 1), { month: 'short', timeZone: 'UTC' }),
        }));
    const n = Math.min(3, list.length);
    return Array.from({ length: n }, (_, tick) => {
        const i = Math.round((tick * (list.length - 1)) / Math.max(1, n - 1));
        return { i, text: date(list[i]!.date, { year: 'numeric', month: 'short', timeZone: 'UTC' }) };
    });
});
function format(m: Measure, v: number | null | undefined) {
    if (v == null) return t('stats.unknown');
    if (m === 4) return t('stats.kcal', { value: number(Math.round(v)) });
    return [units.distance, units.duration, units.count, units.height][m]!(v);
}
const values = computed(() =>
    graph.value.map((p) => (p.values ? format(measure.value, p.values[measure.value]) : '—')),
);
function coverageText(m: Measure) {
    const c = coverage.value;
    if (!c || (m !== 2 && m !== 3)) return '';
    const known = c[m === 2 ? 1 : 2];
    return known && known < c[0] ? t('stats.from', { known: number(known), total: number(c[0]) }) : '';
}
const quiet = computed(() => {
    const compared = comparison(key.value, days, measure.value, now);
    if (!compared) return hints.value[kind.value];
    const { delta, previous, partial, until } = compared;
    const prior = partial
        ? short(previous + (previous.length === 4 ? '-01-01' : '-01')) + ' – ' + label(until)
        : label(previous);
    if (!delta) return t('stats.same', { period: prior });
    const params = { value: format(measure.value, Math.abs(delta)), period: prior };
    return delta > 0 ? t('stats.more', params) : t('stats.less', params);
});
/** What stands where the ridge would: that the period is empty, or that its day is on the way or did not come. */
const instead = computed(() => {
    if (!slice.value.length) return t('stats.empty');
    if (kind.value !== 'day' || detail.value) return '';
    return failed.value ? t('stats.failed') : t('stats.loading');
});
/** What a press changed, for somebody who does not see it: the period, and the number it has now. Nothing until then. */
const turned = ref(false);
watch([key, measure], () => (turned.value = true));
const news = computed(() => {
    if (!turned.value) return '';
    if (!slice.value.length) return heading.value;
    return `${heading.value}: ${measures.value[measure.value]} ${format(measure.value, total.value[measure.value])}`;
});
function switchMeasure(i: number) {
    const old = measure.value;
    measure.value = choices.value[i]!;
    choices.value[i] = old;
    selected.value = -1;
}
function restore() {
    key.value = initial(location.hash, days, now);
    anchor.value = key.value.length === 10 ? key.value : '';
    selected.value = -1;
}
function go(to: string | undefined, keep = '') {
    if (!to || to === key.value) return;
    anchor.value = keep || (to.length === 10 ? to : '');
    selected.value = -1;
    key.value = to;
    history.pushState(history.state, '', '#' + to);
}
function choose(to: Period) {
    const keep = picked.value?.target || anchor.value;
    go(changePeriod(to, key.value, keep, days), keep);
}
function openTarget(i: number) {
    const p = graph.value[i];
    if (!p?.target || kind.value === 'day') return '';
    return p.target.slice(0, kind.value === 'all' ? 4 : kind.value === 'year' ? 7 : 10);
}
const openButton = ref<HTMLElement | null>(null);
const { shown: openDate, leaving } = useLeaving(() => openTarget(selected.value), openButton);
function openPeak(i: number) {
    go(openTarget(i), graph.value[i]?.target);
}
const recordsHere = computed(() =>
    [
        { text: t('stats.longest'), measure: 0 as const, walk: true, target: records.distance },
        { text: t('stats.highest'), measure: 3 as const, walk: true, target: records.height },
        { text: t('stats.most_climb'), measure: 3 as const, walk: false, target: records.climb },
        { text: t('stats.most_steps'), measure: 2 as const, walk: false, target: records.steps },
    ].filter((r) => r.target),
);
// Inertia owns the initial history entry. A direct replaceState can lose the month on first paint.
onMounted(() => {
    if (days.length && location.hash !== '#' + key.value) {
        router.replace({
            url: location.pathname + location.search + '#' + key.value,
            preserveScroll: true,
            preserveState: true,
        });
    }
});
void read();
/** Where the keyboard goes on from in a new period. */
const ONWARD = ['.walk-ridge', '.stats-retry', '.stats-period h2'];
// What was pressed may go with its period: the arrow when there is no more that way, the ridge while its day is fetched.
watch(key, async (here) => {
    const pressed = document.activeElement;
    await read();
    await nextTick();
    if (here !== key.value || !pressed || pressed === document.body) return;
    giveFocus(pressed.closest('.stats-period') ? ['.stats-period button:enabled', ...ONWARD] : ONWARD);
});
window.addEventListener('hashchange', restore);
window.addEventListener('storage', checkViewer);
window.addEventListener('pageshow', checkViewer);
onBeforeUnmount(() => {
    retire();
    window.removeEventListener('hashchange', restore);
    window.removeEventListener('storage', checkViewer);
    window.removeEventListener('pageshow', checkViewer);
});
</script>
<template>
    <QuietShell class="statistics" :languages="languages">
        <template #link><a class="quiet-link" :href="path(BROWSER_MAP)">{{ t('nav.to_map') }}</a></template>
        <div data-testid="stats-page" class="stats-body">
            <h1>{{ t('nav.stats') }}</h1>
            <a v-if="retired" class="quiet-link" :href="path('/logg-inn')">{{ t('nav.login') }}</a>
            <template v-else>
                <a v-if="unfinished" class="stats-running" :href="trip(unfinished.uuid)">
                    {{
                        t('stats.live', {
                            count: unfinished.count,
                            time: date(unfinished.last_fix_ms, { dateStyle: 'short', timeStyle: 'short' }),
                            distance: units.distance(unfinished.distance_m),
                        })
                    }}
                </a>
                <div v-if="!days.length" class="stats-empty">
                    <p>{{ t('stats.none') }}</p>
                    <a class="btn primary" :href="path(BROWSER_MAP)">{{ t('nav.to_map') }}</a>
                </div>
                <template v-else>
                    <div class="stats-tabs" role="group" :aria-label="t('stats.period')">
                        <button
                            v-for="(name, p) in periods"
                            :key="p"
                            type="button"
                            :aria-pressed="p === kind"
                            :data-testid="'stats-' + p"
                            @click="choose(p)"
                        >
                            {{ name }}
                        </button>
                    </div>
                    <div class="stats-period">
                        <button
                            v-if="kind !== 'all'"
                            type="button"
                            data-testid="stats-prev"
                            :disabled="!previous"
                            :aria-label="t('stats.previous')"
                            :title="t('stats.previous')"
                            @click="go(previous)"
                        >
                            <AppIcon name="chevron-right" />
                        </button>
                        <h2>{{ heading }}</h2>
                        <button
                            v-if="kind !== 'all'"
                            type="button"
                            data-testid="stats-next"
                            :disabled="!next"
                            :aria-label="t('stats.next')"
                            :title="t('stats.next')"
                            @click="go(next)"
                        >
                            <AppIcon name="chevron-right" />
                        </button>
                    </div>
                    <p class="sr-only" role="status">{{ news }}</p>
                    <div v-if="slice.length" class="stats-reading">
                        <span>
                            {{ measures[measure]
                            }}<template v-if="picked && kind !== 'month'"> · {{ names[selected] }}</template>
                        </span>
                        <strong data-testid="stats-value">{{ format(measure, value[measure]) }}</strong>
                        <small v-if="coverageText(measure)" :class="{ 'stats-reserved': picked }">{{
                            coverageText(measure)
                        }}</small>
                        <div class="stats-guide">
                            <span :class="{ 'stats-reserved': picked || openDate }">{{ quiet }}</span>

                            <button
                                v-if="openDate"
                                ref="openButton"
                                class="comes"
                                :inert="leaving"
                                type="button"
                                data-testid="stats-peak-open"
                                @click="openPeak(selected)"
                            >
                                {{ t('stats.open', { date: label(openDate) }) }}
                                <AppIcon name="chevron-right" :size="16" />
                            </button>
                            <span v-else-if="picked">{{ label(key) }} · {{ format(measure, total[measure]) }}</span>
                        </div>
                    </div>
                    <SaidLine :text="instead" role="status" class="stats-empty" />
                    <template v-if="slice.length">
                        <button
                            v-if="kind === 'day' && failed"
                            type="button"
                            class="btn outline stats-retry"
                            data-testid="stats-retry"
                            @click="holdFocus($event.target, read(), ONWARD)"
                        >
                            {{ t('stats.retry') }}
                        </button>
                        <WalkRidge
                            v-else-if="kind !== 'day' || detail"
                            v-model="selected"
                            :peaks="graph"
                            :day="kind === 'day' ? key : ''"
                            :measure="measure"
                            :label="measures[measure]!"
                            :description="hints[kind]"
                            :names="names"
                            :ticks="ticks"
                            :values="values"
                            @open="openPeak"
                        />
                        <div class="stats-metrics">
                            <button
                                type="button"
                                v-for="(m, i) in choices"
                                :key="i"
                                :data-testid="'stats-metric-' + m"
                                @click="switchMeasure(i)"
                            >
                                <span>{{ measures[m] }}</span><strong>{{ format(m, total[m]) }}</strong>
                                <small v-if="coverageText(m)">{{ coverageText(m) }}</small>
                            </button>
                            <div><span>{{ t('stats.walks') }}</span><strong>{{ number(starts) }}</strong></div>
                            <div>
                                <span>{{ t('stats.days') }}</span
                                ><strong>{{ number(slice.filter((d) => d[2] > 0).length) }}</strong>
                            </div>
                        </div>
                        <p class="stats-note" v-if="habitsHere">
                            {{ t('stats.when', { start: hour(habitsHere.hour), end: hour(habitsHere.hour + 2) }) }}
                            {{
                                t('stats.weekday', {
                                    day: date(Date.UTC(2024, 0, 1 + habitsHere.weekday), {
                                        weekday: 'long',
                                        timeZone: 'UTC',
                                    }),
                                })
                            }}
                        </p>
                        <div v-if="kind === 'day' && detail" class="stats-list">
                            <a v-for="walk in detail.days[key]?.walks" :key="walk.uuid" :href="trip(walk.uuid)">
                                <span
                                    >{{ walk.name || label(key)
                                    }}<small v-if="walk.began_earlier">{{ t('stats.earlier') }}</small></span
                                >
                                <strong
                                    >{{ units.distance(walk.distance_m)
                                    }}<small v-if="walk.whole_m !== walk.distance_m">{{
                                        t('stats.whole', { distance: units.distance(walk.whole_m) })
                                    }}</small></strong
                                >
                            </a>
                        </div>
                        <template v-if="kind === 'all'">
                            <section data-testid="stats-records" class="stats-list">
                                <h2>{{ t('stats.records') }}</h2>
                                <a
                                    v-for="r in recordsHere"
                                    :key="r.text"
                                    :href="r.walk ? trip(r.target![1]) : '#' + r.target![1]"
                                >
                                    <span>{{ r.text }}<small v-if="!r.walk">{{ label(r.target![1]) }}</small></span>
                                    <strong>{{ format(r.measure, r.target![0]) }}</strong>
                                </a>
                                <div v-if="records.streak">
                                    <span
                                        >{{ t('stats.streak')
                                        }}<small
                                            >{{ label(records.streak[1]) }} – {{ label(records.streak[2]) }}</small
                                        ></span
                                    ><strong>{{ number(records.streak[0]) }}</strong>
                                </div>
                            </section>
                            <section class="stats-journey">
                                <h2>{{ t('stats.norway') }}</h2>
                                <p>
                                    {{
                                        t('stats.progress', {
                                            distance: units.distance(journey.distance),
                                            total: units.distance(journey.length),
                                        })
                                    }}
                                </p>
                                <div aria-hidden="true">
                                    <span :style="{ left: (journey.distance / journey.length) * 100 + '%' }"></span>
                                </div>
                                <p v-if="journey.count">{{ t('stats.crossings', { count: number(journey.count) }) }}</p>
                            </section>
                        </template>
                    </template>
                </template>
                <p class="stats-note" v-if="days.length">
                    <template v-if="energy">{{ t('stats.estimate') }}</template>
                    <a v-else :href="path('/profil') + '#body-measurements'">{{ t('stats.add_weight') }}</a>
                </p>
                <p class="stats-rules">{{ t('stats.rules') }}</p>
            </template>
        </div>
        <template #foot><a class="quiet-link" :href="path('/profil')">{{ t('nav.profile') }}</a></template>
    </QuietShell>
</template>
