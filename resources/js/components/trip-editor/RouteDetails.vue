<script setup lang="ts">
// The same two actions edit either a local GPX journal or the owner's unsaved revision.
import { computed, inject, ref, watchEffect } from 'vue';
import { holdFocus } from '../../focus';
import { accountPlan } from '../../gpx/account-plan';
import type { Editing } from '../../gpx/editing';
import type { Track, Waypoint } from '../../gpx/track';
import PhotoButton from '../../route-photos/PhotoButton.vue';
import { useI18n } from '../../i18n';
import { placeKind } from '../../place-icons';
import type { WalkPlace } from '../../trips/story';
import type { createWalkDraft } from './walk-draft';
import { walkOwner } from './owner';
import { useEditorDraft } from './editor-draft';
import { kinds, waypoint } from './place-changes';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import PlaceIcon from '../PlaceIcon.vue';
import PlaceEditor from './PlaceEditor.vue';
import TripTextFields from './TripTextFields.vue';

const props = defineProps<{ track: Track; editing: Editing; walk?: ReturnType<typeof createWalkDraft> }>();
const owner = inject(walkOwner, null);
const account = inject(accountPlan, null);
const album = computed(() => {
    if (props.walk && owner) return { kind: 'trip' as const, id: owner.uuid, revision: props.walk.revision() };
    const plan = account?.plan.value;
    if (!plan) return;
    return plan.amendment
        ? { kind: 'route' as const, id: plan.amendment.id, revision: plan.amendment.version_id }
        : { kind: 'plan' as const, id: plan.id, revision: plan.revision };
});
function photoRoute() {
    // Public photo edits take effect before the proposed line is reviewed.
    const approved = account?.plan.value?.amendment;
    if (approved)
        return { lines: approved.route.segments.map((line) => line.map(([lon, lat]) => [lon, lat] as const)) };
    const { starts, pointCount, lon, lat, timeMs } = props.track;
    const lines = starts.map((start, i) => {
        const points: [number, number][] = [];
        for (let j = start; j < (starts[i + 1] ?? pointCount); j++) points.push([lon[j]!, lat[j]!]);
        return points;
    });
    return { lines, times: timeMs };
}
const { t } = useI18n();
const { map, placing, busy, docked, addPlace, editPlace } = props.editing;
const picker = ref<InstanceType<typeof PlaceEditor>>();
const writing = ref(false);
const fields = ref<InstanceType<typeof TripTextFields>>();
const name = ref('');
const description = ref('');
// The inspector is mounted for a single open file or walk revision.
const details = useEditorDraft<{ name: string; description: string }>(() => {
    writing.value = false;
    name.value = description.value = '';
});
const error = ref('');
const checking = ref(false);
const pending = computed(() => !!busy.value || checking.value || !!props.walk?.stale.value);
const disabled = computed(() => pending.value || placing.value || props.walk?.pendingCut.value);
// Map taps and the dock share the inspector's pending-cut and stale-revision guards.
watchEffect((cleanup) => {
    if (disabled.value || !map.value || !picker.value) return;
    addPlace.value = picker.value.pick;
    editPlace.value = editMarker;
    cleanup(() => {
        addPlace.value = null;
        editPlace.value = null;
    });
});
// A file can hold thousands of waypoints. Only create rows as the person asks for them.
const shown = ref(50);
const count = computed(() => props.walk?.places.value.length ?? props.track.waypoints.length);
function filePlace(p: Waypoint, index: number): WalkPlace {
    return {
        uuid: String(index),
        lat: p.lat,
        lon: p.lon,
        kind: p.sym || 'other',
        along_m: 0,
        name: p.name,
        note: p.desc,
    };
}
const places = computed(() => props.walk?.places.value ?? props.track.waypoints.slice(0, shown.value).map(filePlace));
function editMarker(index: number) {
    // The map can also show icons beyond the current page of the list.
    const point = props.track.waypoints[index];
    const place = props.walk ? props.walk.places.value[index] : point && filePlace(point, index);
    if (place && !disabled.value && picker.value?.mode === 'closed') picker.value.edit(place);
}
const kind = (p: WalkPlace) => (kinds.includes(p.kind) ? t(`trip.story.${p.kind}`) : p.kind);
const label = (p: WalkPlace) => p.name || kind(p);
/** A place with a name of its own has its kind in the icon, which a screen reader does not see. */
const spoken = (p: WalkPlace) => (p.name ? `${kind(p)}: ${p.name}` : kind(p));
function write() {
    const { fields } = details.edit('details', {
        name: props.track.title ?? '',
        description: props.track.description ?? '',
    });
    name.value = fields.name;
    description.value = fields.description;
    error.value = '';
    writing.value = true;
}
function dismiss() {
    if (pending.value) return;
    details.dismiss({ name: name.value, description: description.value });
    writing.value = false;
}
/** As on the page of the walk (`WalkActions`): the button answers when the name is missing, and keeps the focus. */
function submit() {
    if (!disabled.value && fields.value?.check())
        void holdFocus(document.activeElement, apply(), ['[data-testid="apply-text"]']);
}
async function apply() {
    const title = name.value.trim();
    const text = description.value.trim();
    // The same failure twice is said twice.
    error.value = '';
    if (
        (title === (props.track.title ?? '') && text === (props.track.description ?? '')) ||
        (await props.editing.details(title, text))
    )
        writing.value = false;
    else error.value = t('trip.page.failed_edit');
}
async function put(p: WalkPlace, deleting: boolean) {
    if (pending.value) return false;
    checking.value = true;
    error.value = '';
    try {
        if (props.walk && !deleting) {
            const warning = await props.walk.placeWarning([p]);
            if (warning) {
                error.value = t(warning);
                return false;
            }
        }
        const ok = props.walk ? await props.walk.putPlace(p, deleting) : await putFile(p, deleting);
        if (!ok) error.value = t('trip.page.failed_edit');
        return ok;
    } finally {
        checking.value = false;
    }
}
function putFile(p: WalkPlace, deleting: boolean) {
    // Existing places use their file index. New places are appended even when the list is collapsed.
    const i = p.uuid === '' ? count.value : Number(p.uuid);
    const before = props.track.waypoints[i];
    if (p.uuid !== '' && !before) return false;
    const after = waypoint(p, label(p), before && before.lat === p.lat && before.lon === p.lon ? before.ele : null);
    if (before) {
        // A GPX symbol can be missing or be a free-text alias. Keep it unless a different icon was chosen.
        if (p.kind === placeKind(before.sym)) after.sym = before.sym;
        after.name = p.name?.trim() || null;
    }
    return props.editing.waypoint(i, deleting ? null : after);
}
</script>

