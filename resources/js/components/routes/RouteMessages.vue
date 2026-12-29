<script setup vapor lang="ts">
// The trip panel's row of messages from walkers, and the form that reports a route. They are walkers' own words, apart from the
// official warnings. On the map it has the walk's places, the messages that have one, and the pin of a report being written. It
// lives only for the version on show. "Report" in the panel's menu opens the row with the form (`report`).
import {
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    useTemplateRef,
    watch,
    watchEffect,
} from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { placeBadge, placeKind } from '../../place-icons';
import type { Zone } from '../../record/types';
import { zonesReach } from '../../record/zones';
import { readJson, DEADLINE_MS } from '../../routes/client';
import { reportAnswer, type PreviewAnswer, type RouteReport } from '../../routes/contract';
import { contributor, refusalOf } from '../../routes/contribute';
import { useLeaving } from '../../motion';
import RouteFold from './RouteFold.vue';
import SaidLine from '../ui/SaidLine.vue';

const props = defineProps<{
    preview: PreviewAnswer;
    view: MapView;
    viewer?: number;
    may: () => Promise<boolean>;
    zonesNow?: () => Promise<readonly Zone[] | null>;
}>();
const i18n = useI18n();
const { t, path, date, number } = i18n;
const {
    result: { id },
    revision,
    community: walk,
} = props.preview;
/** None until they are here: that nobody has written is said only of an answer. */
const answered = shallowRef<RouteReport[] | null>(null);
const reports = computed(() => answered.value ?? []);
const failed = ref(false);
const pending = ref(false);
const error = ref('');
const sent = ref(false);
const writing = ref(false);
const category = ref('info');
const message = ref('');
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Oslo' }).format(new Date());
const observed = ref(today);
const picking = ref(false);
const pin = shallowRef<{ lon: number; lat: number } | null>(null);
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

/** The reports request is independently cancellable and never delays Follow. */
onMounted(async () => {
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
        if (reportAnswer(body)) answered.value = body.reports;
        else failed.value = true;
    } catch {
        if (!signal.aborted) failed.value = true;
    } finally {
        clearTimeout(timer);
    }
});

// The familiar place pictograms stay on the canvas as the camera moves. No submitted text is used as markup.
watchEffect((cleanup) => {
    const map = props.view.live()?.map;
    if (!map?.project || !map.getContainer) return;
    const pins = [
        ...(walk?.places ?? []),
        ...reports.value.flatMap(({ lat, lon, category }) =>
            lat === null || lon === null ? [] : [{ lat, lon, kind: category === 'danger' ? 'danger' : 'caution' }],
        ),
        ...(pin.value ? [{ ...pin.value, kind: 'other' }] : []),
    ].map(({ lat, lon, kind }) => {
        const marker = placeBadge(placeKind(kind))?.canvas;
        if (marker) {
            marker.className = 'walker-pin';
            marker.setAttribute('aria-hidden', 'true');
            map.getContainer().append(marker);
        }
        return { lat, lon, marker };
    });
    if (!pins.length) return;
    const draw = () => {
        for (const { lat, lon, marker } of pins) {
            if (!marker) continue;
            const { x, y } = map.project([lon, lat]);
            marker.style.transform = 'translate(' + Math.round(x - 15) + 'px,' + Math.round(y - 15) + 'px)';
        }
    };
    draw();
    map.on('move', draw);
    cleanup(() => {
        map.off('move', draw);
        for (const item of pins) item.marker?.remove();
    });
});

// Consume just the location press, leaving pan and zoom available while the walker chooses a spot.
watchEffect((cleanup) => {
    if (!picking.value) return;
    const map = props.view.live()?.map;
    if (!map?.getCanvas) return;
    const canvas = map.getCanvas();
    const cursor = canvas.style.cursor;
    canvas.style.cursor = 'crosshair';
    const pick = (event: MouseEvent) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const { left, top } = canvas.getBoundingClientRect();
        const { lng: lon, lat } = map.unproject([event.clientX - left, event.clientY - top]);
        pin.value = { lon, lat };
        picking.value = false;
        error.value = '';
    };
    canvas.addEventListener('click', pick, true);
    cleanup(() => {
        canvas.removeEventListener('click', pick, true);
        canvas.style.cursor = cursor;
    });
});

const row = useTemplateRef<{ show: () => Promise<void> }>('row');
const first = useTemplateRef<HTMLElement>('first');
const form = useTemplateRef<HTMLElement>('form');
const opener = useTemplateRef<HTMLElement>('opener');
const thanks = useTemplateRef<HTMLElement>('thanks');
/** A closed row asks for no press on the map. What is written, and a place already chosen, is there when it opens again. */
const turned = (open: boolean) => open || (picking.value = false);

const { shown: drawn, leaving: folding } = useLeaving(() => writing.value, form);
/**
 * The form goes, and what takes its place comes when it has gone. The focus was in it unless the person has gone on to something
 * else, and is then put on `next`.
 */
