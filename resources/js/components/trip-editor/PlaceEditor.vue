<script setup lang="ts">
// Click or use the crosshair to place a marker in either editor. Only walks offer sharing and hidden-end controls.
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
import type { Focusable } from '../../focus';
import type { Editing } from '../../gpx/editing';
import { nearestPoint, type Track } from '../../gpx/track';
import { useI18n } from '../../i18n';
import type { TripMap } from '../../map/trip-map';
import { useLeaving } from '../../motion';
import { placeKind } from '../../place-icons';
import type { Metres } from '../../record/types';
import type { WalkPlace } from '../../trips/story';
import PlaceIcon from '../PlaceIcon.vue';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import PlacePicker from './PlacePicker.vue';
import { arrive } from './arrive';
import { useMapPopover } from './map-popover';
import { useEditorDraft } from './editor-draft';
import { edgeDistance, kinds } from './place-changes';
import '../../../css/walk-editor.css';

const props = defineProps<{
    track: Track;
    map: TripMap | null;
    editing?: Editing;
    distance?: number | null;
    hideEnds?: number;
    limited?: boolean;
    busy: boolean;
    failure: string;
    commit: (p: WalkPlace, deleting: boolean) => Promise<boolean>;
}>();
const emit = defineEmits<{ reset: [] }>();
const { t } = useI18n();
const mode = ref<'closed' | 'pick' | 'position' | 'edit' | 'preview'>('closed');
const anchor = shallowRef<HTMLElement | null>(null);
const iconAnchor = shallowRef<HTMLElement | null>(null);
const error = ref('');
const problem = computed(() => error.value || props.failure);
const draft = ref<WalkPlace>();
const near = ref(false);
const bar = useTemplateRef<HTMLElement>('bar');
const preview = useTemplateRef<HTMLElement>('preview');
const showPreview = useMapPopover(() => mode.value === 'preview');
const places = useEditorDraft<WalkPlace>(() => {
    release();
    mode.value = 'closed';
    draft.value = undefined;
    iconAnchor.value = null;
});
/** The form stays, with what it shows, until its dialog has eased out. */
const { shown: formShown } = useLeaving(() => mode.value === 'edit', useTemplateRef<HTMLElement>('form'));
/** The bar stays, with the place it was about, until it has eased out. */
const { shown: placing, leaving: placed } = useLeaving(() => mode.value === 'position' && draft.value, bar);
const openBar = useMapPopover(() => !!placing.value);
let barGone: (() => void) | undefined;
watch(placing, (there) => there || barGone?.(), { flush: 'post' });
// The bar floats over the page. What gets the focus behind it stops above it, however high its words make it, and the end of a
// page that scrolls has room to come up over it.
watch(
    () => placing.value && !placed.value && bar.value,
    (element, _, cleanup) => {
        if (!element || typeof ResizeObserver === 'undefined') return;
        const page = document.documentElement;
        const scrolls = page.scrollHeight > page.clientHeight;
        const size = new ResizeObserver(() => {
            // In the panel of a wide screen it covers nothing.
            const covered = getComputedStyle(element).position === 'fixed' ? element.offsetHeight + 24 + 'px' : '';
            page.style.scrollPaddingBottom = covered;
            document.body.style.paddingBottom = scrolls ? covered : '';
            // It grows with the words about a hidden end, also over what has the focus already.
            const now = document.activeElement;
            if (covered && now?.matches(':focus-visible:not(canvas)') && !element.contains(now))
                now.scrollIntoView({ block: 'nearest' });
        });
        size.observe(element);
        cleanup(() => {
            size.disconnect();
            page.style.scrollPaddingBottom = document.body.style.paddingBottom = '';
        });
    },
    { flush: 'post' },
);
const saving = ref(false);
const locked = computed(() => props.busy || saving.value);
const label = (kind: string) => (kinds.includes(kind) ? t(`trip.story.${kind}`) : kind);
let metres: Metres | undefined;
/** The place as it was, or nothing for one that is being added. */
let original: WalkPlace | undefined;
const id = useId();
/** What was done, for the map and the list show it where a screen reader does not look. In the editor its own line says it. */
const said = ref('');
function say(text: string) {
    if (props.editing) return props.editing.say(text);
    said.value = '';
    void nextTick(() => (said.value = text));
}
/**
 * The button that was pressed goes away with the bar or the form, and the keyboard goes on from the first of `places` that is
 * there, or else from the list or from where a place is added (`arrive`).
 */
