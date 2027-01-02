<script setup lang="ts">
// The private snapshot stays local until the final confirmation. A route is already as its maker wants it, and all of it is
// selected. Only a walk recorded in TurLink starts with its ends hidden. Revisions begin at the previous public cut.
import { creditLine } from './credit';
import { computed, nextTick, reactive, ref, useTemplateRef, watch } from 'vue';
import { focusFirst, giveFocus, holdFocus } from '../focus';
import { useI18n } from '../i18n';
import { useLeavingRows } from '../motion-places';
import { DESCRIPTION_LENGTH, oneLine, photoWords } from '../route-photos/words';
import { profilePaths } from '../record/profile';
import { distanceKmText, profileSamples } from '../record/format';
import type { RecordCore } from '../record/core';
import AppIcon from '../components/ui/AppIcon.vue';
import SaidLine from '../components/ui/SaidLine.vue';
import PlaceIcon from '../components/PlaceIcon.vue';
import AmendmentItem from './AmendmentItem.vue';
import PlanField from './PlanField.vue';
import PreviewMap from './PreviewMap.vue';
import WalkDate from './WalkDate.vue';
import { amendmentSummary, changedLine, changedPlaces, historyLines } from './revision-diff';
import { initialCut, measure, publicationLine, tooLong, type Place, type Source, type RouteData } from './route';

