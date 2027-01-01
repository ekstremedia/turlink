<script setup lang="ts">
// Opened on demand from either editor. The local path never calls an account endpoint.
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { router } from '@inertiajs/vue3';
import { holdFocus } from '../focus';
import { accountPlan } from '../gpx/account-plan';
import { offerPlan } from '../gpx/plan-copy';
import type { ServerTrack } from '../trips/server-trip';
import { download, exportFileName } from '../gpx/export';
import { canPrint, lineSvg, mapPng, visibleLine } from '../gpx/picture';
import type { Track } from '../gpx/track';
import type { TripMap } from '../map/trip-map';
import { useI18n } from '../i18n';
import { storyKey } from '../trips/story';
import { walkOwner } from './trip-editor/owner';
import '../../css/route-files.css';
import SaidLine from './ui/SaidLine.vue';

const props = defineProps<{ track: Track; name: string; map?: TripMap | null; original?: ArrayBuffer }>();
const owner = inject(walkOwner, null);
const account = inject(accountPlan, null);
const story = inject(storyKey, null);
const { t, number, path } = useI18n();
const recorded = ref(false);
const available = ref(!!props.original);
const showEnds = ref(false);
const caption = ref(false);
const hide = owner?.hideEndsM ?? 200;
const working = ref(!!owner);
const error = ref('');
/** The file that was made last, for the browser shows a download where a screen reader does not look. */
const done = ref('');
const corrected = shallowRef<ServerTrack>();
const map = computed(() => (props.map ?? story?.map.value)?.viewer.getMap());
const original = shallowRef(props.original);
let active = true;
onBeforeUnmount(() => (active = false));
const current = () => active && (!owner || owner.current());
const privateStops = new Set(story?.trip.value?.places?.filter((p) => p.only_for_me).map((p) => `${p.lat},${p.lon}`));
async function getWalk(before: boolean) {
    if (!owner || !current()) return;
    const reply = await owner.api.review('GET', owner.uuid, before ? '/corrections?original=1' : '/corrections');
    const { parseServerTrip } = await import('../trips/server-trip');
    const answer = parseServerTrip(reply.body);
    if (!current() || !answer || reply.status !== 200) throw new Error('unavailable');
    if (!before) available.value = reply.body?.undo === true;
    return answer.track;
}
onMounted(async () => {
    if (!owner) return;
    try {
        corrected.value = await getWalk(false);
    } catch {
        error.value = t('gpx.picture.failed');
    } finally {
        working.value = false;
    }
});

/** Pass a fresh file in memory, never a reference to the owner's editable walk. */
async function plan() {
    if (!owner || !corrected.value || working.value || !current()) return;
    working.value = true;
    error.value = '';
    const failed = () => {
        working.value = false;
        error.value = t('gpx.picture.failed');
    };
    try {
        const { planFromWalk } = await import('../trips/server-trip');
        if (!current()) return;
        const bytes = planFromWalk(props.name, corrected.value);
        const release = offerPlan(new File([bytes], exportFileName(props.name), { type: formats.gpx }), owner.current);
        const cancel = () => {
            release();
            failed();
        };
        router.visit(path('/rediger-kart') + '#plan', {
            onCancel: cancel,
            onError: cancel,
            onSuccess: (page) => {
                if (page.component !== 'Gpx') cancel();
            },
        });
    } catch {
        failed();
    }
}

