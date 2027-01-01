<script setup lang="ts">
// Open a recorded walk as an independent file. Only the selected row needs coordinates.
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { giveFocus, holdFocus } from '../focus';
import { useI18n } from '../i18n';
import { REST_MS } from '../motion';
import { distanceKmText, isoDay, matchesSearch } from '../record/format';
import { routePath } from '../trips/geometry';
import { deviceWalks } from '../gpx/device-walks';
import { MAX_FILE_BYTES } from '../gpx/problems';
import { previewWalk, walkFile, walkPage, walkSession, WalkSessionChanged, type Walk } from '../gpx/walk-import';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import '../../css/walk-import.css';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: []; import: [file: File, current: () => boolean] }>();
const { t, number, date, path } = useI18n();
const session = shallowRef<Awaited<ReturnType<typeof walkSession>>>();
const batch = 40;
const limit = ref(batch);
const rows = shallowRef<ReturnType<typeof describe>[]>([]);
const search = ref<HTMLInputElement>();
const query = ref('');
const picked = ref('');
const next = ref<string | null>(null);
const loading = ref(false);
const failed = ref(false);
const deviceFailed = ref(false);
const drawing = ref<string>();
const problem = ref('');
const importing = ref(false);
const retry = ref(0);
const results = ref<HTMLElement>();
let active: AbortController;

/** Format a page of summaries once, using the clock at the start of each walk. */
function describe(walk: Walk) {
    const when = date(walk.startedAtMs + walk.utcOffsetS * 1000, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'UTC',
    });
    const name = walk.name?.trim() || when;
    const distance = walk.distanceM === null ? '' : distanceKmText(walk.distanceM, number);
    const detail = [when !== name ? when : '', distance, walk.device ? t('gpx.walk.local') : '']
        .filter(Boolean)
        .join(' · ');
    return { walk, name, detail, distance, text: [name, when, isoDay(walk), distance].join(' ') };
}
const matches = computed(() =>
    !query.value.trim() ? rows.value : rows.value.filter((row) => matchesSearch(query.value, row.text)),
);
const shown = computed(() => matches.value.slice(0, limit.value));
const selected = computed(() => shown.value.find((row) => row.walk.uuid === picked.value) ?? shown.value[0]);

/** The button goes while older walks are fetched, and for good with the last of them. The focus goes on to the first that came. */
async function moreRows() {
    const first = shown.value.length;
    limit.value += batch;
    if (next.value && matches.value.length < limit.value) await load(true);
    await nextTick();
    giveFocus([() => results.value?.querySelectorAll<HTMLElement>('[data-walk="row"]')[first], () => search.value]);
}

/** What the page says as it changes: that it reads, that there is nothing, or which walk is shown. */
const said = computed(() => {
    if (loading.value) return t('gpx.walk.loading');
    const row = selected.value;
    if (row) return [row.name, row.distance].filter(Boolean).join(', ');
    if (failed.value || deviceFailed.value) return '';
    return rows.value.length ? t('gpx.walk.none') : session.value?.id ? t('gpx.walk.empty') : '';
});

function current() {
    if (session.value && !session.value.current()) emit('close');
}
function report(error: unknown) {
    if (error instanceof WalkSessionChanged || !session.value?.current()) emit('close');
    else
        problem.value =
            error instanceof RangeError
                ? t('gpx.error.too_large', { megabytes: MAX_FILE_BYTES / (1024 * 1024) })
                : t('gpx.walk.failed');
}

watch(
    () => props.open,
    (open, _, cleanup) => {
        if (!open) return;
        window.addEventListener('storage', current);
        const close = () => emit('close');
        window.addEventListener('pagehide', close);
        cleanup(() => {
            active.abort();
            window.removeEventListener('storage', current);
            window.removeEventListener('pagehide', close);
            rows.value = [];
            session.value = undefined;
        });
        limit.value = batch;
        query.value = '';
        picked.value = '';
        void load();
    },
    { immediate: true },
);

/** Read more summaries on demand. A search also checks older pages without downloading those walks. */
async function load(more = false) {
    if (!more) {
        active?.abort();
        active = new AbortController();
        rows.value = [];
        session.value = undefined;
        next.value = null;
        deviceFailed.value = false;
        importing.value = false;
        problem.value = '';
    }
    const { signal } = active;
    loading.value = true;
    failed.value = false;
    try {
        if (!more) {
            const viewer = await walkSession(signal);
            if (signal.aborted) return;
            session.value = viewer;
            const local = await deviceWalks(viewer.id).catch(() => {
                if (!signal.aborted) deviceFailed.value = true;
                return [];
            });
            if (signal.aborted) return;
            if (!viewer.current()) return emit('close');
            rows.value = local.map((device) => describe({ ...device, device }));
        }
        const viewer = session.value;
        if (viewer && viewer.id !== null) {
            do {
                const page = await walkPage(viewer.id, next.value, signal);
                if (signal.aborted) return;
                if (!viewer.current()) return emit('close');
                const unique = new Map([...rows.value, ...page.walks.map(describe)].map((row) => [row.walk.uuid, row]));
                rows.value = [...unique.values()].sort((a, b) => b.walk.startedAtMs - a.walk.startedAtMs);
                next.value = page.next;
            } while (next.value && (query.value.trim() ? matches.value.length < limit.value : !rows.value.length));
        }
    } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WalkSessionChanged) return emit('close');
        failed.value = true;
    } finally {
        if (!signal.aborted) loading.value = false;
    }
}
watch(
    () => !!rows.value.length,
    async (ready) => {
        if (ready && window.matchMedia('(pointer: fine)').matches) {
            await nextTick();
            if (document.activeElement?.closest('dialog') === search.value?.closest('dialog')) search.value?.focus();
        }
    },
);
watch(query, () => {
    limit.value = batch;
    picked.value = '';
    if (results.value) results.value.scrollTop = 0;
    if (query.value.trim() && next.value && !loading.value && matches.value.length < limit.value) void load(true);
});