async function leave(next: () => HTMLElement | null | undefined) {
    const held = form.value?.contains(document.activeElement);
    const gone = new Promise<void>((done) => {
        const stop = watch(
            [drawn, writing],
            ([still, again]) => {
                if (still && !again) return;
                stop();
                done();
            },
            { flush: 'post' },
        );
    });
    picking.value = false;
    pin.value = null;
    writing.value = false;
    error.value = '';
    if (!held) return;
    await gone;
    if (!writing.value && document.activeElement === document.body) next()?.focus();
}
const cancel = () => leave(() => opener.value);
async function write() {
    writing.value = true;
    sent.value = false;
    await nextTick();
    first.value?.focus();
}
/** From the panel's menu: the row opens with the form in it. */
async function report() {
    await row.value?.show();
    await write();
}
defineExpose({ report });

/** Check the viewer again at the write, and check hidden zones at the last point before a pin leaves the device. */
async function save() {
    if (pending.value || !props.viewer) return;
    pending.value = true;
    error.value = '';
    try {
        const session = await contributor(props.viewer, props.may, lifetime);
        const point = pin.value;
        if (point) {
            const { lat, lon } = point;
            const zones = await props.zonesNow?.();
            if (!zones || zonesReach(zones, { north: lat, south: lat, east: lon, west: lon })) {
                error.value = t('routes.community.hidden');
                return;
            }
        }
        if (!session.current() || signal.aborted) return;
        const { status } = await session.api.routes('POST', 'route-reports', {
            route_id: id,
            revision,
            category: category.value,
            observed_on: observed.value,
            message: message.value.trim(),
            locale: i18n.locale,
            ...point,
        });
        if (!session.current() || signal.aborted) return;
        if (status !== 201 && status !== 200) error.value = refusalOf(status, i18n);
        else {
            message.value = '';
            sent.value = true;
            // The thanks is read out by itself; the row's own button is what is always there.
            await leave(() => thanks.value?.closest('.route-fold')?.querySelector<HTMLElement>('.route-fold-row'));
        }
    } catch {
        error.value = t('routes.community.failed');
    } finally {
        pending.value = false;
    }
}
</script>

<template>
    <RouteFold
        ref="row"
        class="walker-details"
        :icon="told?.category === 'danger' ? 'triangle-alert' : 'message-square'"
        :title="title"
        :line="line"
        testid="route-messages"
        @turned="turned"
    >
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
            <p>{{ report.message }}</p>
        </div>
        <form v-if="drawn" ref="form" class="comes from-above" :inert="folding" @submit.prevent="save">
            <label
                >{{ t('routes.community.category') }}
                <select ref="first" v-model="category" data-testid="route-report-category">
                    <option
                        v-for="kind in ['info', 'danger', 'obstruction', 'correction', 'privacy']"
                        :key="kind"
                        :value="kind"
                    >
                        {{ t(`routes.community.${kind}`) }}
                    </option>
                </select>
            </label>
            <label
                >{{ t('routes.community.observed')
                }}<input
                    v-model="observed"
                    type="date"
                    required
                    min="1900-01-01"
                    :max="today"
                    data-testid="route-report-observed"
            /></label>
            <label
                >{{ t('routes.community.message')
                }}<textarea v-model="message" data-testid="route-report-message" rows="3" required maxlength="2000" />
            </label>
            <small>{{ category === 'privacy' ? t('routes.community.private') : t('routes.community.review') }}</small>
            <button
                v-if="pin"
                type="button"
                class="route-action"
                :disabled="pending"
                @click="
                    pin = null;
                    error = '';
                "
            >
                {{ t('routes.community.unpin') }}
            </button>
            <button
                v-else
                type="button"
                class="route-action"
                data-testid="route-report-pin"
                :aria-pressed="picking"
                @click="picking = !picking"
            >
                {{ picking ? t('routes.community.pick') : t('routes.community.pin') }}
            </button>
            <button
                type="submit"
                class="route-action"
                data-testid="route-report-submit"
                :disabled="pending || picking || !message.trim()"
            >
                {{ t('routes.community.send') }}
            </button>
            <button
                type="button"
                class="route-action"
                data-testid="route-report-cancel"
                :disabled="pending"
                @click="cancel"
            >
                {{ t('routes.community.cancel') }}
            </button>
        </form>
        <p v-else-if="sent" ref="thanks" class="comes from-above" role="status" data-testid="route-report-sent">
            {{ t('routes.community.sent') }}
        </p>
        <a v-else-if="!viewer" class="route-action comes" :href="path('/login')" data-testid="route-report-signin">{{
            walk ? t('routes.community.login') : t('routes.community.signin')
        }}</a>
        <template v-else>
            <small class="comes">{{ t('routes.community.review') }}</small>
            <button
                ref="opener"
                type="button"
                class="route-action comes"
                data-testid="route-report-open"
                @click="write"
            >
                {{ t('routes.community.report') }}
            </button>
        </template>
        <SaidLine :text="error" role="alert" data-testid="route-report-error" />
    </RouteFold>
</template>