const formats = { gpx: 'application/gpx+xml', geojson: 'application/geo+json', png: 'image/png', svg: 'image/svg+xml' };
async function write(format: keyof typeof formats) {
    if (working.value || !current()) return;
    working.value = true;
    error.value = done.value = '';
    try {
        let bytes = recorded.value ? original.value : undefined;
        if (owner && !bytes) {
            const line = recorded.value ? await getWalk(true) : corrected.value;
            const { gpxFromTrack } = await import('../trips/server-trip');
            if (!line || !current()) throw new Error('unavailable');
            bytes = gpxFromTrack(props.name, line, story?.trip.value?.places);
            if (recorded.value) original.value = bytes;
        }
        if ((owner || recorded.value) && !bytes) throw new Error('missing file');
        const name =
            exportFileName(props.name).replace(/\.gpx$/, '') + (recorded.value ? '-original' : '') + '.' + format;
        let output: BlobPart;
        if (format === 'gpx') {
            if (!bytes) throw new Error('missing file');
            output = bytes;
        } else {
            let track = props.track;
            if (bytes) {
                const [{ keptCore, readGpx }, { coreUrl }] = await Promise.all([
                    import('../gpx/core'),
                    import('../gpx/core-url'),
                ]);
                const parsed = await readGpx(await keptCore(coreUrl), bytes);
                if (!parsed.ok) throw new Error('unsupported');
                track = parsed.track;
            }
            if (format === 'geojson') output = (await import('../gpx/geojson')).geojson(track);
            else {
                const { recordCore } = await import('../record/core');
                const visible = visibleLine(
                    track,
                    showEnds.value ? 0 : hide,
                    (await recordCore()).distance,
                    privateStops,
                );
                if (!visible) {
                    error.value = t('gpx.picture.short');
                    return;
                }
                const source = account?.plan.value?.route.credit;
                const credit = source ? (await import('../route-library/credit')).creditLine(source) : '';
                const name = caption.value
                    ? `${track.title || props.name} · ${number(visible.distance / 1000, { maximumFractionDigits: 2 })} km`
                    : '';
                const label = [name, credit].filter(Boolean).join(' · ');
                if (!current()) return;
                if (format === 'svg') output = lineSvg(track, visible, label);
                else {
                    if (!map.value || !canPrint(map.value)) {
                        error.value = t('gpx.picture.no_map');
                        return;
                    }
                    output = await mapPng(map.value, track, visible, label);
                }
            }
        }
        if (!current()) return;
        download(output, name, formats[format]);
        done.value = t('gpx.picture.done', { file: name });
    } catch {
        error.value = t('gpx.picture.failed');
    } finally {
        working.value = false;
    }
}
</script>
<template>
    <div class="route-files" data-testid="route-files" :aria-busy="working">
        <div v-if="available" class="route-formats">
            <button
                class="btn outline"
                type="button"
                :disabled="working"
                :aria-pressed="!recorded"
                @click="recorded = false"
            >
                {{ t('gpx.picture.current') }}
            </button>
            <button
                class="btn outline"
                data-export="recorded"
                type="button"
                :disabled="working"
                :aria-pressed="recorded"
                @click="recorded = true"
            >
                {{ t('gpx.picture.recorded') }}
            </button>
        </div>
        <div v-if="owner || recorded" class="route-formats">
            <button
                class="btn outline"
                type="button"
                :disabled="working"
                data-export="walk-gpx"
                @click="holdFocus($event.target, write('gpx'))"
            >
                GPX
            </button>
            <button
                class="btn outline"
                type="button"
                :disabled="working"
                data-export="walk-json"
                @click="holdFocus($event.target, write('geojson'))"
            >
                GeoJSON
            </button>
        </div>
        <span v-if="owner || recorded" class="muted-line fine">{{ t('gpx.picture.full') }}</span>
        <div class="route-formats">
            <button
                class="btn outline"
                type="button"
                :disabled="working || !canPrint(map)"
                data-export="png"
                @click="holdFocus($event.target, write('png'))"
            >
                <strong>PNG</strong>{{ t('gpx.picture.map') }}
            </button>
            <button
                class="btn outline"
                type="button"
                :disabled="working"
                data-export="svg"
                @click="holdFocus($event.target, write('svg'))"
            >
                <strong>SVG</strong>{{ t('gpx.picture.line') }}
            </button>
        </div>
        <span v-if="!canPrint(map)" class="muted-line fine">{{ t('gpx.picture.no_map') }}</span>
        <label v-if="hide"
            ><input
                type="checkbox"
                :checked="showEnds"
                @change="showEnds = ($event.target as HTMLInputElement).checked"
                :disabled="working"
                data-export="ends"
            />{{ t('gpx.picture.ends', { m: hide }) }}</label
        >
        <label
            ><input
                type="checkbox"
                :checked="caption"
                @change="caption = ($event.target as HTMLInputElement).checked"
                :disabled="working"
                data-export="caption"
            />{{ t('gpx.picture.caption') }}</label
        >
        <template v-if="owner && !recorded">
            <button
                class="btn outline"
                data-export="plan"
                type="button"
                :disabled="working || !corrected"
                @click="holdFocus($event.target, plan())"
            >
                {{ t('trip.page.plan') }}
            </button>
            <span class="muted-line fine">{{ t('trip.page.plan_copy') }}</span>
        </template>
        <p role="status" class="muted-line announcement" data-export="done">{{ done }}</p>
        <SaidLine :text="error" role="alert" />
    </div>
</template>