async function goOn(places: () => Focusable[]) {
    await nextTick();
    // On a wide screen the bar has the place of the list until it has eased out.
    if (placing.value) await new Promise<void>((gone) => (barGone = gone));
    await arrive(...places(), '.route-stops summary', () => anchor.value, '[data-testid=add-place]');
}
/** The row of `p` in the list. A file's places are known by their number there, and a new one is the last. */
const row = (p: WalkPlace) => `[data-row="${p.uuid || props.track.waypoints.length - 1}"]`;
const canvasOf = () => document.querySelector<HTMLElement>('.map-host[data-placing] canvas');

function release() {
    if (mode.value !== 'position' && mode.value !== 'preview') return;
    if (mode.value === 'position') {
        canvasOf()?.removeAttribute('aria-describedby');
        props.map?.place(null);
    }
    if (props.editing) props.editing.placing.value = false;
}
/** Whether the place would be saved as it already is. A name that was typed and taken away again is no name. */
function same(a: WalkPlace, b: WalkPlace) {
    const text = (value: string | null | undefined) => value?.trim() || null;
    return (
        a.lat === b.lat &&
        a.lon === b.lon &&
        a.kind === b.kind &&
        text(a.name) === text(b.name) &&
        text(a.note) === text(b.note) &&
        !!a.only_for_me === !!b.only_for_me &&
        !!a.show_near_ends === !!b.show_near_ends
    );
}
async function save(p: WalkPlace, deleting = false, picked?: { lat: number; lon: number }) {
    if (locked.value) return;
    const at = picked ?? (mode.value === 'position' ? props.map?.centre() : p);
    error.value = '';
    if (!at) {
        // The same failure twice is said twice.
        await nextTick();
        error.value = t('trip.page.failed_edit');
        return;
    }
    saving.value = true;
    let unchanged = false;
    try {
        // A sharing exception for the crosshair must never follow a click at a different location.
        const place = {
            ...p,
            lat: at.lat,
            lon: at.lon,
            show_near_ends: !picked && !p.only_for_me && !!p.show_near_ends,
        };
        if (picked) place.edge_m = edgeDistance(props.track, picked, metres);
        // Nothing to save is no fault. It closes, as a press on "Cancel" does.
        unchanged = !deleting && !!original && same(original, place);
        if (unchanged) return;
        if (!(await props.commit(place, deleting))) return;
        const moved = original && (original.lat !== place.lat || original.lon !== place.lon);
        if (deleting) say(t('trip.page.removed'));
        else if (!original) say(t('trip.page.place_added'));
        else say(moved ? t('trip.page.place_moved') : t('trip.page.place_changed'));
        release();
        mode.value = 'closed';
        void goOn(() => [deleting ? '[data-testid=undo-place]' : row(place)]);
    } finally {
        saving.value = false;
        if (unchanged) cancel();
    }
}