<template>
    <div class="route-details">
        <button type="button" class="walk-action" data-testid="write-walk" :disabled="disabled" @click="write">
            <AppIcon name="pencil" :size="17" /> {{ t('trip.page.write') }}
        </button>
        <button
            v-if="!docked"
            type="button"
            class="walk-action"
            data-testid="add-place"
            aria-expanded="false"
            :disabled="!addPlace"
            @click="addPlace?.($event)"
        >
            <AppIcon name="map-pin" :size="17" /> {{ t('trip.page.add') }}
        </button>
        <PhotoButton
            v-if="(account || (walk && owner)) && track.pointCount >= 2 && !disabled"
            editing
            :target="album"
            :title="track.title ?? undefined"
            :route="photoRoute"
            :start="!!account?.photos.value"
            @save="account?.saveForPhotos()"
            :editor="map"
        />
        <details v-if="count" class="route-stops" :open="count <= 3">
            <summary>{{ t('gpx.places.waypoints') }} ({{ count }})</summary>
            <div v-for="p in places" :key="p.uuid" class="route-stop">
                <button
                    class="walk-action"
                    type="button"
                    :data-testid="'manage-' + p.kind"
                    :data-row="p.uuid"
                    :disabled="disabled"
                    @click="picker?.edit(p)"
                >
                    <PlaceIcon :kind="p.kind" />
                    <!-- What is seen is the name. What the button does, and the kind the icon shows, are read before it. -->
                    <span
                        ><span class="sr-only">{{ t('trip.page.place') }} · {{ p.name ? kind(p) + ': ' : '' }}</span
                        >{{ label(p) }}<small>{{ p.note || '+ ' + t('trip.page.note') }}</small></span
                    >
                    <AppIcon name="pencil" :size="15" />
                </button>
                <button
                    type="button"
                    class="square"
                    :data-testid="'show-' + p.kind"
                    :title="t('gpx.places.show')"
                    :aria-label="t('gpx.places.show') + ' · ' + spoken(p)"
                    :disabled="disabled || !map"
                    @click="map?.focusPlace(p, $event)"
                >
                    <AppIcon name="map-pinned" :size="18" />
                </button>
            </div>
            <button v-if="count > shown" type="button" class="walk-action" @click="shown += 50">
                {{ t('trip.page.more') }}
            </button>
        </details>
    </div>
    <AppDialog :open="writing" :title="t('trip.page.write')" @close="dismiss">
        <form class="walk-form" data-testid="walk-text" novalidate @submit.prevent="submit">
            <TripTextFields
                ref="fields"
                v-model:name="name"
                v-model:description="description"
                :required="!!walk"
                :disabled="pending"
            />
            <SaidLine :text="details.conflict.value && t('trip.page.draft_changed')" role="alert" />
            <SaidLine :text="error" role="alert" />
            <div class="walk-buttons">
                <button type="button" class="btn outline" :disabled="pending" @click="writing = false">
                    {{ t('trip.page.cancel') }}
                </button>
                <button type="submit" class="btn primary" data-testid="apply-text" :disabled="pending">
                    {{ t('trip.page.done') }}
                </button>
            </div>
        </form>
    </AppDialog>
    <PlaceEditor
        ref="picker"
        :track="track"
        :map="map"
        :editing="editing"
        :hide-ends="owner?.hideEndsM"
        :limited="!!walk && places.length >= 50"
        :busy="pending"
        :failure="error"
        @reset="error = ''"
        :commit="put"
    />
</template>