// Do not flash the previous walk while the new preview is in flight. Fast typing needs one request.
watch([() => selected.value?.walk, retry], ([walk], _, cleanup) => {
    drawing.value = undefined;
    problem.value = '';
    const viewer = session.value;
    if (!walk || !viewer) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
        try {
            const lines = await previewWalk(walk, viewer.id, request.signal);
            if (request.signal.aborted) return;
            if (!viewer.current()) return emit('close');
            drawing.value = routePath(lines, 220, 18);
        } catch (error) {
            if (!request.signal.aborted) report(error);
        }
    }, REST_MS);
    cleanup(() => {
        clearTimeout(timer);
        request.abort();
    });
});

async function openWalk() {
    const row = selected.value;
    const viewer = session.value;
    if (!viewer || !row || importing.value || drawing.value === undefined) return;
    if (!viewer.current()) return emit('close');
    const { signal } = active;
    importing.value = true;
    problem.value = '';
    try {
        const file = await walkFile(row.walk, row.name, viewer.id, signal);
        if (signal.aborted) return;
        if (!viewer.current()) return emit('close');
        if (file.size > MAX_FILE_BYTES) throw new RangeError();
        emit('import', file, viewer.current);
    } catch (error) {
        if (!signal.aborted) report(error);
    } finally {
        if (!signal.aborted) importing.value = false;
    }
}
</script>

<template>
    <AppDialog :open="open" :title="t('gpx.walk.title')" @close="emit('close')">
        <div class="walk-picker">
            <p class="sr-only" role="status" data-walk="said">{{ said }}</p>
            <template v-if="rows.length">
                <div class="walk-library">
                    <input
                        class="control"
                        type="search"
                        ref="search"
                        data-walk="search"
                        v-model="query"
                        :placeholder="t('gpx.walk.search')"
                        :aria-label="t('gpx.walk.search')"
                        :disabled="importing"
                    />
                    <div class="walk-results" ref="results" :aria-busy="loading">
                        <button
                            v-for="row in shown"
                            :key="row.walk.uuid"
                            type="button"
                            data-walk="row"
                            :aria-pressed="selected === row"
                            :disabled="importing"
                            @click="picked = row.walk.uuid"
                        >
                            <span><strong>{{ row.name }}</strong><small>{{ row.detail }}</small></span>
                            <AppIcon :name="selected === row ? 'check' : 'chevron-right'" :size="18" />
                        </button>
                        <p v-if="loading">{{ t('gpx.walk.loading') }}</p>
                        <button
                            v-else-if="matches.length > limit || (next && !failed)"
                            type="button"
                            class="btn plain"
                            :disabled="importing"
                            @click="moreRows"
                        >
                            {{ t('gpx.walk.more') }}
                        </button>
                        <p v-else-if="!matches.length && !failed">{{ t('gpx.walk.none') }}</p>
                    </div>
                </div>
                <div class="walk-choice" data-walk="preview">
                    <template v-if="selected">
                        <div class="walk-drawing">
                            <svg
                                class="walk-line"
                                v-if="drawing"
                                viewBox="0 0 220 220"
                                role="img"
                                :aria-label="t('gpx.walk.preview')"
                            >
                                <path
                                    :d="drawing"
                                    stroke="currentColor"
                                    stroke-width="4"
                                    fill="none"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                />
                            </svg>
                            <AppIcon v-else-if="drawing === ''" name="map-pin" :size="32" />
                            <span v-else-if="!problem">{{ t('gpx.status.loading', { name: selected.name }) }}</span>
                        </div>
                        <div class="walk-caption">
                            <strong>{{ selected.name }}</strong><span>{{ selected.distance }}</span>
                        </div>
                        <p v-if="problem" role="alert">{{ problem }}</p>
                        <p v-else>{{ t('gpx.walk.hint') }}</p>
                        <button
                            v-if="problem && drawing === undefined"
                            class="btn outline"
                            type="button"
                            @click="retry++"
                        >
                            {{ t('gpx.walk.retry') }}
                        </button>
                        <button
                            v-else
                            type="button"
                            class="btn primary"
                            data-walk="import"
                            :disabled="importing || drawing === undefined"
                            @click="holdFocus($event.target, openWalk())"
                        >
                            <AppIcon name="download" />{{
                                importing ? t('gpx.status.loading', { name: selected.name }) : t('gpx.walk.import')
                            }}
                        </button>
                    </template>
                </div>
            </template>
            <p v-else-if="loading">{{ t('gpx.walk.loading') }}</p>
            <p v-else-if="!failed && !deviceFailed && session?.id">{{ t('gpx.walk.empty') }}</p>
            <div v-if="failed || deviceFailed" class="walk-retry" role="alert">
                {{
                    failed ? t('gpx.walk.failed') : t('gpx.keep.problem.read', { reason: t('gpx.keep.reason.failed') })
                }}
                <button class="btn outline" type="button" :disabled="loading || importing" @click="load()">
                    {{ t('gpx.walk.retry') }}
                </button>
            </div>
            <a
                v-if="session?.id === null"
                data-walk="login"
                class="btn outline"
                target="_blank"
                rel="noopener"
                :href="path('/logg-inn')"
            >
                <AppIcon name="log-in" />{{ t('gpx.walk.login') }}
            </a>
        </div>
    </AppDialog>
</template>
