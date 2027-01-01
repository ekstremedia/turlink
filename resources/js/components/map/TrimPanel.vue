<script setup vapor lang="ts">
// "Trim turen" in the review (`map-trim`): the trimmer over the server's track of the trip, the cut drawn on the map, and Save,
// which says what goes and that it cannot be undone before it asks the server (`record/trim-save.ts`). Cancel and Escape cut
// nothing and put the review back. A save that is not answered may or may not have cut: the panel says so and offers only
// Cancel and "Try again", which reads the server's track and finds out.
//
// It comes on demand with everything it uses (`TrimHost.vue`), and takes the review's place only once it has the track.
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { giveFocus, holdFocus } from '../../focus';
import { installTrimLayers, type TrimLayers } from '../../map/trim-layers';
import type { MapView } from '../../map/view';
import { settled } from '../../motion';
import type { Controller } from '../../record/controller';
import { cutSeqs, followServer, isCut, readTrack, saveCut, type ServerTrack } from '../../record/trim-save';
import TrimStrip from '../TrimStrip.vue';
import AppDialog from '../ui/AppDialog.vue';
import SaidLine from '../ui/SaidLine.vue';
import { focusTestId, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView; uuid: string }>();
const { t } = useI18n();

const track = shallowRef<ServerTrack | null>(null);
const from = ref<number | null>(null);
const to = ref<number | null>(null);
const asking = ref(false);
const busy = ref(false);
/** What the last Save came to, when it did not cut. */
const problem = ref<'refused' | 'unknown' | null>(null);
/** Counts the tries after a lost answer: a new one that fails is said again, in a line of its own. */
const tries = ref(0);
const root = useTemplateRef<HTMLElement>('root');
// `measured` is what the core counted; without it the cut cannot be said, so it cannot be saved.
const strip = useTemplateRef<{ measured: unknown; losses: Array<{ name: string; lost: string }> }>('strip');
/** What each cut end loses, in the strip's words, and whether this browser keeps the recording: for the question before. */
const losses = ref<Array<{ name: string; lost: string }>>([]);
const recordedHere = ref(false);

let layers: TrimLayers | null = null;
let gone = false;
const SAVE = '[data-testid="map-trim-save"]';
const AGAIN = '[data-testid="map-trim-retry"]';
/** The `seq` numbers of the cut that was last asked for. */
let sent: ReturnType<typeof cutSeqs> | null = null;

/** Puts the cut on the map, with the whole track in view; with no map there is only the strip. */
function draw(read: ServerTrack) {
    layers?.destroy();
    layers = null;
    const map = props.view.trimMap();
    if (!map) return;
    layers = installTrimLayers(map, read.fixes, { room: () => props.view.room() });
    layers.set(from.value, to.value);
    props.view.fit([read.fixes.map((fix): [number, number] => [fix.lon, fix.lat])]);
}
watch([from, to], () => {
    if (problem.value === 'refused') problem.value = null;
    layers?.set(from.value, to.value);
});

function leave() {
    props.ctl.trips.setTrimming();
    focusTestId(`map-trip-menu-${props.uuid}`);
}

/** After a cut with no answer: the list of trips tells this device whether it was made, and the review is read again. */
async function lookAgain() {
    await props.ctl.refreshServerTrips().catch(() => {});
    await props.ctl.trimming.changed(props.uuid);
}

onMounted(async () => {
    const deps = props.ctl.trimming;
    const read = await readTrack(deps, props.uuid).catch(() => null);
    if (gone) return;
    if (!read) {
        props.ui.say(t('map.trips.trim_failed'));
        return leave();
    }
    // A cut made elsewhere reaches this device's copy before another is made on top of it.
    if (await followServer(deps, props.uuid, read.summary).catch(() => false)) await deps.changed(props.uuid);
    if (gone) return;
    track.value = read;
    props.ctl.trips.setTrimming('shown');
    // The card has given up its numbers, and the strip has its height, before the room for the line is measured.
    await nextTick();
    await settled(document.querySelector('.map-review .map-stats'));
    await nextTick();
    await nextTick();
    if (gone) return;
    draw(read);
    // The first of the controls, which also says what has opened: "New start", and where that is.
    focusTestId(read.fixes.length > 1 ? 'trim-handle-from' : 'map-trim-cancel');
});
/** The cut is off the map as soon as the trimmer is left, and the panel eases out after it. */
function left() {
    if (gone) return;
    gone = true;
    layers?.destroy();
    // Left with no answer to a cut.
    if (problem.value === 'unknown') void lookAgain();
}
watch(
    () => !!props.ctl.trips.state.review?.trimming,
    (now) => now || left(),
);
onBeforeUnmount(left);

