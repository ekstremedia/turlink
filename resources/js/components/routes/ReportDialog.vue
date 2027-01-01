<script setup lang="ts">
// One draft per open preview. Closing the dialog releases its map but keeps the text and local photos.
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
import { useDialogDraft } from '../../dialog-draft';
import { holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import { dispatch } from '../../record/dispatch';
import type { LatLon, Zone } from '../../record/types';
import { zonesReach } from '../../record/zones';
import { encoded } from '../../route-photos/client';
import { PhotoError, reportPhoto } from '../../route-photos/prepare';
import PhotoMap from '../../route-photos/PhotoMap.vue';
import { publicId, type PreviewAnswer } from '../../routes/contract';
import { contributor, refusalOf } from '../../routes/contribute';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import '../../../css/report-dialog.css';

const props = defineProps<{
    open: boolean;
    preview: PreviewAnswer;
    viewer: number;
    may: () => Promise<boolean>;
    zonesNow?: () => Promise<readonly Zone[] | null>;
}>();
const emit = defineEmits<{ close: [sent: boolean] }>();
const locale = useI18n();
const { t, number } = locale;
const picker = useTemplateRef<HTMLInputElement>('picker');
const first = useTemplateRef<HTMLSelectElement>('first');
const writing = useTemplateRef<HTMLTextAreaElement>('writing');
const files = useTemplateRef<HTMLButtonElement>('files');
const thumbs = useTemplateRef<HTMLElement>('thumbs');
const map = useTemplateRef<InstanceType<typeof PhotoMap>>('map');
const { shown, leaving } = useLeaving(() => props.open, useTemplateRef<HTMLElement>('form'));
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Oslo' }).format(new Date());
const category = ref('info');
const observed = ref(today);
const message = ref('');
const audience = ref('walkers');
const privacy = computed(() => category.value === 'privacy');
const pin = shallowRef<LatLon | null>(null);
const error = ref('');
/** Sent without a word of what was seen: said at the field. */
const missing = ref(false);
const missingId = useId();
/** What a screen reader is told of what is seen to happen. */
const news = ref('');
const busy = ref(false);
let life = new AbortController();
type Attachment = Awaited<ReturnType<typeof reportPhoto>> & { url: string; id?: string };
const photos = shallowRef<Attachment[]>([]);
// The preview is keyed by route, revision and viewer. Its attachments live until send, Cancel or page exit.
const attachments = useDialogDraft<Attachment>(
    () => {
        life.abort();
        reset();
        if (props.open) emit('close', false);
    },
    (photo) => URL.revokeObjectURL(photo.url),
);
let clearing = false;
function reset() {
    clearing = false;
    attachments.reset();
    photos.value = [];
    pin.value = null;
    category.value = 'info';
    message.value = error.value = news.value = '';
    missing.value = false;
    audience.value = 'walkers';
    observed.value = today;
}
function finish(sent: boolean) {
    if (!sent && busy.value) return;
    clearing = true;
    emit('close', sent);
}
watch(shown, (visible) => {
    if (!visible && clearing) reset();
});

watch(
    () => props.open,
    async (open) => {
        if (!open) return;
        // The outgoing fade may have been reversed.
        if (clearing) reset();
        if (life.signal.aborted) life = new AbortController();
        await nextTick();
        first.value?.focus();
    },
    { immediate: true, flush: 'post' },
);

/** The button goes with its photo: the focus is then on the next photo's, or on the one that adds them. */
function remove(photo: Attachment, event: Event) {
    const at = photos.value.indexOf(photo);
    attachments.clear(photo.url);
    photos.value = photos.value.filter((item) => item !== photo);
    news.value = t('routes.community.photo_removed');
    const next = () => thumbs.value?.querySelectorAll('button')[Math.min(at, photos.value.length - 1)];
    void holdFocus(event.target, nextTick(), [next, () => files.value]);
}
onBeforeUnmount(() => life.abort());

function pick(point: LatLon | null) {
    if (busy.value) return;
    pin.value = point;
    error.value = '';
}
function unpin(event: Event) {
    pick(null);
    void holdFocus(event.target, nextTick(), ['[data-testid=route-report-pin]']);
}

/** A failed read blocks a location too. The camera point is used only for this check. */
async function visible(points: (LatLon | null)[], key: string) {
    if (!points.some(Boolean)) return true;
    const zones = await props.zonesNow?.();
    if (
        zones &&
        points.every(
            (point) =>
                !point ||
                !zonesReach(zones, {
                    north: point.lat,
                    south: point.lat,
                    west: point.lon,
                    east: point.lon,
                }),
        )
    )
        return true;
    error.value = t(key);
    return false;
}

/** With the third photo the button that adds them is off: the focus is then on the photo. */
function attach(event: Event) {
    const input = event.target as HTMLInputElement;
    const chosen = [...(input.files ?? [])];
    input.value = '';
    const last = () => thumbs.value?.querySelector<HTMLElement>('button:last-child');
    void holdFocus(document.activeElement, add(chosen), [() => files.value, last]);
}
async function add(chosen: File[]) {
    if (busy.value || !chosen.length) return;
    error.value = '';
    if (photos.value.length + chosen.length > 3) {
        // The same refusal twice is said twice.
        await nextTick();
        error.value = t('routes.community.photo_limit');
        return;
    }
    busy.value = true;
    const { signal } = life;
    try {
        for (const file of chosen) {
            const photo = await reportPhoto(file);
            if (!(await visible([photo.gps], 'community.photos.zone')) || signal.aborted) return;
            const item = { ...photo, url: URL.createObjectURL(photo.blob) };
            attachments.keep(item.url, item);
            photos.value = [...photos.value, item];
            news.value = t('routes.community.photo_added', { number: number(photos.value.length) });
        }
    } catch (cause) {
        error.value = t(cause instanceof PhotoError ? `community.photos.${cause.reason}` : 'community.photos.invalid');
    } finally {
        busy.value = false;
    }
}

async function submit() {
    if (busy.value) return;
    missing.value = false;
    if (!message.value.trim()) {
        // Away first: the same refusal twice is said twice.
        await nextTick();
        missing.value = true;
        await nextTick();
        return writing.value?.focus();
    }
    // Enter in the date sends it too, and the fields are off meanwhile.
    void holdFocus(document.activeElement, save());
}
async function save() {
    busy.value = true;
    error.value = '';
    news.value = t('routes.community.sending');
    try {
        const { signal } = life;
        const session = await contributor(props.viewer, props.may, life);
        if (signal.aborted) return;
        const point = pin.value;
        // Check both kinds of position immediately before every dispatch, including CSRF retries.
        const allowed = async () =>
            (await visible([point], 'routes.community.hidden')) &&
            (await visible(
                photos.value.map(({ gps }) => gps),
                'community.photos.zone',
            )) &&
            !signal.aborted &&
            session.current();
        for (const photo of photos.value) {
            if (photo.id) continue;
            const image = await encoded(photo.blob);
            const response = await dispatch(allowed, () =>
                session.api.routes('POST', 'route-reports/photos', { image }, allowed),
            );
            const id = response?.body?.id;
            if (response?.status !== 201 || !publicId(id)) {
                error.value ||= t('routes.community.failed');
                return;
            }
            photo.id = id;
        }
        const data = {
            route_id: props.preview.result.id,
            revision: props.preview.revision,
            category: category.value,
            observed_on: observed.value,
            message: message.value.trim(),
            locale: locale.locale,
            audience: privacy.value ? 'turlink' : audience.value,
            photo_ids: photos.value.map(({ id }) => id),
            ...point,
        };
        const response = await dispatch(allowed, () => session.api.routes('POST', 'route-reports', data, allowed));
        if (!session.current() || signal.aborted) return;
        if (response?.status !== 201 && response?.status !== 200) {
            // Expired reservations can be renewed from the same local pixels.
            if (response?.status === 422) photos.value.forEach((photo) => delete photo.id);
            error.value ||= refusalOf(response?.status ?? 0, locale);
            return;
        }
        finish(true);
    } catch {
        error.value = t('routes.community.failed');
    } finally {
        busy.value = false;
        news.value = '';
    }
}
function close() {
    if (!busy.value) emit('close', false);
}
</script>

<template>
    <AppDialog
        :open="open"
        class="report-dialog"
        data-testid="route-report-dialog"
        :title="t('routes.community.report')"
        @close="close"
    >
        <form v-if="shown" ref="form" :inert="leaving" :aria-busy="busy" @submit.prevent="submit">
            <div class="report-scroll">
                <fieldset :disabled="busy" class="report-fields">
                    <div class="report-when">
                        <label
                            >{{ t('routes.community.category') }}
                            <select
                                ref="first"
                                :value="category"
                                @change="category = ($event.target as HTMLSelectElement).value"
                                data-testid="route-report-category"
                            >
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
                            >{{ t('routes.community.observed') }}
                            <input
                                :value="observed"
                                @input="observed = ($event.target as HTMLInputElement).value"
                                type="date"
                                required
                                min="1900-01-01"
                                :max="today"
                                data-testid="route-report-observed"
                            />
                        </label>
                    </div>
                    <div class="report-message">
                        <label
                            >{{ t('routes.community.message') }}
                            <!-- Not `required`: the browser would say it in its own words, and not of a field of spaces. -->
                            <textarea
                                ref="writing"
                                :value="message"
                                @input="
                                    message = ($event.target as HTMLTextAreaElement).value;
                                    missing = false;
                                "
                                data-testid="route-report-message"
                                rows="5"
                                aria-required="true"
                                :aria-invalid="missing ? 'true' : undefined"
                                :aria-describedby="missing ? missingId : undefined"
                                maxlength="2000"
                            />
                        </label>
                        <SaidLine
                            :id="missingId"
                            :text="missing && t('routes.community.message_missing')"
                            class="field-error"
                        />
                    </div>
                    <fieldset class="report-audience">
                        <legend>{{ t('routes.community.audience') }}</legend>
                        <label v-if="!privacy">
                            <input
                                :checked="audience === 'walkers'"
                                @change="audience = 'walkers'"
                                type="radio"
                                value="walkers"
                                name="audience"
                            />
                            <span
                                >{{ t('routes.community.show_walkers')
                                }}<small>{{ t('routes.community.review') }}</small></span
                            >
                        </label>
                        <label>
                            <input
                                type="radio"
                                value="turlink"
                                name="audience"
                                :checked="privacy || audience === 'turlink'"
                                :disabled="privacy"
                                @change="audience = 'turlink'"
                            />
                            <span
                                >{{ t('routes.community.turlink')
                                }}<small>{{ t('routes.community.private') }}</small></span
                            >
                        </label>
                    </fieldset>
                </fieldset>
                <div class="report-location">
                    <strong>{{ t('routes.community.pin') }}</strong>
                    <PhotoMap
                        ref="map"
                        :report="t('routes.community.pick')"
                        :lines="preview.preview.lines"
                        :point="pin"
                        :t="t"
                        @pick="pick"
                    />
                    <small>{{ t('routes.community.pick') }}</small>
                    <div class="report-pin-actions">
                        <button
                            type="button"
                            class="btn outline"
                            :disabled="busy"
                            data-testid="route-report-pin"
                            @click="map?.centre()"
                        >
                            <AppIcon name="locate" :size="18" />{{ t('routes.community.centre') }}
                        </button>
                        <button v-if="pin" type="button" class="btn outline" :disabled="busy" @click="unpin">
                            {{ t('routes.community.unpin') }}
                        </button>
                    </div>
                    <span role="status" class="sr-only">{{
                        pin
                            ? t('routes.community.position', {
                                  lat: number(pin.lat, { maximumFractionDigits: 6 }),
                                  lon: number(pin.lon, { maximumFractionDigits: 6 }),
                              })
                            : ''
                    }}</span>
                    <input
                        ref="picker"
                        type="file"
                        hidden
                        multiple
                        accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                        :disabled="busy || photos.length === 3"
                        data-testid="route-report-photos"
                        @change="attach"
                    />
                    <button
                        ref="files"
                        type="button"
                        class="btn outline report-files"
                        data-testid="route-report-add-photo"
                        :disabled="busy || photos.length === 3"
                        @click="picker?.click()"
                    >
                        <AppIcon name="file-up" :size="18" />{{ t('routes.community.photo_limit') }}
                    </button>
                    <small>{{ t('routes.community.no_gps') }}</small>
                    <div v-if="photos.length" ref="thumbs" class="report-thumbs">
                        <button
                            v-for="(photo, i) in photos"
                            :key="photo.url"
                            type="button"
                            :disabled="busy"
                            :aria-label="t('routes.community.remove_photo', { number: i + 1 })"
                            @click="remove(photo, $event)"
                        >
                            <img :src="photo.url" alt="" /><AppIcon name="x" :size="18" />
                        </button>
                    </div>
                </div>
            </div>
            <p class="sr-only" role="status" data-testid="route-report-news">{{ news }}</p>
            <div class="report-footer">
                <small>{{ t('routes.community.emergency') }}</small>
                <SaidLine :text="error" role="alert" data-testid="route-report-error" />
                <!-- Never `disabled`, which would drop the focus. While it sends a press does nothing. -->
                <div>
                    <button
                        type="button"
                        class="btn outline"
                        data-testid="route-report-cancel"
                        :aria-disabled="busy || undefined"
                        @click="finish(false)"
                    >
                        {{ t('routes.community.cancel') }}
                    </button>
                    <button
                        type="submit"
                        class="btn primary"
                        data-testid="route-report-submit"
                        :aria-disabled="busy || undefined"
                    >
                        {{ t('routes.community.send') }}
                    </button>
                </div>
            </div>
        </form>
    </AppDialog>
</template>
