<script setup lang="ts">
// A place is a marker, never a change to the recorded line. Check zones again for every write, including undo.
import { inject, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { Track } from '../../gpx/track';
import { holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import { storyKey, type WalkPlace } from '../../trips/story';
import { insideAnyZone } from '../../record/zones';
import { accountOwner } from '../../record/types';
import { arrive } from './arrive';
import { nearestParking, parking, rest, type Hint } from './hints';
import { walkOwner } from './owner';
import PlaceEditor from './PlaceEditor.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import PlaceIcon from '../PlaceIcon.vue';

const props = defineProps<{ track: Track }>();
const { trip, map, cursor, manage, loadPanel } = inject(storyKey)!;
const owner = inject(walkOwner)!;
const { t, number } = useI18n();
const picker = ref<InstanceType<typeof PlaceEditor>>();
const busy = ref(false);
const error = ref('');
const removed = shallowRef<WalkPlace>();
let gone = false;
manage.value = (p) => picker.value?.edit(p);
function add(event: MouseEvent) {
    // The list is there by the time the first place is, and the keyboard can go on from it.
    void loadPanel();
    picker.value?.pick(event);
}
onBeforeUnmount(() => {
    gone = true;
    manage.value = null;
});

let pending: ReturnType<typeof loadTools> | undefined;
function tools() {
    return (pending ??= loadTools().catch((error) => {
        pending = undefined;
        throw error;
    }));
}
async function loadTools() {
    const [{ idbStore, ownerKey }, { recordCore }] = await Promise.all([
        import('../../record/store'),
        import('../../record/core'),
    ]);
    const [store, core] = await Promise.all([idbStore(), recordCore()]);
    return { store, distance: core.distance, hintKey: ownerKey('walk-hint-' + owner.uuid, accountOwner(owner.id)) };
}
const hint = shallowRef<Hint>();
let tried = false;
async function suggest(candidates: ReturnType<typeof parking>) {
    if (tried || gone || !owner.current() || (trip.value?.places?.length ?? 0) >= 50) return;
    const pause = rest(props.track, trip.value?.pointCount);
    if (!pause && !candidates.length) return;
    tried = true;
    try {
        const { store, distance, hintKey } = await tools();
        if (await store.meta(hintKey)) return;
        const zones = await store.zones();
        if (gone || !owner.current()) return;
        const start = { lat: props.track.lat[0]!, lon: props.track.lon[0]! };
        const park = nearestParking(start, candidates, distance);
        hint.value = [pause, park].find(
            (p) =>
                p &&
                !insideAnyZone(zones, p, distance) &&
                !trip.value?.places?.some((saved) => distance(p, saved) < 40),
        );
    } catch {
        // Hints are optional, including when storage or the local zone list cannot be read.
    }
}
watch(
    map,
    (shown, _, cleanup) => {
        if (tried || props.track.pointCount < 2 || (trip.value?.places?.length ?? 0) >= 50) return;
        if (rest(props.track, trip.value?.pointCount)) {
            void suggest([]);
            return;
        }
        const native = shown?.viewer?.getMap();
        if (!native) return;
        const start = { lat: props.track.lat[0]!, lon: props.track.lon[0]! };
        function look() {
            if (native && !tried) void suggest(parking(native, start));
        }
        if (native.loaded()) look();
        native.on('idle', look);
        cleanup(() => native.off('idle', look));
    },
    { immediate: true },
);
async function dismiss() {
    try {
        const { store, hintKey } = await tools();
        if (owner.current()) await store.putMeta(hintKey, true);
    } catch {
        // Remains dismissed in this visit if device storage is disabled.
    } finally {
        hint.value = undefined;
    }
}
/** The button goes when its work is done. The keyboard goes on from the place (in `TripStory`), or from where one is added. */
async function press(event: Event, work: Promise<unknown>, uuid = '') {
    await holdFocus(event.target, work);
    void arrive(`[data-row="${uuid}"]`, '[data-testid="add-place"]');
}
async function accept(event: Event) {
    const candidate = hint.value;
    if (!candidate || busy.value) return;
    void loadPanel();
    const { kind, lat, lon, minutes } = candidate;
    const uuid = crypto.randomUUID();
    const place = {
        kind,
        lat,
        lon,
        along_m: 0,
        uuid,
        only_for_me: false,
        show_near_ends: false,
        name: minutes ? t('trip.page.rest_place', { minutes: number(minutes) }) : null,
        note: null,
    };
    await press(event, save(place), uuid);
}
function update(p: WalkPlace, deleting: boolean) {
    const base = trip.value!;
    const places = (base.places ?? []).filter((row) => row.uuid !== p.uuid);
    if (!deleting) places.push(p);
    places.sort((a, b) => a.along_m - b.along_m || a.uuid.localeCompare(b.uuid));
    map.value?.setPlaces(
        places.map((row) => ({
            lat: row.lat,
            lon: row.lon,
            ele: null,
            name: row.name || t(`trip.story.${row.kind}`),
            sym: row.kind,
            desc: row.note,
        })),
    );
    trip.value = { ...base, places };
}
async function save(place: WalkPlace, action: 'keep' | 'delete' | 'undo' = 'keep') {
    if (busy.value || !owner.current()) return false;
    error.value = '';
    const { lat, lon } = place;
    const { kind, name, note, uuid, only_for_me, show_near_ends } = place;
    const deleting = action === 'delete';
    busy.value = true;
    try {
        if (!deleting) {
            try {
                const { store, distance } = await tools();
                if (insideAnyZone(await store.zones(), { lat, lon }, distance)) {
                    error.value = t('trip.page.zone');
                    return false;
                }
            } catch {
                error.value = t('trip.page.zone_error');
                return false;
            }
        }
        if (gone || !owner.current()) return false;
        const data = deleting
            ? undefined
            : {
                  kind,
                  name: name ?? '',
                  note: note ?? '',
                  lat,
                  lon,
                  only_for_me: !!only_for_me,
                  show_near_ends: !only_for_me && !!show_near_ends,
              };
        const reply = await owner.api.review(deleting ? 'DELETE' : 'PUT', owner.uuid, `/places/${uuid}`, data);
        if (gone || !owner.current()) return false;
        if (reply.status !== (deleting ? 204 : 200)) {
            error.value = t(
                reply.status === 422 &&
                    !trip.value?.places?.some((p) => p.uuid === uuid) &&
                    (trip.value?.places?.length ?? 0) >= 50
                    ? 'trip.page.limit'
                    : 'trip.page.failed_edit',
            );
            return false;
        }
        update(deleting ? place : (reply.body!.place as WalkPlace), deleting);
        if (!deleting && hint.value && (await tools()).distance(hint.value, { lat, lon }) < 40) await dismiss();
        removed.value = deleting ? place : undefined;
        if (!deleting) owner.done();
        return true;
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <button
        class="walk-action"
        type="button"
        data-testid="add-place"
        aria-expanded="false"
        :disabled="!map || busy || picker?.mode === 'position'"
        @click="add"
    >
        <AppIcon name="map-pin" :size="18" />{{ t('trip.page.add') }}
    </button>
    <div v-if="hint && !removed && picker?.mode === 'closed'" class="walk-hint comes" data-testid="walk-hint">
        <span>{{
            hint.minutes ? t('trip.page.rest', { minutes: number(hint.minutes) }) : t('trip.page.parking_near')
        }}</span>
        <button class="walk-action" data-testid="accept-hint" type="button" :disabled="busy" @click="accept">
            <PlaceIcon :kind="hint.kind" />{{
                hint.kind === 'parking' ? t('trip.page.add_parking') : t('trip.page.add_rest')
            }}
        </button>
        <button
            class="walk-action"
            data-testid="dismiss-hint"
            type="button"
            :aria-label="t('trip.page.dismiss')"
            :disabled="busy"
            @click="press($event, dismiss())"
        >
            <AppIcon name="x" :size="16" />
        </button>
    </div>
    <!-- The editor says that the place is removed, and puts the keyboard on the button. -->
    <div v-if="removed" class="walk-buttons comes">
        <span>{{ t('trip.page.removed') }}</span>
        <button
            type="button"
            class="btn outline"
            data-testid="undo-place"
            :disabled="busy"
            @click="press($event, save(removed, 'undo'), removed.uuid)"
        >
            {{ t('trip.page.undo') }}
        </button>
    </div>
    <SaidLine :text="picker?.mode === 'closed' && error" role="alert" />
    <PlaceEditor
        ref="picker"
        :track="track"
        :map="map"
        :distance="cursor.distance.value"
        :hide-ends="owner.hideEndsM"
        :limited="(trip?.places?.length ?? 0) >= 50"
        :busy="busy"
        :failure="error"
        @reset="error = ''"
        :commit="(p, deleting) => save(p, deleting ? 'delete' : 'keep')"
    />
</template>
