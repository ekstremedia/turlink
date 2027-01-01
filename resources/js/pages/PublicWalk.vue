<script setup lang="ts">
import {
    computed,
    watch,
    nextTick,
    onBeforeUnmount,
    onBeforeUpdate,
    onMounted,
    ref,
    shallowRef,
    useTemplateRef,
} from 'vue';
import { giveFocus } from '../focus';
import { useI18n, type LanguageLink } from '../i18n';
import { BROWSER_MAP } from '../map-address';
import { useLeaving } from '../motion';
import { showPosition } from '../map/directions';
import AppDialog from '../components/ui/AppDialog.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import WalkContours from '../components/WalkContours.vue';
import TripPageBar from '../components/TripPageBar.vue';
import { elapsed, startRead } from '../trips/live-walk';
import { mergeBlocks, pathLines, plot, totals, type Block, type Snapshot, type XY } from '../trips/public-walk';
import '../../css/public-walk.css';
// A hidden handle needs no friendship controls. Only a signed-in hint loads the private account client.
const PublicWalkFriend = shallowRef<(typeof import('../components/PublicWalkFriend.vue'))['default']>();
async function loadFriend() {
    if (PublicWalkFriend.value) return;
    try {
        PublicWalkFriend.value = (await import('../components/PublicWalkFriend.vue')).default;
    } catch {
        // Retry with the next reading. A network failure here must not hide the walk.
    }
}
const PublicWalkMap = shallowRef<(typeof import('../components/PublicWalkMap.vue'))['default']>();
const mapFailed = ref(false);
const full = ref(false);
// A failed chunk load can recover on the next successful poll. Statistics-only links never request a map.
let importing = false;
async function loadMap() {
    if (importing || PublicWalkMap.value) return;
    importing = true;
    try {
        PublicWalkMap.value = (await import('../components/PublicWalkMap.vue')).default;
        mapFailed.value = false;
    } catch {
        mapFailed.value = true;
    } finally {
        importing = false;
    }
}
const props = defineProps<{ languages: LanguageLink[]; tilesUrl: string; satelliteEnabled: boolean }>();
const { t, number, date, path } = useI18n();
// Fragments never reach the HTTP request, server analytics or preview robots.
const code = location.hash.slice(1);
// The server gives us localized /w paths. Keep an optional preview and the private fragment on this walk.
const preview = location.pathname.match(/\/w(\/[A-Za-z0-9]{24})$/)?.[1] ?? '';
const languages = props.languages.map((link) => ({ ...link, href: link.href + preview + location.hash }));
const last = shallowRef<Snapshot>();
const chunks = shallowRef<Block[]>([]);
const lines = computed(() => pathLines(chunks.value));
const route = shallowRef<XY[][]>([]);
/** What the walker has chosen to be called here, if anything. */
const walker = computed(() => last.value?.name || (last.value?.username && '@' + last.value.username));
const mapped = computed(() => !!(lines.value.length || last.value?.position || route.value.length));
const minimized = ref(false);
const sheet = ref<HTMLElement | null>(null);
const toggle = ref<HTMLButtonElement | null>(null);
const { shown, leaving } = useLeaving(
    () => !mapped.value || !minimized.value,
    sheet,
    () => toggle.value,
);
const panelLabel = computed(() => (minimized.value ? t('walk.show_details') : t('walk.hide_details')));
const stats = computed(() => totals(chunks.value));
const hasData = computed(() => mapped.value || stats.value || charts.value.some(({ chart }) => chart));
const charts = computed(() => [
    { kind: 'height', label: t('walk.height'), chart: plot(chunks.value, 1), factor: 1, unit: 'm' },
    { kind: 'speed', label: t('walk.speed'), chart: plot(chunks.value, 2), factor: 3.6, unit: 'km/h' },
]);
const expanded = ref<string>();
const large = computed(() => charts.value.find((item) => item.kind === expanded.value && item.chart));
watch(large, (item) => {
    if (!item) expanded.value = undefined;
});
const gone = ref(!/^(?:[a-f0-9]{64}|[A-Za-z0-9_-]{22})$/.test(code));
// One anonymous id per visible page, never kept on the device or sent to the map.
const viewer = globalThis.crypto?.randomUUID?.();
// A 401 loads the form. Keep the resulting credential only in the open page.
const Unlock = shallowRef<(typeof import('../components/PublicWalkUnlock.vue'))['default']>();
let access: string | undefined;
/** The link has begun to ask for a password while the walk was on the page: the walk goes, and the words say why. */
const locked = ref(false);
const lost = ref(false);
const pollMs = 5000;
/** How old a position may be and still be where the walker is, as for a friend on the map: a phone sends only every 15 s. */
const staleMs = 45_000;
const delayedAt = ref<number>();
// The walker's phone is out of reach, not this page. The link waits, and goes on when the phone is back.
const silentAt = computed(() => last.value?.silent_since_ms);
// Fresh fixes need only the live indicator. Announce a delayed fix once, in the viewer's local time.
const status = computed(() => {
    if (locked.value) return '';
    if (lost.value) return t('walk.lost');
    if (!last.value) return t('walk.wait');
    if (silentAt.value != null) return t('walk.silent', { time: date(silentAt.value, { timeStyle: 'short' }) });
    if (!hasData.value) return t('walk.connected');
    if (delayedAt.value != null)
        return t('walk.last_position', { time: date(delayedAt.value, { timeStyle: 'short' }) });
    return t('walk.live');
});
// The map, a curve and the password form go by themselves: when the link ends, the password is right or contact is lost. Who
// stood on one of them stands on the heading then, which says how things are now, or in a form that came.
const title = useTemplateRef<HTMLElement>('title');
onBeforeUpdate(() => {
    const active = document.activeElement;
    if (!active || active === document.body) return;
    void nextTick(() => giveFocus([() => title.value, '#walk-password'], { preventScroll: true }));
});
// Only the elapsed clock estimates the next few seconds. Pauses, movement and pace come from measured segments.
const time = ref<number>();
let anchor: { seconds: number; at: ReturnType<typeof startRead> } | undefined;
function syncTime(previous: number | undefined, data: Snapshot) {
    const measured = stats.value?.duration;
    if (measured == null || data.reset || previous == null || measured < previous) {
        time.value = measured;
        anchor = undefined;
    }
    if (
        measured == null ||
        data.silent_since_ms != null ||
        (data.position && data.server_ms - data.position.t >= staleMs) ||
        (!data.reset && previous === measured)
    ) {
        anchor = undefined;
        return;
    }
    // Preserve the phase of the local second through small differences in network and GPS timing.
    if (!anchor || Math.abs(measured - (anchor.seconds + elapsed(anchor.at) / 1000)) > 1) {
        anchor = { seconds: measured, at: started };
    }
}
function openPosition() {
    tick();
    if (last.value?.position) showPosition(last.value.position);
}
let poll: number, clock: number, expiry: number;
let pending: AbortController | undefined;
let started = startRead();
function clear() {
    last.value = undefined;
    delayedAt.value = undefined;
    expanded.value = undefined;
    time.value = undefined;
    anchor = undefined;
    full.value = false;
    chunks.value = [];
    route.value = [];
    clearTimeout(expiry);
    clearInterval(clock);
}
function tick() {
    const state = last.value;
    if (!state) return;
    const now = state.server_ms + elapsed(started);
    if (now >= state.valid_until_ms) {
        clear();
        lost.value = true;
        return;
    }
    if (anchor && !lost.value && stats.value?.duration != null) {
        const estimate = anchor.seconds + Math.floor(elapsed(anchor.at) / 1000);
        time.value = Math.min(stats.value.duration + pollMs / 1000, Math.max(time.value ?? 0, estimate));
    }
    delayedAt.value = state.position && now - state.position.t >= staleMs ? state.position.t : undefined;
}
function halt() {
    clearTimeout(poll);
    pending?.abort();
    pending = undefined;
    clear();
}
function leave() {
    halt();
    access = undefined;
}
function opened(token: string) {
    access = token;
    Unlock.value = undefined;
    locked.value = false;
    lost.value = false;
    void read();
}
async function read() {
    if (document.hidden || gone.value || Unlock.value || pending) return;
    const request = new AbortController();
    pending = request;
    const start = startRead();
    const prior = last.value;
    let wait = pollMs;
    const limit = window.setTimeout(() => request.abort(), 10_000);
    try {
        const response = await fetch('/api/public-walk' + (prior ? '?since=' + prior.version : ''), {
            headers: {
                Authorization: 'Bearer ' + code,
                Accept: 'application/json',
                ...(viewer ? { 'X-Live-Viewer': viewer } : {}),
                ...(access ? { 'X-Live-Access': access } : {}),
            },
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            signal: request.signal,
        });
        if (pending !== request) return;
        if (response.status === 401 || response.status === 403 || response.status === 404) {
            access = undefined;
            clear();
            if (response.status === 401) {
                if (prior) locked.value = true;
                // If this import fails, retry on the next poll without holding on to a previous display.
                const form = await import('../components/PublicWalkUnlock.vue');
                if (pending === request) Unlock.value = form.default;
            } else gone.value = true;
            return;
        }
        if (response.status === 429) wait = Math.max(wait, (Number(response.headers.get('Retry-After')) || 60) * 1000);
        if (!response.ok) throw Error();
        const data: Snapshot = await response.json();
        if (pending !== request) return;
        if (
            !Number.isSafeInteger(data.version) ||
            !Number.isFinite(data.server_ms) ||
            !Number.isFinite(data.valid_until_ms) ||
            data.valid_until_ms - data.server_ms > 15_000 ||
            (!data.reset && (!prior || prior !== last.value))
        )
            throw Error();
        const left = data.valid_until_ms - data.server_ms - elapsed(start);
        if (left <= 0) {
            clear();
            lost.value = true;
            return;
        }
        if (data.reset) route.value = data.public_route ?? [];
        const previous = stats.value?.duration;
        chunks.value = mergeBlocks(chunks.value, data);
        if (!prior) clock = window.setInterval(tick, 1000);
        started = start;
        last.value = data;
        syncTime(previous, data);
        if (data.username) void loadFriend();
        if (mapped.value) void loadMap();
        else full.value = false;
        lost.value = false;
        clearTimeout(expiry);
        expiry = window.setTimeout(() => {
            clear();
            lost.value = true;
        }, left);
        tick();
    } catch {
        if (pending === request) lost.value = true;
    } finally {
        clearTimeout(limit);
        if (pending === request) {
            pending = undefined;
            if (!gone.value && !Unlock.value) poll = window.setTimeout(read, wait);
        }
    }
}
function visibility() {
    halt();
    if (!document.hidden) void read();
}
/** Back from the browser's memory. The first `pageshow` is the load's own, which would only break off the reading just begun. */
function back(event: PageTransitionEvent) {
    if (event.persisted) visibility();
}
function changed() {
    leave();
    location.reload();
}
onMounted(() => {
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', back);
    window.addEventListener('hashchange', changed);
    void read();
});
onBeforeUnmount(() => {
    leave();
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', leave);
    window.removeEventListener('pageshow', back);
    window.removeEventListener('hashchange', changed);
});
function duration(value: number) {
    const s = Math.round(value);
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
        .slice(s >= 3600 ? 0 : 1)
        .map((v) => String(v).padStart(2, '0'))
        .join(':');
}
const distance = (v: number) =>
    v < 1000 ? number(Math.round(v)) + ' m' : number(v / 1000, { maximumFractionDigits: 2 }) + ' km';