function pick(event: MouseEvent) {
    if (locked.value || mode.value !== 'closed') return;
    error.value = '';
    emit('reset');
    anchor.value = event.currentTarget as HTMLElement;
    original = undefined;
    mode.value = 'pick';
}
// A GPX point has no stable id. Its index may change after deleting an earlier point.
// If identical points are added or removed, never guess which one owned a draft.
function placeKey(p: WalkPlace) {
    if (props.hideEnds !== undefined) return p.uuid;
    const points = props.track.waypoints;
    const index = Number(p.uuid);
    const point = points[index];
    if (!point) return p.uuid;
    let copies = 0;
    let ordinal = 0;
    for (let i = 0; i < points.length; i++) {
        const item = points[i]!;
        if (
            item.lat !== point.lat ||
            item.lon !== point.lon ||
            item.ele !== point.ele ||
            item.name !== point.name ||
            item.sym !== point.sym ||
            item.desc !== point.desc
        )
            continue;
        if (i < index) ordinal++;
        copies++;
    }
    return JSON.stringify([point, copies, ordinal]);
}
function edit(p: WalkPlace) {
    if (locked.value || mode.value === 'preview') return;
    // The walk page keeps its list accessible while a new marker is being placed.
    release();
    iconAnchor.value = null;
    const { fields, previous } = places.edit(placeKey(p), p);
    // A sharing exception was given for the old position only.
    if (previous && (previous.lat !== p.lat || previous.lon !== p.lon)) fields.show_near_ends = p.show_near_ends;
    draft.value = fields;
    original = p;
    near.value = (p.edge_m ?? Infinity) < (props.hideEnds ?? 0);
    error.value = '';
    emit('reset');
    mode.value = 'edit';
}
function changeIcon(kind: string) {
    if (!draft.value) return;
    draft.value.kind = kind;
    iconAnchor.value?.focus({ preventScroll: true });
    iconAnchor.value = null;
}
/** Looking at a stop must never apply a draft or arm the map to move the marker. */
async function show(event: MouseEvent) {
    if (locked.value || !draft.value || !props.map?.focusPlace(draft.value, event)) return;
    if (!places.changed(draft.value)) return cancel();
    mode.value = 'preview';
    if (props.editing) props.editing.placing.value = true;
    await nextTick();
    const panel = preview.value;
    if (!panel) return;
    if (props.editing?.mapOnly.value || document.querySelector(':fullscreen, .kart3d-fullscreen-fallback'))
        showPreview(panel);
    panel.querySelector('button')?.focus({ preventScroll: true });
}
function resume() {
    release();
    mode.value = 'edit';
}
defineExpose({ pick, edit, mode });
function dismiss() {
    if (locked.value || !draft.value) return;
    if (places.changed(draft.value)) places.dismiss(draft.value);
    cancel();
}
function cancel() {
    if (locked.value) return;
    const placing = mode.value === 'position';
    release();
    error.value = '';
    emit('reset');
    mode.value = 'closed';
    if (placing) void goOn(() => (original ? [row(original)] : [() => anchor.value]));
}
function moved() {
    const at = props.map?.centre();
    const edge = at && edgeDistance(props.track, at, metres);
    if (edge == null) return;
    if (draft.value) draft.value.edge_m = edge;
    near.value = edge < (props.hideEnds ?? 0);
    if (!near.value && draft.value) draft.value.show_near_ends = false;
}
async function position(kind: string, old?: WalkPlace) {
    const line = props.track;
    let i =
        kind === 'parking'
            ? 0
            : kind === 'view' && line.highestPoint !== null
              ? line.highestPoint
              : nearestPoint(line, props.distance ?? 0);
    const centre = props.map?.centre();
    if (!line.pointCount && !centre) return;
    if (!old && props.editing?.selected.value != null) i = props.editing.selected.value;
    draft.value = old
        ? { ...old, show_near_ends: false }
        : {
              kind,
              uuid: props.hideEnds === undefined ? '' : crypto.randomUUID(),
              name: null,
              note: null,
              lat: line.lat[i] ?? centre!.lat,
              lon: line.lon[i] ?? centre!.lon,
              along_m: line.distance[i] ?? 0,
              only_for_me: false,
              show_near_ends: false,
          };
    const pickPoint = (at: { lat: number; lon: number }) => {
        if (mode.value === 'position' && draft.value) void save(draft.value, false, at);
    };
    if (!props.map?.place(draft.value, moved, pickPoint, !!props.editing && !old)) {
        error.value = t('trip.page.failed_edit');
        return;
    }
    error.value = '';
    emit('reset');
    mode.value = 'position';
    if (props.editing) props.editing.placing.value = true;
    near.value = false;
    await nextTick();
    const canvas = canvasOf();
    // Like the picker, the controls need the top layer when only the map is visible.
    if (bar.value && (props.editing?.mapOnly.value || canvas?.closest(':fullscreen, .kart3d-fullscreen-fallback')))
        openBar(bar.value);
    canvas?.scrollIntoView({ block: 'center', behavior: 'instant' });
    // Read with the focus: what is being placed, and how.
    canvas?.setAttribute('aria-describedby', `${id}-kind ${id}-how`);
    canvas?.focus({ preventScroll: true });
    if (props.hideEnds === undefined) return;
    try {
        const { recordCore } = await import('../../record/core');
        metres = (await recordCore()).distance;
        moved();
    } catch {
        error.value = t('trip.page.zone_error');
    }
}
function key(e: KeyboardEvent) {
    // On the map itself Enter puts the place under the cross, as the button does.
    if (e.key === 'Enter' && !e.repeat && mode.value === 'position' && draft.value && e.target === canvasOf()) {
        e.preventDefault();
        void save(draft.value);
        return;
    }
    if (e.key !== 'Escape' || (mode.value !== 'position' && mode.value !== 'preview')) return;
    e.preventDefault();
    if (mode.value === 'preview') resume();
    else cancel();
}
window.addEventListener('keydown', key);
onBeforeUnmount(() => {
    window.removeEventListener('keydown', key);
    release();
});
</script>
<template>
    <PlacePicker
        :anchor="mode === 'pick' ? anchor : null"
        :limited="limited"
        :problem="problem"
        @choose="position"
        @close="cancel"
    />
    <div
        v-if="placing"
        ref="bar"
        class="walk-placing comes"
        role="group"
        :aria-labelledby="`${id}-kind`"
        :inert="placed"
        data-testid="placing-place"
    >
        <strong :id="`${id}-kind`">{{ label(placing.kind) }}</strong>
        <span :id="`${id}-how`">{{ t('trip.page.placing') }}</span>
        <div role="status" class="empty:absolute">
            <small v-if="near && !placing.only_for_me && !placing.show_near_ends"
                >{{ t('trip.page.hidden') }} ({{ hideEnds }} m)</small
            >
        </div>
        <label v-if="near && !placing.only_for_me"
            ><input
                type="checkbox"
                :checked="placing.show_near_ends"
                @change="placing.show_near_ends = ($event.target as HTMLInputElement).checked"
            />{{ t('trip.page.exception') }}</label
        >
        <SaidLine :text="problem" role="alert" />
        <div class="walk-buttons">
            <button type="button" class="btn outline" :disabled="locked" @click="cancel">
                {{ t('trip.page.cancel') }}
            </button>
            <button
                type="button"
                class="btn primary"
                data-testid="place-done"
                :disabled="locked"
                @click="save(placing)"
            >
                {{ t('trip.page.done') }}
            </button>
        </div>
    </div>
    <p role="status" class="sr-only" data-testid="place-said">{{ said }}</p>
    <div v-if="mode === 'preview'" ref="preview" class="walk-placing comes">
        <button type="button" class="btn outline" data-testid="resume-place" @click="resume">
            <AppIcon name="pencil" :size="17" />{{ t('gpx.places.resume') }}
        </button>
    </div>
    <AppDialog :open="mode === 'edit'" :title="t('trip.page.place')" @close="dismiss">
        <form
            v-if="draft && formShown"
            ref="form"
            class="walk-form"
            data-testid="place-form"
            @submit.prevent="save(draft)"
        >
            <div class="walk-place-tools">
                <button
                    type="button"
                    class="btn outline walk-icon"
                    data-testid="edit-place-icon"
                    :disabled="locked"
                    :aria-expanded="!!iconAnchor"
                    @click="iconAnchor = $event.currentTarget as HTMLElement"
                >
                    <PlaceIcon :kind="draft.kind" badge />
                    {{ t('trip.page.icon') }} · {{ label(placeKind(draft.kind)) }}
                    <AppIcon name="chevron-down" :size="18" />
                </button>
                <button
                    type="button"
                    class="btn outline"
                    data-testid="show-place"
                    :disabled="locked || !map"
                    @click="show"
                >
                    <AppIcon name="map-pinned" :size="18" />{{ t('gpx.places.show') }}
                </button>
            </div>
            <PlacePicker
                :anchor="iconAnchor"
                :selected="placeKind(draft.kind)"
                @choose="changeIcon"
                @close="iconAnchor = null"
            />
            <label
                >{{ t('trip.page.label')
                }}<input
                    maxlength="120"
                    :value="draft.name"
                    :placeholder="label(draft.kind)"
                    @input="draft.name = ($event.target as HTMLInputElement).value"
            /></label>
            <label
                >{{ t('trip.page.note')
                }}<textarea
                    maxlength="500"
                    rows="3"
                    :value="draft.note ?? ''"
                    @input="draft.note = ($event.target as HTMLTextAreaElement).value"
                ></textarea>
            </label>
            <label v-if="hideEnds !== undefined" class="walk-check"
                ><input
                    type="checkbox"
                    :checked="draft.only_for_me"
                    @change="draft.only_for_me = ($event.target as HTMLInputElement).checked"
                />{{ t('trip.page.private') }}</label
            >
            <label class="walk-check" v-if="near && !draft.only_for_me"
                ><input
                    type="checkbox"
                    :checked="draft.show_near_ends"
                    @change="draft.show_near_ends = ($event.target as HTMLInputElement).checked"
                />{{ t('trip.page.exception') }}</label
            >
            <SaidLine :text="places.conflict.value && t('trip.page.draft_changed')" role="alert" />
            <SaidLine :text="problem" role="alert" />
            <div class="walk-buttons">
                <button
                    type="button"
                    class="btn danger"
                    data-testid="remove-place"
                    :disabled="busy"
                    @click="save(draft, true)"
                >
                    {{ t('trip.page.remove') }}
                </button>
                <button
                    type="button"
                    class="btn outline"
                    data-testid="move-place"
                    :disabled="busy"
                    @click="position(draft.kind, draft)"
                >
                    {{ t('trip.page.move') }}
                </button>
                <button type="submit" class="btn primary" data-testid="update-place" :disabled="busy">
                    {{ t('trip.page.done') }}
                </button>
            </div>
        </form>
    </AppDialog>
</template>
