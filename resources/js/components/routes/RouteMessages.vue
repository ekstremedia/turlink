<script setup vapor lang="ts">
// Only published observations appear on the map. The row also includes observations without a pin.
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watchEffect } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { drawRoutePins, type PinState } from '../../map/route-pins';
import { readJson, DEADLINE_MS } from '../../routes/client';
import { reportAnswer, type PreviewAnswer, type RouteReport } from '../../routes/contract';
import { onRouteDecided } from '../../routes/decided';
import { langOf } from '../../routes/describe';
import { useLeaving } from '../../motion';
import RouteFold from './RouteFold.vue';
import AppDialog from '../ui/AppDialog.vue';
import ReportPhotos from './ReportPhotos.vue';

const emit = defineEmits<{ place: [index: number] }>();
const props = defineProps<{
    preview: PreviewAnswer;
    /** The places with a pin: the route's own, and then any that wait for a reviewer. */
    places: readonly { kind: string; name: string | null; note: string | null; lon: number; lat: number }[];
    stateOf?: (index: number) => PinState | undefined;
    highlight?: number;
    view: MapView;
    may: () => Promise<boolean>;
}>();
const i18n = useI18n();
const { t, date, number } = i18n;
const {
    result: { id },
    revision,
} = props.preview;
/** None until they are here: that nobody has written is said only of an answer. */
const answered = shallowRef<RouteReport[] | null>(null);
const reports = computed(() => answered.value ?? []);
const failed = ref(false);
const selected = shallowRef<RouteReport>();
/** The dialog's title is a heading, so it comes with the first report opened. Then it stays, to close as every dialog does. */
const opened = ref(false);
function open(report: RouteReport) {
    opened.value = true;
    selected.value = report;
}
const { shown } = useLeaving(() => selected.value, useTemplateRef<HTMLElement>('detail'));
const lifetime = new AbortController();
const { signal } = lifetime;
onBeforeUnmount(() => lifetime.abort());
const day = (report: RouteReport) => date(report.observed_on + 'T12:00:00Z');
/** What the closed row tells of: a hazard before anything else. */
const told = computed(() => reports.value.find(({ category }) => category === 'danger') ?? reports.value[0]);
const title = computed(() => {
    if (answered.value && !told.value) return t('routes.preview.no_messages');
    const all = t('routes.community.updates');
    return told.value ? `${all} (${number(reports.value.length)})` : all;
});
const line = computed(() => {
    if (failed.value) return t('routes.community.loadError');
    if (told.value) return `${t(`routes.community.${told.value.category}`)} · ${day(told.value)}`;
    return answered.value ? t('routes.preview.ask') : undefined;
});

/** The reports request is independently cancellable and never delays Follow. Read again, it leaves what is shown alone. */
async function read() {
    const request = new AbortController();
    const timer = setTimeout(() => request.abort(), DEADLINE_MS);
    signal.addEventListener('abort', () => request.abort(), { once: true });
    try {
        if (!(await props.may()) || signal.aborted) return;
        const response = await fetch(
            '/api/routes/' + encodeURIComponent(id) + '/reports?revision=' + encodeURIComponent(revision),
            {
                signal: request.signal,
                mode: 'same-origin',
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
            },
        );
        // 50 reports of at most 2,000 Unicode characters each.
        const body: unknown = response.ok && (await readJson(response, 512 << 10));
        if (reportAnswer(body)) {
            if (
                selected.value &&
                !body.reports.some((report) => JSON.stringify(report) === JSON.stringify(selected.value))
            ) {
                selected.value = undefined;
            }
            answered.value = body.reports;
            failed.value = false;
        } else failed.value = !answered.value;
    } catch {
        if (!signal.aborted) failed.value = !answered.value;
    } finally {
        clearTimeout(timer);
    }
}
onMounted(read);
onBeforeUnmount(onRouteDecided((hint) => !hint.polled && hint.id === id && void read()));

// The familiar place pictograms stay on the canvas as the camera moves. No submitted text is used as markup.
watchEffect((cleanup) => {
    const map = props.view.live()?.map;
    if (!map?.project || !map.getContainer) return;
    cleanup(
        drawRoutePins(
            map,
            props.places,
            reports.value,
            null,
            (index) => emit('place', index),
            (kind) => t(`trip.story.${kind}`),
            () => props.highlight,
            props.stateOf,
            {
                label: (report) =>
                    t('routes.community.updates') +
                    ' · ' +
                    t(`routes.community.${report.category}`) +
                    ' · ' +
                    day(report),
                open,
            },
        ),
    );
});
</script>

<template>
    <RouteFold
        class="walker-details"
        :icon="told?.category === 'danger' ? 'triangle-alert' : 'message-square'"
        :title="title"
        :plain="!reports.length"
        :line="line"
        testid="route-messages"
    >
        <template #action><slot /></template>
        <small v-if="reports.length">{{ t('routes.community.note') }}</small>
        <div
            v-for="(report, index) in reports"
            :key="index"
            class="walker-note"
            :class="{ 'is-hazard': report.category === 'danger' }"
            :data-testid="`route-message-${index}`"
        >
            <strong>{{ t(`routes.community.${report.category}`) }}</strong>
            <time :datetime="report.observed_on">{{ day(report) }}</time>
            <p :lang="langOf(report.locale, i18n)">{{ report.message }}</p>
            <ReportPhotos v-if="report.photo_ids" :ids="report.photo_ids" />
        </div>
    </RouteFold>
    <AppDialog
        v-if="opened"
        class="report-detail"
        :open="!!selected"
        :title="t('routes.community.updates')"
        @close="selected = undefined"
    >
        <div v-if="shown" ref="detail" class="walker-note" :class="{ 'is-hazard': shown.category === 'danger' }">
            <strong>{{ t(`routes.community.${shown.category}`) }}</strong>
            <time :datetime="shown.observed_on">{{ day(shown) }}</time>
            <p :lang="langOf(shown.locale, i18n)">{{ shown.message }}</p>
            <ReportPhotos v-if="shown.photo_ids" :ids="shown.photo_ids" />
            <small>{{ t('routes.community.note') }}</small>
        </div>
    </AppDialog>
</template>