function ask() {
    losses.value = strip.value?.losses ?? [];
    recordedHere.value = !!props.ctl.trips.state.review?.trip?.onDevice;
    asking.value = true;
}

/** The trip is cut on the server: the review reads it again and comes back. */
async function cutDone() {
    problem.value = null;
    props.ui.say(t('trim.saved'));
    await props.ctl.trimming.changed(props.uuid);
    if (!gone) leave();
}

async function save() {
    const read = track.value;
    if (!read) return;
    asking.value = false;
    busy.value = true;
    problem.value = null;
    sent = cutSeqs(read, from.value, to.value);
    props.ctl.trips.setTrimming('saving');
    // What fails before the request (the device's store) has cut nothing.
    const outcome = await saveCut(props.ctl.trimming, props.uuid, read, from.value, to.value).catch(
        () => 'refused' as const,
    );
    if (outcome === 'saved') return cutDone();
    if (outcome === 'unknown') {
        props.ctl.trips.forgetRead(props.uuid);
        // Left while the server was asked.
        if (gone) void lookAgain();
    }
    if (gone) return props.ui.say(t(outcome === 'unknown' ? 'trim.unknown' : 'trim.refused'));
    props.ctl.trips.setTrimming('shown');
    problem.value = outcome;
    busy.value = false;
    // Save was off when the question gave it the focus back.
    await nextTick();
    giveFocus([AGAIN, SAVE]);
}

/** After a lost answer: the server's track says whether the cut was made. */
async function retry() {
    const deps = props.ctl.trimming;
    if (!sent) return;
    busy.value = true;
    const read = await readTrack(deps, props.uuid).catch(() => null);
    if (gone) return;
    if (!read) {
        busy.value = false;
        tries.value++;
        return;
    }
    await followServer(deps, props.uuid, read.summary).catch(() => false);
    if (isCut(sent, read.seq)) return cutDone();
    if (gone) return;
    // Not cut: the person may save again.
    problem.value = 'refused';
    busy.value = false;
}
</script>

<template>
    <div v-if="track" ref="root" class="map-trim comes" data-testid="map-trim">
        <TrimStrip
            ref="strip"
            v-model:from="from"
            v-model:to="to"
            :fixes="track.fixes"
            :suggest="ctl.trips.state.review?.suggest"
        />
        <SaidLine
            :key="tries"
            :text="problem && (problem === 'unknown' ? t('trim.unknown') : t('trim.refused'))"
            class="trim-failed"
            role="alert"
            data-testid="map-trim-problem"
            :data-state="problem"
        />
        <div class="map-controls">
            <button type="button" class="btn outline" data-testid="map-trim-cancel" :disabled="busy" @click="leave">
                {{ t('trim.cancel') }}
            </button>
            <button
                v-if="problem === 'unknown'"
                type="button"
                class="btn primary"
                data-testid="map-trim-retry"
                :disabled="busy"
                @click="holdFocus($event.target, retry(), [SAVE])"
            >
                {{ t('trim.retry') }}
            </button>
            <button
                v-else
                type="button"
                class="btn primary"
                data-testid="map-trim-save"
                :disabled="busy || (from === null && to === null) || !strip?.measured"
                @click="ask"
            >
                {{ t('trim.save') }}
            </button>
        </div>
        <AppDialog :open="asking" :title="t('trim.confirm_title')" @close="asking = false">
            <div class="map-dialog" data-testid="map-trim-confirm">
                <p v-for="one in losses" :key="one.name"><strong>{{ one.name }}.</strong> {{ one.lost }}</p>
                <p>{{ t('trim.confirm') }}</p>
                <p v-if="recordedHere" data-testid="map-trim-kept-here">{{ t('trim.kept_here') }}</p>
                <button type="button" class="btn danger" data-testid="map-trim-confirm-yes" @click="save">
                    {{ t('trim.confirm_yes') }}
                </button>
            </div>
        </AppDialog>
    </div>
</template>