const speed = (v: number) => number(v * 3.6, { maximumFractionDigits: 1 }) + ' km/h';
const metres = (v: number) => number(Math.round(v)) + ' m';
const cells = computed(() => {
    const s = stats.value;
    if (!s) return [];
    return [
        { key: 'distance', label: t('walk.distance'), value: distance(s.distance) },
        { key: 'duration', label: t('walk.duration'), value: time.value != null ? duration(time.value) : null },
        { key: 'moving', label: t('walk.moving'), value: s.moving != null ? duration(s.moving) : null },
        {
            key: 'pace',
            label: t('walk.pace'),
            value: s.distance > 0 && s.duration ? duration((1000 * s.duration) / s.distance) + ' /km' : null,
        },
        { key: 'up', label: t('walk.up'), value: s.up != null ? metres(s.up) : null },
        { key: 'down', label: t('walk.down'), value: s.down != null ? metres(s.down) : null },
    ].filter((row) => row.value);
});
// The same measured curve serves its thumbnail and the large dialog. A graph alone conveys no current reading.
const profiles = computed(() =>
    charts.value
        .map((item) => {
            const value = item.kind === 'height' ? stats.value?.height : stats.value?.speed;
            return { ...item, value: value == null ? null : item.kind === 'height' ? metres(value) : speed(value) };
        })
        .filter((item) => item.value || item.chart),
);
</script>
<template>
    <div class="studio walk-page">
        <TripPageBar :languages="languages" :title="t('walk.title')" :inert="full">
            <span
                v-if="last?.public_viewers != null"
                class="walk-watchers comes from-above"
                data-testid="walk-viewers"
                :title="t('walk.viewers', { count: number(last.public_viewers) })"
            >
                <AppIcon name="eye" :size="18" />
                <span class="sr-only">{{ t('walk.viewers', { count: number(last.public_viewers) }) }}</span>
                <span aria-hidden="true">{{ number(last.public_viewers) }}</span>
            </span>
            <button
                v-if="mapped"
                ref="toggle"
                class="btn plain walk-toggle"
                type="button"
                :aria-label="t('walk.details')"
                :title="panelLabel"
                aria-controls="walk-details"
                :aria-expanded="!minimized"
                data-testid="walk-toggle"
                @click="minimized = !minimized"
            >
                <AppIcon name="chart-spline" :size="20" />
                <span>{{ t('walk.details') }}</span>
                <AppIcon name="chevron-right" :size="16" />
            </button>
        </TripPageBar>
        <main class="walk-layout" :class="{ split: mapped, folded: !shown }">
            <p class="sr-only" role="status">
                {{ gone ? t('share.page.unavailable') : locked ? t('walk.locked') : '' }}
            </p>
            <component
                :is="PublicWalkMap"
                v-if="mapped && PublicWalkMap"
                v-model:full="full"
                :lines="lines"
                :route="route"
                :position="last?.position"
                :tiles-url="tilesUrl"
                :satellite-enabled="satelliteEnabled"
            />
            <div v-else-if="mapped" class="walk-loading" role="status">
                {{ mapFailed ? t('walk.map_failed') : t('walk.wait') }}
            </div>
            <section
                v-show="shown"
                id="walk-details"
                ref="sheet"
                class="walk-sheet comes"
                :class="{ ended: gone }"
                :inert="leaving || full"
            >
                <WalkContours v-if="gone">
                    <h1 ref="title">{{ t('share.page.unavailable_title') }}</h1>
                    <p>{{ t('share.page.unavailable') }}</p>
                    <a class="btn primary" :href="path(BROWSER_MAP)">
                        <AppIcon name="map-pinned" :size="19" />{{ t('landing.cta') }}
                    </a>
                </WalkContours>
                <component :is="Unlock" v-else-if="Unlock" :code="code" @opened="opened" @gone="gone = true" />
                <template v-else>
                    <div class="walk-heading">
                        <div class="walk-identity">
                            <p
                                class="walk-state"
                                :class="{ active: last && !lost && delayedAt == null && silentAt == null }"
                                role="status"
                            >
                                {{ status }}
                            </p>
                            <h1 ref="title" :class="{ 'sr-only': !walker }">{{ walker || t('walk.title') }}</h1>
                        </div>
                        <div class="walk-actions">
                            <component
                                :is="PublicWalkFriend"
                                v-if="last?.username && PublicWalkFriend"
                                :key="last.username"
                                :username="last.username"
                            />
                            <button
                                v-if="last?.position"
                                type="button"
                                class="square"
                                data-testid="walk-google"
                                :aria-label="t('walk.google')"
                                :title="t('walk.google_maps')"
                                @click="openPosition"
                            >
                                <AppIcon name="map-pin" :size="20" />
                            </button>
                        </div>
                    </div>
                    <p v-if="last && !lost && !hasData" class="walk-waiting">{{ t('walk.first_update') }}</p>
                    <dl v-if="cells.length || profiles.length" class="walk-stats">
                        <div v-for="cell in cells" :key="cell.key">
                            <dt>{{ cell.label }}</dt>
                            <dd><span>{{ cell.value }}</span></dd>
                        </div>
                        <div v-for="{ kind, label, chart, value } in profiles" :key="kind" class="walk-profile">
                            <dt>{{ label }}</dt>
                            <dd>
                                <span v-if="value">{{ value }}</span>
                                <button
                                    v-if="chart"
                                    type="button"
                                    class="walk-spark"
                                    :data-testid="'walk-chart-' + kind"
                                    :aria-label="t('walk.expand', { metric: label })"
                                    :title="t('walk.expand', { metric: label })"
                                    aria-haspopup="dialog"
                                    @click="expanded = kind"
                                >
                                    <svg viewBox="0 0 320 68" preserveAspectRatio="none" aria-hidden="true">
                                        <path :d="chart.path" vector-effect="non-scaling-stroke" />
                                    </svg>
                                </button>
                            </dd>
                        </div>
                    </dl>
                    <AppDialog
                        v-for="{ kind, chart, label, unit, factor } in charts.filter((item) => item.chart)"
                        :key="kind"
                        :open="large?.kind === kind"
                        :title="label"
                        class="walk-graph"
                        @close="expanded = undefined"
                    >
                        <figure v-if="chart">
                            <figcaption>
                                {{ number(chart.min * factor, { maximumFractionDigits: 1 }) }} –
                                {{ number(chart.max * factor, { maximumFractionDigits: 1 }) }} {{ unit }}
                            </figcaption>
                            <svg viewBox="0 0 320 68" preserveAspectRatio="none" aria-hidden="true">
                                <path :d="chart.path" vector-effect="non-scaling-stroke" />
                            </svg>
                        </figure>
                    </AppDialog>
                </template>
            </section>
        </main>
    </div>
</template>