const props = defineProps<{
    photos?: import('../route-photos/client').Photo[];
    source: Source;
    core: RecordCore;
    tilesUrl: string;
    busy: boolean;
    zoneWarning?: boolean;
    terms: string;
}>();
const emit = defineEmits<{
    draft: [fields: SubmissionDraft];
    submit: [route: RouteData, fields: Record<string, unknown>];
    back: [];
    navigate: [];
    confirmZone: [];
}>();
const i18n = useI18n();
const { t, number, date } = i18n;
const { route, trip, plan, version, recording, amendment } = props.source;
const previous = amendment?.route ?? version?.route;
const line = publicationLine(route.segments, props.core.distance);
const segment = ref(-1);
const part = computed(() => line.parts.find((p) => p.index === segment.value));
const offset = computed(() => part.value?.offset ?? 0);
const points = computed(() => (part.value ? route.segments[part.value.index]! : line.points));
const along = computed(() => (part.value ? measure(points.value, props.core.distance) : line.along));
/** How much of a recorded walk's ends its owner hides. */
const hide = previous ? undefined : props.source.hide;
const margins = computed(() =>
    hide === undefined
        ? ([0, points.value.length - 1] as const)
        : initialCut(part.value ? along.value : line.recorded, hide),
);
const first = ref(0);
const last = ref(0);
const maxPlaces = 50;
/** The server takes a line with a length, and no more points than this. */
const publishable = (metres: number, count: number) => metres > 0 && count <= 100_000;
const accepted = ref(false);
const walked = ref(false);
const stages = ['choose', 'details', 'sharing', 'confirm'] as const;
const lastStep = stages.length - 1;
// The cut comes first only when there is something to choose: private ends, parts to join or a line that cannot be
// published as it is. Otherwise the scissors beside the map lead there.
const choosing = hide !== undefined || line.gaps.length > 0 || !publishable(line.along.at(-1) ?? 0, line.points.length);
const startPage = !previous && choosing ? 0 : 1;
const page = ref(startPage);
const steps = stages.map((stage, index) => ({ stage, index })).slice(startPage);
const body = ref<HTMLElement>();
const activity = ref(previous?.activity ?? 'walking');
const grade = ref(previous?.grade ?? 'easy');
/** Empty until somebody chooses. Until then it follows the line. */
const chosenFinish = ref(previous?.finish ?? '');
const finish = computed({
    get: () => chosenFinish.value || (canLoop.value && length.value > 100 ? 'loop' : 'one_way'),
    set: (value) => (chosenFinish.value = value),
});
const months = ref(previous?.months.slice() ?? []);
const suitable = ref(previous?.suitable.slice() ?? []);
const access = ref(previous?.access ?? '');
const title = ref(route.title.slice(0, 120));
const description = ref(route.description);
const author = ref(previous ? !!previous.author : true);
const licence = ref(previous?.licence ?? 'CC-BY-4.0');
const licenceUrl = computed(() =>
    licence.value === 'CC0'
        ? 'https://creativecommons.org/publicdomain/zero/1.0/'
        : 'https://creativecommons.org/licenses/by/4.0/',
);
const changes = ref(amendment ? '' : (previous?.changes ?? ''));
const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Oslo' });
const today = calendar.format(new Date());
const start = new Date(props.source.startedAtMs ?? NaN);
const recorded = Number.isFinite(start.getTime()) ? calendar.format(start) : '';
const suggestedDay = !previous && recorded >= '1900-01-01' && recorded <= today ? recorded : '';
// A recorded walk may focus the calendar, but only its owner chooses a public date. A file says its own.
const fileDay = hide === undefined ? suggestedDay : '';
const walkedOn = ref(previous?.walked_on ?? previous?.month ?? fileDay);
const monthOnly = computed(() => walkedOn.value.length === 7);
const minutes = ref<number | '' | undefined>(
    version?.route.duration_s ? Math.round(version.route.duration_s / 60) : undefined,
);
const step = ref<HTMLElement>();
const joins = computed(() => (part.value ? [] : line.gaps.filter((i) => i > first.value && i <= last.value)));
const map = ref<InstanceType<typeof PreviewMap>>();
const joined = ref(false);
const confirmedJoins = ref(false);
const inspected = ref(-1);
function inspectGap() {
    inspected.value = (inspected.value + 1) % joins.value.length;
    map.value?.focusGap(joins.value[inspected.value]!);
}
const longest = computed(() => joins.value.reduce((max, i) => Math.max(max, line.along[i]! - line.along[i - 1]!), 0));
// The editor owns deletions. The sharing step offers only additions and edits, indexed in the draft.
const edits = new Map<number, Place | undefined>();
if (amendment) {
    for (const { before, after } of changedPlaces(amendment.route.places, route.places)) {
        if (after) edits.set(after.index, before?.place);
    }
}
const choices = computed(() => {
    const a = offset.value + first.value;
    const b = offset.value + last.value;
    const start = line.recorded[a]!;
    const end = line.recorded[b]!;
    // At a break either side can have the same recorded distance. Drop ambiguous notes at a cut.
    const tiedStart = a > 0 && start - line.recorded[a - 1]! <= 0.01;
    const tiedEnd = b + 1 < line.recorded.length && line.recorded[b + 1]! - end <= 0.01;
    return route.places
        .map((place, i) => ({ place, i }))
        .filter(({ i }) => {
            if (amendment) return edits.has(i);
            if (!recording) return true;
            const at = recording.along[i]!;
            return (
                (tiedStart ? at > start + 0.01 : at >= start - 0.01) && (tiedEnd ? at < end - 0.01 : at <= end + 0.01)
            );
        });
});
resetTrim();
/** As many as the route has room for, in the order of the file. */
function everyPlace() {
    const valid = choices.value.filter(({ place }) => !tooLong(place));
    if (!amendment) return valid.slice(0, maxPlaces).map(({ i }) => i);
    // Reserve the published places first, even when an addition precedes them in the file.
    const added = choices.value.filter(({ i }) => !edits.get(i));
    const room = maxPlaces - (route.places.length - added.length);
    return [...valid.filter(({ i }) => edits.get(i)), ...valid.filter(({ i }) => !edits.get(i)).slice(0, room)].map(
        ({ i }) => i,
    );
}
const selected = ref(hide === undefined ? everyPlace() : []);
const allSelected = computed(() => selected.value.length >= everyPlace().length);
const selectedPhotos = ref<string[]>([]);
/** What the walker wrote here about a photo, by its id. The album keeps its own words. */
const photoTexts = ref<Record<string, string>>({});
// Only fields, never the source line, preview or permission to override a hidden-zone warning.
// Restore them together before installing the watchers that reset choices on the next edit.
const fields = reactive({
    page,
    segment,
    first,
    last,
    selected,
    selectedPhotos,
    photoTexts,
    joined,
    confirmedJoins,
    activity,
    grade,
    finish: chosenFinish,
    months,
    suitable,
    access,
    title,
    description,
    author,
    licence,
    changes,
    walkedOn,
    minutes,
    walked,
    accepted,
});
/** The library keeps the fields while the dialog and its map are unmounted. */
export type SubmissionDraft = typeof fields;
emit('draft', fields);
watch(segment, resetTrim);
watch([first, last, segment], () => {
    joined.value = false;
    confirmedJoins.value = false;
    inspected.value = -1;
    selectedPhotos.value = [];
});
// Widening a cut should never silently select a previously excluded note again.
watch(choices, (allowed) => {
    selected.value = selected.value.filter((i) => allowed.some((option) => option.i === i));
});
const places = computed(() => {
    if (!amendment) return choices.value.filter(({ i }) => selected.value.includes(i)).map(({ place }) => place);
    // The server replaces the full snapshot. Skipping an edit restores the published place.
    return route.places.flatMap((place, i) => {
        if (!edits.has(i) || selected.value.includes(i)) return [place];
        const original = edits.get(i);
        return original ? [original] : [];
    });
});
const placeCount = computed(() =>
    t(amendment ? 'community.editor.places_total' : 'community.editor.place_count', { count: places.value.length }),
);
// Keep the 100,000-point comparison independent of typing a title or note.
const cut = computed(() => points.value.slice(first.value, last.value + 1));
// Checking a place must not measure an entire track again.
const linePhotos = computed(() => {
    const photos = props.photos?.filter((photo) => !photo.place_id);
    if (!photos?.length) return [];
    const lines = [cut.value.map(([x, y]): [number, number] => [x, y])];
    return photos.filter((photo) => photo.method && (props.core.distanceToLine(lines, photo) ?? Infinity) <= 1);
});
const availablePhotos = computed(() => {
    if (page.value !== 2 && !selectedPhotos.value.length) return [];
    if (!recording) return linePhotos.value;
    // A marker can be off the line. The album and the walk are separate reads, so check the pin too.
    const attached = props.photos?.filter((photo) =>
        selected.value.some((i) => recording.placeIds[i] === photo.place_id && isFrom(photo, route.places[i]!)),
    );
    return [...linePhotos.value, ...(attached ?? [])];
});
type Photo = import('../route-photos/client').Photo;
function isFrom({ place_kind, lon, lat }: Photo, place: Place) {
    return place.kind === place_kind && place.lon === lon && place.lat === lat;
}
const placeName = (place: Place) => place.name || t(`trip.story.${place.kind}`);
/** What will be said of a photo in public: what was written here, or else the words it has in the album. */
const wordsOf = ({ id, description }: Photo) => photoTexts.value[id] ?? description ?? '';
const photoSrc = ({ id }: Photo) => `/account/route-photos/${id}/thumbnail`;
/** The photos that go along, each with its number among those offered. */
const chosenPhotos = computed(() =>
    availablePhotos.value
        .map((photo, i) => ({ photo, number: i + 1 }))
        .filter(({ photo }) => selectedPhotos.value.includes(photo.id)),
);
const textRows = useLeavingRows(
    () => chosenPhotos.value,
    ({ photo }) => photo.id,
    useTemplateRef<HTMLElement>('texts'),
);
function photoName(photo: Photo, number: number) {
    const place = route.places.find((place) => isFrom(photo, place));
    return photoWords(t, { description: wordsOf(photo) }, number, availablePhotos.value.length, [
        place && placeName(place),
    ]);
}
// The fresh album may no longer offer a photo chosen before closing, even on the confirmation step.
watch(
    availablePhotos,
    (photos) => {
        const valid = selectedPhotos.value.filter((id) => photos.some((p) => p.id === id));
        if (valid.length !== selectedPhotos.value.length) {
            selectedPhotos.value = valid;
            accepted.value = false;
        }
    },
    { immediate: true },
);
const lineChanged = computed(() => !!amendment && !!changedLine(amendment.route.segments[0]!, cut.value));
const submission = computed<RouteData>(() => ({
    source: route.source,
    title: title.value.trim(),
    description: description.value.trim(),
    segments: [cut.value],
    places: places.value,
}));
const details = computed(() => ({
    activity: activity.value,
    grade: grade.value,
    finish: finish.value,
    months: months.value,
    suitable: suitable.value,
    access: access.value.trim(),
}));
const summary = computed(() =>
    amendment
        ? amendmentSummary(amendment.route, { ...submission.value, ...details.value }, lineChanged.value, i18n)
        : { items: [], targets: [], placesOnly: false },
);
const note = computed(() => changes.value.trim());
const history = computed(() => historyLines(summary.value.items, note.value, i18n));
const inspectingPlace = ref(false);
async function showPlace(place: Place) {
    inspectingPlace.value = true;
    // On phones the preview is collapsed until someone selects a change.
    await nextTick();
    map.value?.showPlace(place);
}
const preview = computed(() => {
    const heights = points.value.slice(first.value, last.value + 1).map((p) => p[2]);
    const times = recording
        ? [recording.times.slice(offset.value + first.value, offset.value + last.value + 1)]
        : undefined;
    const smoothed = props.core.smoothHeights([heights], times)?.[0] ?? heights;
    const profile = smoothed.filter((v): v is number => v !== null);
    const returning = finish.value === 'return_same_way';
    // A new version that goes the same way keeps its ascent, as on the server: it was measured with the times of a
    // recording, and those are not in it.
    const unchanged = previous && finish.value === previous.finish && !changedLine(previous.segments[0]!, cut.value);
    const kept = unchanged ? previous.ascent_m : undefined;
    const ascent = kept === undefined ? props.core.ascent([heights], times, returning) : kept;
    return {
        ascent: ascent === null ? null : Math.round(ascent),
        paths:
            profile.length > 1
                ? profilePaths(profileSamples(returning ? profile.concat([...profile].reverse()) : profile))
                : null,
    };
});
const longLeg = computed(() => {
    const a = along.value;
    for (let i = first.value + 1; i <= last.value; i++) if (a[i]! - a[i - 1]! > 500) return true;
    return false;
});
const canLoop = computed(() => {
    const [lon, lat] = points.value[first.value]!;
    const [endLon, endLat] = points.value[last.value]!;
    return props.core.distance({ lon, lat }, { lon: endLon, lat: endLat }) <= 50;
});
/** The browser shows what was typed for the minutes, but cannot read it as a number. */
const unreadable = ref(false);
/** What is wrong with the details. Jumping ahead must check them as well, when their step is not drawn. */
const faults = computed(() => ({
    title: !title.value.trim() && t('community.editor.title_missing'),
    description: description.value.trim().length > 4000 && t('community.editor.description_long'),
    finish: finish.value === 'loop' && !canLoop.value,
    minutes:
        (unreadable.value ||
            (typeof minutes.value === 'number' &&
                (!Number.isInteger(minutes.value) || minutes.value < 1 || minutes.value > 525600))) &&
        t('community.editor.time_whole'),
    changes: !amendment && !!route.credit && !note.value && t('community.editor.changes_missing'),
}));
const faulty = computed(() => Object.values(faults.value).some(Boolean));
/** Nothing is called wrong before somebody has tried to go on. */
const tried = ref(false);
const shownFaults = computed(() => (tried.value ? faults.value : undefined));
const extra = ref<HTMLDetailsElement>();
/** Says under each field what is wrong with it, and goes to the first. */
async function mend() {
    // Away first: the same refusal twice is said twice.
    tried.value = false;
    await nextTick();
    tried.value = true;
    await nextTick();
    const { minutes, changes, ...before } = faults.value;
    // The additional details replace the other fields while they are open.
    if (extra.value) extra.value.open = !!minutes && !Object.values(before).some(Boolean);
    focusFirst(['.route-form [aria-invalid="true"]']);
}
const routeProblem = computed(() => !publishable(length.value, last.value - first.value + 1));
const ready = computed(
    () =>
        !routeProblem.value &&
        (page.value < lastStep ||
            (!faulty.value &&
                accepted.value &&
                (summary.value.placesOnly || walked.value) &&
                (!joins.value.length || joined.value))),
);
const length = computed(() => along.value[last.value]! - along.value[first.value]!);
const distance = (m: number) => (m < 1000 ? number(Math.round(m)) + ' m' : distanceKmText(m, number));
const monthLabel = (n: number) => date(new Date(2024, n - 1, 1), { month: 'short' });
const outside = computed(() => first.value !== 0 || last.value !== points.value.length - 1);
const activities = ['walking', 'skiing', 'cycling', 'paddling', 'riding', 'snowshoeing', 'climbing', 'other'];
const grades = ['easy', 'medium', 'demanding', 'expert'];
const finishes = ['one_way', 'loop', 'return_same_way'];
const options = ['children', 'stroller', 'wheelchair'];
function clampHandle(event: Event, start: boolean) {
    const handle = event.target as HTMLInputElement;
    if (start) first.value = Math.min(last.value - 1, handle.valueAsNumber);
    else last.value = Math.max(first.value + 1, handle.valueAsNumber);
    handle.valueAsNumber = start ? first.value : last.value;
}
/** Where the focus goes when the button that changed both ends gives way to its opposite, or to none. */
const TRIMMED = ['.route-caption .publish-reset', '[data-testid="publish-start"]'];
function resetTrim() {
    [first.value, last.value] = margins.value;
}
function go(to: number) {
    if (props.busy || to === page.value) return;
    if (to < 0) return emit('back');
    emit('navigate');
    const stopped = to > 1 && faulty.value && !routeProblem.value;
    if (to > 0 && routeProblem.value) to = 0;
    else if (stopped) to = 1;
    if (inspectingPlace.value || (to !== 0 && page.value === 0)) {
        inspectingPlace.value = false;
        map.value?.fit();
        inspected.value = -1;
    }
    page.value = to;
    accepted.value = walked.value = false;
    if (stopped) return void mend();
    unreadable.value = false;
    void nextTick(() => {
        body.value?.scrollTo?.(0, 0);
        step.value?.focus({ preventScroll: true });
    });
}
const warning = ref<HTMLElement>();
watch(
    () => props.zoneWarning,
    (show) => {
        // Back to the step the question came from. Sent anyway, the next view takes the focus.
        if (!show) return void (props.busy || nextTick(() => giveFocus([() => step.value])));
        void nextTick(() => {
            body.value?.scrollTo?.(0, 0);
            warning.value?.focus({ preventScroll: true });
            map.value?.fit();
        });
    },
);
function submit() {
    if (props.zoneWarning || !ready.value || props.busy || places.value.length > maxPlaces) return;
    // This button explicitly offers to join. A jump via the stepper asks on Confirm instead.
    if (page.value === 0 && joins.value.length) confirmedJoins.value = joined.value = true;
    if (page.value < lastStep) return go(page.value + 1);
    const start = offset.value;
    emit('submit', submission.value, {
        ...details.value,
        // Community edits credit the editor separately. The original walker's identity, date and time stay server-owned.
        show_author: amendment ? true : author.value,
        ...(amendment
            ? { revision: amendment.revision }
            : {
                  ...(monthOnly.value ? { month: walkedOn.value } : { walked_on: walkedOn.value || null }),
                  duration_s: minutes.value ? minutes.value * 60 : null,
              }),
        licence: licence.value,
        changes: amendment ? [history.value.lines.join('\n'), note.value].filter(Boolean).join('\n\n') : note.value,
        terms: props.terms,
        accepted: accepted.value,
        walked: !summary.value.placesOnly && walked.value,
        locale: i18n.locale,
        // With the words as they were shown, so that nothing else can be published, whatever the album says by now.
        ...(selectedPhotos.value.length
            ? {
                  photo_ids: selectedPhotos.value,
                  photo_descriptions: Object.fromEntries(
                      chosenPhotos.value.map(({ photo }) => [photo.id, oneLine(wordsOf(photo)) || null]),
                  ),
              }
            : {}),
        ...plan,
        ...trip,
        ...(trip && joins.value.length ? { join_gaps: true } : {}),
        ...(version ? { revision: version.revision } : {}),
        ...(trip || version ? { from_index: start + first.value, to_index: start + last.value } : {}),
    });
}
</script>
<template>
    <!-- `novalidate`: the form says itself what is wrong, in the page's language and under the field. -->
    <form class="route-form" novalidate @submit.prevent="submit" data-testid="submit-route">
        <ol class="publish-steps">
            <li
                v-for="({ stage, index }, numberIndex) of steps"
                :key="stage"
                :class="{ current: page === index, complete: page > index }"
            >
                <button
                    type="button"
                    :data-testid="'publish-step-' + index"
                    :disabled="busy"
                    :aria-current="page === index ? 'step' : undefined"
                    @click="go(index)"
                >
                    <span
                        ><AppIcon v-if="page > index" name="check" :size="15" /><template v-else>{{
                            numberIndex + 1
                        }}</template></span
                    >
                    <b>{{ t(`community.editor.${stage}`) }}</b>
                    <small v-if="page > index" class="sr-only">{{ t('community.editor.done') }}</small>
                </button>
            </li>
        </ol>
        <div class="publish-content" ref="body">
            <div class="publish-preview" :class="{ 'inspecting-place': inspectingPlace }">
                <PreviewMap
                    ref="map"
                    :key="segment"
                    :points="points"
                    :joins="joins"
                    :first="first"
                    :last="last"
                    :places="places"
                    :tiles-url="tilesUrl"
                    :label="t('community.editor.preview')"
                />
                <div class="route-caption">
                    <strong>{{ distance(length * (finish === 'return_same_way' ? 2 : 1)) }}</strong>
                    <button
                        v-if="startPage && page === 1"
                        type="button"
                        class="publish-reset"
                        data-testid="optional-trim"
                        :disabled="busy"
                        @click="go(0)"
                    >
                        <AppIcon name="scissors" :size="17" />{{ t('community.editor.trim') }}
                    </button>
                    <template v-if="page === 0">
                        <button
                            v-if="outside"
                            data-testid="publish-whole"
                            class="publish-reset"
                            type="button"
                            @click="
                                holdFocus($event.target, nextTick(), TRIMMED);
                                first = 0;
                                last = points.length - 1;
                            "
                        >
                            {{ t('community.editor.whole') }}
                        </button>
                        <button
                            v-else-if="margins[0] || margins[1] < points.length - 1"
                            class="publish-reset"
                            type="button"
                            @click="
                                holdFocus($event.target, nextTick(), TRIMMED);
                                resetTrim();
                            "
                        >
                            {{ t('community.editor.restore_trim') }}
                        </button>
                    </template>
                    <span v-if="page !== 0 || places.length">{{ placeCount }}</span>
                </div>
                <details v-if="preview.paths" class="plan-height">
                    <summary>
                        {{ t('gpx.graph.elevation.heading') }}
                        <span v-if="preview.ascent !== null">
                            · {{ t('gpx.totals.ascent') }} {{ number(preview.ascent) }} m</span
                        >
                    </summary>
                    <svg viewBox="0 0 300 100" aria-hidden="true" preserveAspectRatio="none">
                        <path :d="preview.paths.area" fill="currentColor" opacity=".14" />
                        <path
                            :d="preview.paths.line"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            vector-effect="non-scaling-stroke"
                        />
                    </svg>
                </details>
                <p v-else class="muted-line">{{ t('community.editor.no_height') }}</p>

                <p v-if="route.credit" class="muted-line">
                    {{ t('community.editor.based') }} {{ creditLine(route.credit) }}
                </p>
            </div>
            <fieldset
                class="route-fields comes from-right"
                :key="page"
                :data-step="page"
                :data-warning="zoneWarning || undefined"
                :disabled="busy"
            >
                <h3 tabindex="-1" ref="step" class="sr-only">{{ t(`community.editor.${stages[page]}`) }}</h3>
                <div v-if="amendment && (page === 1 || (page === lastStep && !zoneWarning))" class="publish-summary">
                    <strong>{{ t('community.editor.amend_auto') }}</strong>
                    <ul data-testid="amendment-summary">
                        <li v-for="(item, i) in history.lines" :key="i">
                            <details v-if="history.remaining.length && i === history.lines.length - 1">
                                <summary class="min-h-11 cursor-pointer py-3 text-accent">{{ item }}</summary>
                                <ul data-testid="amendment-remaining">
                                    <li v-for="(extra, index) in history.remaining" :key="index">
                                        <AmendmentItem
                                            :text="extra"
                                            :place="summary.targets[i + index]"
                                            @show="showPlace"
                                        />
                                    </li>
                                </ul>
                            </details>
                            <AmendmentItem v-else :text="item" :place="summary.targets[i]" @show="showPlace" />
                        </li>
                    </ul>
                    <p v-if="page === lastStep && note">{{ note }}</p>
                </div>
                <template v-if="page === 0">
                    <p class="publish-audience">
                        <AppIcon name="map-pinned" :size="20" />{{
                            amendment
                                ? t('community.editor.amend_audience', { revision: amendment.revision })
                                : t('community.editor.audience')
                        }}
                    </p>
                    <label v-if="line.gaps.length && line.parts.length" class="publish-label"
                        >{{ t('community.editor.segment') }}
                        <select v-model="segment" data-testid="route-segment">
                            <option :value="-1">
                                {{ t('community.editor.every_part', { count: line.gaps.length + 1 }) }}
                            </option>
                            <option v-for="s in line.parts" :key="s.index" :value="s.index">
                                {{ t('community.editor.part', { n: s.index + 1, distance: distance(s.metres) }) }}
                            </option>
                        </select>
                    </label>
                    <div v-if="joins.length" class="publish-joins" data-testid="publish-joins">
                        <strong>{{
                            t('community.editor.gaps', { count: joins.length, distance: distance(longest) })
                        }}</strong>
                        <p>{{ t('community.editor.bridges') }}</p>
                        <button data-testid="inspect-gap" type="button" class="publish-reset" @click="inspectGap">
                            <AppIcon name="scan" :size="17" />
                            {{
                                t('community.editor.inspect_gap', {
                                    n: ((inspected + 1) % joins.length) + 1,
                                    count: joins.length,
                                })
                            }}
                        </button>
                    </div>
                    <SaidLine :text="longLeg && t('community.editor.long_leg')" role="status" class="plan-warning" />
                    <SaidLine
                        :text="routeProblem && t('community.editor.invalid_line')"
                        role="status"
                        class="plan-warning"
                    />
                    <div class="publish-trim">
                        <label>
                            <span
                                >{{ t('community.editor.start') }} <strong>{{ distance(along[first]!) }}</strong></span
                            >
                            <input
                                type="range"
                                :value="first"
                                min="0"
                                :max="points.length - 1"
                                :aria-valuetext="distance(along[first]!)"
                                data-testid="publish-start"
                                @input="clampHandle($event, true)"
                            />
                        </label>
                        <label>
                            <span>{{ t('community.editor.end') }} <strong>{{ distance(along[last]!) }}</strong></span>
                            <input
                                type="range"
                                :value="last"
                                min="0"
                                :max="points.length - 1"
                                :aria-valuetext="distance(along[last]!)"
                                data-testid="publish-end"
                                @input="clampHandle($event, false)"
                            />
                        </label>
                        <p class="muted-line">{{ t('community.editor.preview_help') }}</p>
                    </div>
                </template>
                <template v-else-if="page === 1">
                    <SaidLine
                        :text="!previous && !!startPage && longLeg && t('community.editor.long_leg')"
                        role="status"
                        class="plan-warning"
                    />
                    <PlanField
                        v-slot="{ tied }"
                        required
                        :label="t('community.editor.title')"
                        :fault="shownFaults?.title"
                    >
                        <input v-bind="tied" v-model="title" maxlength="120" data-testid="submission-title" />
                    </PlanField>
                    <WalkDate
                        v-if="!amendment"
                        v-model="walkedOn"
                        :today="today"
                        :suggested-day="suggestedDay"
                        :from-file="!!fileDay && walkedOn === fileDay"
                    />
                    <label v-else
                        >{{ t('community.editor.amend_changes') }}
                        <textarea v-model="changes" data-testid="amendment-changes" maxlength="650" rows="2" />
                    </label>
                    <PlanField
                        v-slot="{ tied }"
                        :label="t('community.editor.description')"
                        :fault="shownFaults?.description"
                    >
                        <textarea
                            v-bind="tied"
                            v-model="description"
                            maxlength="4000"
                            rows="2"
                            data-testid="submission-description"
                        />
                    </PlanField>
                    <div class="publish-classification">
                        <label
                            >{{ t('community.editor.activity')
                            }}<select v-model="activity">
                                <option v-for="a in activities" :key="a" :value="a">
                                    {{ t(`community.editor.activity.${a}`) }}
                                </option>
                            </select></label
                        >
                        <label
                            >{{ t('community.editor.grade')
                            }}<select v-model="grade">
                                <option v-for="g in grades" :key="g" :value="g">
                                    {{ t(`community.editor.grade.${g}`) }}
                                </option>
                            </select></label
                        >
                        <label
                            >{{ t('community.editor.finish')
                            }}<select
                                v-model="finish"
                                :aria-invalid="faults.finish ? 'true' : undefined"
                                :aria-describedby="canLoop ? undefined : 'loop-note'"
                            >
                                <option v-for="f in finishes" :key="f" :value="f" :disabled="f === 'loop' && !canLoop">
                                    {{ t(`community.editor.finish.${f}`) }}
                                </option>
                            </select></label
                        >
                    </div>
                    <p v-if="!canLoop" id="loop-note" :class="faults.finish ? 'field-error' : 'muted-line'">
                        {{ t('community.editor.loop_gap') }}
                    </p>
                    <p v-if="finish === 'return_same_way'" class="muted-line">
                        {{ t('community.editor.return_help') }}
                    </p>
                    <details ref="extra" class="publish-extra">
                        <summary>
                            {{ amendment ? t('community.editor.amend_extra') : t('community.editor.extra') }}
                        </summary>
                        <div class="route-fields">
                            <fieldset>
                                <legend>{{ t('community.editor.months') }}</legend>
                                <div class="plan-months">
                                    <label v-for="n in 12" :key="n"
                                        ><input type="checkbox" v-model="months" :value="n" />{{ monthLabel(n) }}</label
                                    >
                                </div>
                            </fieldset>
                            <div
                                class="publish-suitable"
                                role="group"
                                :aria-label="t('community.editor.amend_suitable')"
                            >
                                <label class="plan-check" v-for="s in options" :key="s"
                                    ><input type="checkbox" v-model="suitable" :value="s" />{{
                                        t(`community.editor.suitable.${s}`)
                                    }}</label
                                >
                            </div>
                            <label
                                >{{ t('community.editor.access')
                                }}<textarea v-model="access" maxlength="1000" rows="3" />
                            </label>
                            <PlanField
                                v-if="!amendment"
                                v-slot="{ tied }"
                                :label="t('community.editor.time')"
                                :fault="shownFaults?.minutes"
                            >
                                <input
                                    v-bind="tied"
                                    v-model.number="minutes"
                                    type="number"
                                    min="1"
                                    max="525600"
                                    step="1"
                                    data-testid="submission-minutes"
                                    @input="unreadable = ($event.target as HTMLInputElement).validity.badInput"
                                />
                            </PlanField>
                        </div>
                    </details>
                    <PlanField
                        v-if="!amendment && route.credit"
                        v-slot="{ tied }"
                        required
                        :label="t('community.editor.changes')"
                        :fault="shownFaults?.changes"
                    >
                        <textarea
                            v-bind="tied"
                            v-model="changes"
                            maxlength="1000"
                            rows="2"
                            data-testid="submission-changes"
                        />
                    </PlanField>
                </template>
                <template v-else-if="page === 2">
                    <div>
                        <p v-if="amendment" class="muted-line">
                            {{
                                t('community.editor.amend_credit', {
                                    author: amendment.route.author ?? t('community.editor.anonymous_label'),
                                })
                            }}
                        </p>
                        <label v-else class="plan-check"
                            ><input
                                type="checkbox"
                                v-model="author"
                                data-testid="route-author"
                                aria-describedby="author-info"
                                @change="accepted = false"
                            />{{ t('community.editor.author') }}</label
                        >
                        <p v-if="!amendment" id="author-info" class="muted-line">
                            {{ t(author ? 'community.editor.copy_rights' : 'community.editor.anonymous') }}
                        </p>
                        <label v-if="!amendment"
                            >{{ t('community.editor.licence')
                            }}<select
                                v-model="licence"
                                @change="accepted = false"
                                :disabled="!!route.credit && route.credit.licence !== 'CC0'"
                            >
                                <option>CC-BY-4.0</option>
                                <option value="CC0">CC0</option>
                            </select></label
                        >
                        <p class="muted-line">
                            <a data-testid="licence" :href="licenceUrl" target="_blank" rel="noopener noreferrer">{{
                                licence
                            }}</a>
                            {{ licence === 'CC0' ? t('community.editor.cc0') : t('community.editor.by') }}
                        </p>
                    </div>
                    <template v-if="amendment ? choices.length : route.places.length">
                        <div class="publish-places-head">
                            <h4>{{ t(amendment ? 'community.editor.amend_places' : 'community.editor.places') }}</h4>
                            <span role="status" data-testid="places-chosen">{{
                                t('community.editor.places_chosen', { count: selected.length, total: choices.length })
                            }}</span>
                            <button
                                v-if="choices.length > 1 && everyPlace().length"
                                type="button"
                                class="publish-reset"
                                data-testid="places-all"
                                @click="selected = allSelected ? [] : everyPlace()"
                            >
                                {{ t(allSelected ? 'community.editor.places_none' : 'community.editor.places_all') }}
                            </button>
                        </div>
                        <p v-if="amendment" class="muted-line">
                            {{ t('community.editor.amend_places_note') }}
                            <template v-if="route.places.length > maxPlaces">{{
                                t('community.editor.amend_limit')
                            }}</template>
                        </p>
                        <p v-else class="muted-line">
                            {{ t(recording ? 'community.editor.walk_places' : 'community.editor.places_note') }}
                            <template v-if="!previous && hide === undefined && choices.length > maxPlaces">{{
                                t('community.editor.places_omitted')
                            }}</template>
                        </p>
                        <p v-if="!choices.length">{{ t('community.editor.no_places') }}</p>
                        <ul class="plan-places" v-if="choices.length">
                            <li v-for="{ place: p, i } in choices" :key="i">
                                <label class="plan-check">
                                    <input
                                        type="checkbox"
                                        v-model="selected"
                                        :value="i"
                                        :disabled="
                                            tooLong(p) ||
                                            (places.length >= maxPlaces && !edits.get(i) && !selected.includes(i))
                                        "
                                    />
                                    <PlaceIcon :kind="p.kind" badge />
                                    <span
                                        ><span v-if="p.name" class="sr-only">{{ t(`trip.story.${p.kind}`) }}: </span
                                        >{{ placeName(p)
                                        }}<small v-if="tooLong(p)" class="plan-warning">{{
                                            t('community.editor.long_place')
                                        }}</small><small v-else-if="p.note">{{ p.note }}</small></span
                                    >
                                </label>
                                <button
                                    type="button"
                                    data-testid="show-place"
                                    :aria-label="placeName(p) + ' ' + t('community.editor.amend_zoom')"
                                    :title="t('community.editor.amend_zoom')"
                                    @click="showPlace(p)"
                                >
                                    <AppIcon name="map-pinned" :size="18" />
                                </button>
                            </li>
                        </ul>
                    </template>
                    <fieldset v-if="availablePhotos.length" class="publication-photos">
                        <legend>{{ t('community.photos.include') }}</legend>
                        <p>{{ t('community.photos.confirm_note') }}</p>
                        <div>
                            <label v-for="(photo, i) in availablePhotos" :key="photo.id">
                                <input type="checkbox" v-model="selectedPhotos" :value="photo.id" />
                                <img :src="photoSrc(photo)" loading="lazy" :alt="photoName(photo, i + 1)" />
                            </label>
                        </div>
                    </fieldset>
                    <!-- A description can be private. Nobody publishes one without having seen it. -->
                    <div
                        v-if="textRows.length"
                        ref="texts"
                        class="publication-texts comes from-above"
                        role="group"
                        :aria-label="t('community.photos.describe')"
                        data-testid="publication-texts"
                    >
                        <p class="muted-line">{{ t('community.photos.describe_public') }}</p>
                        <div
                            v-for="{ row: { photo, number: n }, leaving } in textRows"
                            :key="photo.id"
                            :data-row="photo.id"
                            class="comes"
                            :inert="leaving"
                        >
                            <img :src="photoSrc(photo)" alt="" />
                            <PlanField v-slot="{ tied }" :label="t('community.photos.describe_number', { number: n })">
                                <input
                                    v-bind="tied"
                                    type="text"
                                    autocomplete="off"
                                    :value="wordsOf(photo)"
                                    :maxlength="DESCRIPTION_LENGTH"
                                    @input="photoTexts[photo.id] = ($event.target as HTMLInputElement).value"
                                />
                            </PlanField>
                        </div>
                    </div>
                </template>
                <div v-else-if="zoneWarning" class="publish-zone comes" role="alert">
                    <h3 ref="warning" tabindex="-1">
                        <AppIcon name="eye-off" :size="21" />{{ t('community.editor.zone_title') }}
                    </h3>
                    <p>{{ t('community.editor.zone_notice') }}</p>
                </div>
                <template v-else>
                    <p class="publish-audience">
                        <AppIcon name="map-pinned" :size="20" />{{
                            amendment
                                ? t('community.editor.amend_audience', { revision: amendment.revision })
                                : t('community.editor.audience')
                        }}
                    </p>
                    <p v-if="!previous && startPage" class="muted-line publish-home">
                        {{ t('community.editor.trim_home') }}
                        <button type="button" class="publish-reset" data-testid="trim-home" @click="go(0)">
                            <AppIcon name="scissors" :size="17" />{{ t('community.editor.trim') }}
                        </button>
                    </p>
                    <div class="publish-summary">
                        <strong>{{ title }}</strong>
                        <time v-if="walkedOn" :datetime="walkedOn">{{
                            monthOnly
                                ? date(walkedOn + '-01', { month: 'long', year: 'numeric', timeZone: 'UTC' })
                                : date(walkedOn, { dateStyle: 'long', timeZone: 'UTC' })
                        }}</time>
                        <p v-if="description.trim()" class="publish-description">{{ description }}</p>
                        <p>
                            {{ t(`community.editor.activity.${activity}`) }} ·
                            {{ t(`community.editor.grade.${grade}`) }} · {{ t(`community.editor.finish.${finish}`) }}
                        </p>
                        <p>
                            {{
                                amendment
                                    ? (amendment.route.author ?? t('community.editor.anonymous_label'))
                                    : t(author ? 'community.editor.byline' : 'community.editor.anonymous_label')
                            }}
                            ·
                            <a data-testid="licence" :href="licenceUrl" target="_blank" rel="noopener noreferrer">{{
                                licence
                            }}</a>
                            ·
                            {{ placeCount }}
                        </p>
                    </div>
                    <p v-if="selectedPhotos.length">
                        {{ t('community.photos.selection', { count: selectedPhotos.length }) }} ·
                        {{ t('community.photos.confirm_note') }}
                    </p>
                    <ul v-if="chosenPhotos.length" class="publication-texts" data-testid="publication-words">
                        <li v-for="{ photo, number: n } in chosenPhotos" :key="photo.id">
                            <img
                                :src="photoSrc(photo)"
                                :alt="t('community.photos.photo', { number: n, total: availablePhotos.length })"
                            />
                            <span v-if="oneLine(wordsOf(photo))">{{ wordsOf(photo) }}</span>
                            <span v-else class="muted-line">{{ t('community.photos.describe_none') }}</span>
                        </li>
                    </ul>
                    <p>{{ t('community.editor.public') }}</p>
                    <label v-if="joins.length && !confirmedJoins" class="plan-check">
                        <input v-model="joined" type="checkbox" required data-testid="confirm-joins" />
                        {{ t('community.editor.confirm_joins', { count: joins.length }) }}
                    </label>
                    <label v-if="!summary.placesOnly" class="plan-check"
                        ><input type="checkbox" v-model="walked" required data-testid="route-walked" />{{
                            t('community.editor.walked')
                        }}</label
                    >
                    <label class="plan-check"
                        ><input type="checkbox" v-model="accepted" required data-testid="route-accepted" />{{
                            t(
                                summary.placesOnly
                                    ? 'community.editor.amend_places_terms'
                                    : amendment
                                      ? 'community.editor.amend_terms'
                                      : 'community.editor.terms',
                                { licence },
                            )
                        }}</label
                    >
                </template>
            </fieldset>
        </div>
        <div v-if="zoneWarning" class="publish-actions">
            <button
                type="button"
                class="btn outline"
                data-testid="zone-go-back"
                :disabled="busy"
                @click="emit('navigate')"
            >
                {{ t('community.editor.back') }}
            </button>
            <button
                type="button"
                class="btn primary"
                data-testid="zone-send-anyway"
                :disabled="busy || !ready"
                @click="emit('confirmZone')"
            >
                {{ t('community.editor.send_anyway') }}
            </button>
        </div>
        <div v-else class="publish-actions">
            <button
                type="button"
                class="btn outline"
                :disabled="busy"
                @click="go(startPage && page === 0 ? 1 : page === startPage ? -1 : page - 1)"
            >
                {{ t('community.editor.back') }}
            </button>
            <button class="btn primary" data-testid="route-next" :disabled="busy || !ready">
                <template v-if="page === lastStep">{{ t('community.editor.send') }}</template>
                <template v-else-if="page === 2">{{ t('community.editor.review') }}</template>
                <template v-else>{{
                    t(page === 0 && joins.length ? 'community.editor.join' : 'community.editor.continue')
                }}</template>
                <AppIcon :name="page === lastStep ? 'check' : 'chevron-right'" :size="18" />
            </button>
        </div>
    </form>
</template>
