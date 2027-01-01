<script setup vapor lang="ts">
// A public route or outing. The map's card supplies its title, summary and part strip. In the standalone finder we
// supply our own heading and panel controls. Reports sit beside the messages from walkers, once, even for a guest.
//
// One pressed as a path on the map may not be in the list: it has its name from the map and the rest from the preview's own
// answer. The line itself is the map's to draw and to frame (`map/route-layer.ts`). The name can take the focus, which the finder
// gives it (`RouteFinder.vue`).
//
// A route in parts lists them, each with its length, as rows like the list's. A press on one looks at it alone
// (`routes/parts.ts`): its facts, its way to be followed, and Back returns to the whole route.
//
// Where the site has the danger warnings on, it says what the line runs into and what cannot be told (`RouteWarnings.vue`, R52).
// Where the site has the weather on and a reviewed outing begins in rain that soon gives way to a dry spell, one sentence over
// the button says to wait (R46); it asks nothing itself.
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch, watchEffect } from 'vue';
import '../../../css/route-details.css';
import PlacePhotos from '../../route-photos/PlacePhotos.vue';
import PhotoButton from '../../route-photos/PhotoButton.vue';
import { keepInSight } from '../../focus';
import { useI18n } from '../../i18n';
import { PANE_MS, useLeaving } from '../../motion';
import { glide } from '../../motion-places';
import { placeKind } from '../../place-icons';
import PlaceIcon from '../PlaceIcon.vue';
import RoutePlaceDialog from './RoutePlaceDialog.vue';
import RouteProfile from './RouteProfile.vue';
import { metresText } from '../../record/format';
import '../../routes/panel-icons';
import AppIcon from '../ui/AppIcon.vue';
import UserAvatar from '../UserAvatar.vue';
import { creditOf } from '../../routes/credit';
import {
    basedOn,
    durationText,
    walkedOn,
    factsOf,
    goingOf,
    langOf,
    nearestOf,
    lengthText,
    partFacts,
    pathOf,
    pathTitle,
    piecesOf,
    startOf,
    titleOf,
    whyNot,
} from '../../routes/describe';
import { isListed, metresBetween, type Place, type RouteFinderModel } from '../../routes/finder';
import type { ProfileSample } from '../../routes/contract';
import { cut, drawingOf, lookedAt } from '../../routes/parts';
import { bearingTo, eighthOf } from '../../trips/drawn';
import type { Along } from '../../warnings/applies';
import type { PanelStar } from '../map/panel-head';
import RouteCredit from './RouteCredit.vue';
import RouteDecision from './RouteDecision.vue';
import RouteFacts from './RouteFacts.vue';
import RouteFold from './RouteFold.vue';
import RouteHead from './RouteHead.vue';
import RouteHistory from './RouteHistory.vue';
import AuthorRoutes from './AuthorRoutes.vue';
import ReportButton from './ReportButton.vue';
import RouteMessages from './RouteMessages.vue';
import RouteMore from './RouteMore.vue';
import RouteRow from './RouteRow.vue';
import RouteWarnings from './RouteWarnings.vue';
import { drawRoutePins, type PinState } from '../../map/route-pins';
import { useMarks } from '../../route-photos/marks';
import type { MapView } from '../../map/view';
import { samePlace, useSuggestedPlaces } from '../../routes/suggested';

const props = defineProps<{
    /** The route card owns the heading, favourite, back button and scrolling. */
    embedded?: boolean;
    /** Equally spaced terrain samples along the current line or part, in metres. */
    heights?: number[];
    climb?: number;
    estimate?: string;
    view?: MapView;
    zonesNow?: () => Promise<readonly import('../../record/types').Zone[] | null>;
    visible?: boolean;
    viewer?: number;
    viewerName?: string;
    admin?: boolean;
    may?: () => Promise<boolean>;
    model: RouteFinderModel;
    position: Place | null;
    sentence: string;
    /** The outing on show may be followed, as far as is known now. */
    followable: boolean;
    /** It is the one that is followed. */
    followed: boolean;
    /** How the press on "Follow the outing" goes, or why it did not go through. */
    said: string;
    /** It was opened from the person's own tab, which is where Back goes. */
    mine?: boolean;
    /** The part that is pointed at, on the list or on the map. */
    pointed?: number | null;
    /** Keeps the whole route or outing, also while one part of it is chosen. */
    star?: PanelStar;
    /** The danger warnings along the line, where the site has them on. */
    warned?: Along | null;
    /** An administrator decided on the route in review, or it was not the one that waits any more (`stale`). */
    decided?: (stale: boolean) => Promise<unknown>;
    /** How long to wait for dry weather at the start of a reviewed outing; `minutes` is `null` under five. */
    wait?: { minutes: number | null } | null;
}>();
const emit = defineEmits<{
    reveal: [];
    back: [];
    point: [part: number | null];
    pointRoute: [id: string | null];
    friend: [username: string];
}>();
const i18n = useI18n();
const { t, number, date, has, path } = i18n;
const state = props.model.state;

const root = useTemplateRef<HTMLElement>('root');
const photos = useTemplateRef<InstanceType<typeof PhotoButton>>('photos');
const heading = useTemplateRef<HTMLElement>('heading');
const panel = () => root.value?.closest<HTMLElement>('.route-panel');
const toTitle = () =>
    (heading.value ?? panel()?.querySelector<HTMLElement>('[data-testid="route-preview-title"]'))?.focus({
        preventScroll: true,
    });
/** The button goes while the answer is awaited: the focus goes to the title first, which stays, and is seen in a low window. */
function retry() {
    toTitle();
    const title = document.activeElement;
    if (title instanceof HTMLElement) void keepInSight(title);
    props.model.retry();
}

const canPress = computed(() => props.followable && !props.followed && state.previewStatus === 'ready');
const following = useTemplateRef<HTMLElement>('following');
// So it does when "Follow the outing" goes, by its own press or not: before it does, thus `sync`.
watch(
    canPress,
    (press) => {
        if (!press && following.value && document.activeElement === following.value) toTitle();
    },
    { flush: 'sync' },
);
/** It is not pressed again while the line is on its way, nor while the server has asked for a wait. */
const rests = computed(() => state.following === 'loading' || (state.following === 'throttled' && state.waiting));

const row = computed(() => (state.selected && isListed(state.selected) ? state.selected : undefined));
/** What the answer says, of the part where one is chosen. */
const full = computed(() => state.preview && lookedAt(state.preview, state.part).result);
const part = computed(() => (state.part === null ? undefined : state.preview?.sections?.[state.part]));
/** The preview's own answer, which may be newer than the row; the row until it is there, and nothing before either. */
const result = computed(() => full.value ?? row.value);
/** The head says what the row said, whatever order the preview tells the names in. */
const title = computed(() => {
    // A version that was published while the route is open can have another name than the row that was pressed.
    const renewed = row.value?.community_revision && row.value.community_revision !== state.preview?.revision;
    const summary = (renewed && full.value) || (row.value ?? full.value);
    if (summary) return titleOf(summary, i18n);
    const { selected } = state;
    return (selected && !isListed(selected) && selected.name) || pathTitle('other', i18n);
});
const credit = computed(() => (state.preview ? creditOf(state.preview.notice) : state.credit));
const walk = computed(() => state.preview?.community);
// Only a live username can be used for a request. A name kept for attribution alone cannot.
const friend = computed(() => {
    const author = walk.value?.author;
    return props.viewer &&
        props.viewerName &&
        author &&
        walk.value?.can_contact === true &&
        props.viewerName.toLowerCase() !== author.toLowerCase()
        ? author
        : null;
});
const duration = computed(() => {
    const seconds = walk.value?.duration_s;
    if (!seconds) return '';
    return durationText(Math.max(1, Math.round(seconds / 60)), number);
});
const season = computed(() =>
    walk.value?.months.map((month) => date(new Date(2000, month - 1, 15), { month: 'short' })).join(' · '),
);
const suitable = computed(() => walk.value?.suitable.map((item) => t(`routes.community.${item}`)).join(' · '));
/** The route's places, and after them those that wait for a reviewer, for their sender and for an admin. */
const { places: spots, stateOf } = useSuggestedPlaces(
    () => state.preview?.result.id,
    () => walk.value?.places ?? [],
    () => photos.value?.suggested,
    () => props.model.refresh(),
);
/** What the walker wrote is in this language, where that is known and is not the page's. */
const lang = computed(() => langOf(walk.value?.locale, i18n));
const places = computed(() =>
    spots.value.map(({ name, note, kind, lat, lon }, index) => {
        const known = placeKind(kind);
        const word = t(`trip.story.${known}`);
        const said = name?.trim() || word;
        return {
            name: said,
            /** What the symbol shows, where the name is another word. */
            word: said === word ? '' : word,
            note,
            lang: lang.value,
            kind: known,
            place_kind: kind,
            lat,
            lon,
            state: stateOf(index),
        };
    }),
);
/** Nothing is said of a place that is public, but for the moment after its approval. */
const placeState = (state?: PinState) => state && t(state === 'pending' ? 'photos.pending' : 'photos.approved');
const isRoute = computed(() => full.value?.kind === 'route');
/**
 * What the shape means, where one length cannot say it; not where the reason it cannot be followed says the same. A path
 * without a name or a number is only what hangs together, so it is not told as a route in parts.
 */
const about = computed(() => {
    if (part.value) return '';
    const { shape, sections = 0, label, follow_reason: why } = result.value ?? {};
    if (why === 'catalogue.follow.network' || why === 'catalogue.follow.sections') return '';
    if (shape === 'network') return t('routes.preview.network');
    return shape === 'sections' && sections > 1 && label !== 'unnamed'
        ? t('routes.preview.sections', { count: number(sections) })
        : '';
});
const restrictions = computed(() => [
    ...(full.value?.crossing === 'part' ? [t('routes.boat.part')] : []),
    ...(full.value?.restrictions ?? [])
        .filter((code) => has(`routes.restriction.${code}`))
        .map((code) => t(`routes.restriction.${code}`)),
]);
const reason = computed(() => {
    const why = result.value?.follow_reason;
    // Where a listed part can be followed, that the whole cannot needs no sentence.
    const said =
        why === 'catalogue.follow.sections' &&
        full.value?.label !== 'unnamed' &&
        state.preview?.sections?.some(({ follow }) => follow);
    return why && !said ? whyNot(why, i18n) : '';
});
/** Where the person is to go: an outing's start, or the place of a marked route nearest them, as it can be begun anywhere. */
const to = computed(() => {
    if (!full.value || !isRoute.value) return full.value?.start;
    return props.position && state.preview
        ? nearestOf(lookedAt(state.preview, state.part).preview.lines, props.position)
        : undefined;
});
const going = computed(() => {
    if (!full.value) return '';
    // Where one ends is a word to somebody who is about to go.
    const told = props.followable ? full.value : { ...full.value, finish: undefined };
    return goingOf(told, to.value, props.position, i18n);
});
/** Which way that is from the person: what a look at the map tells everybody else. */
const towards = computed(() => {
    if (!going.value || !to.value || !props.position) return '';
    const [lon, lat] = to.value;
    // Nobody is sent a way to where they stand.
    if (metresBetween(props.position, { lon, lat }) < 50) return '';
    const words = t(`map.follow.towards.${eighthOf(bearingTo(props.position, { lon, lat }))}`);
    return `${words[0]!.toLocaleUpperCase()}${words.slice(1)}:`;
});
const start = computed(() => (full.value ? startOf(full.value, i18n) : ''));
/** A network has a sum of mapped stretches. Only a single line or an outing describes one trip. */
const measures = computed(() => {
    const shown = full.value;
    if (!shown || shown.crossing === 'all') return null;
    const combined = shown.shape !== 'line' && shown.shape !== 'loop';
    const whole = !part.value && shown.kind === 'route';
    // The server already deducted boats from mapped_m. A section has its own length and crossings.
    const mapped = combined && whole;
    const length = mapped ? shown.mapped_m : (shown.total_m ?? shown.length_m);
    const distance = length && lengthText(length, mapped ? undefined : shown.crossing_m, i18n);
    const road = whole && shown.activity === 'walking' && shown.road_m;
    return {
        combined,
        distance: distance && mapped && shown.crossing === 'part' ? t('routes.boat.without', { distance }) : distance,
        road: road ? lengthText(road, undefined, i18n) : undefined,
    };
});
/** The published walk may have irregular samples. Terrain samples cover one unbranched line at equal intervals. */
const profile = computed(() => {
    const shown = full.value;
    const total = shown?.total_m ?? shown?.length_m;
    if (!state.preview || !total || !shown || shown.crossing === 'all') return;
    const lines = part.value
        ? (state.full && state.fullCounts && cut(state.full, state.fullCounts)[part.value.section]) || part.value.lines
        : (state.full ?? state.preview.preview.lines);
    const [line] = lines;
    if (lines.length !== 1 || !line || line.length < 2) return;
    let samples = walk.value?.profile;
    if (!samples) {
        const heights = props.heights;
        if (measures.value?.combined || !heights || heights.length < 2 || !heights.every(Number.isFinite)) return;
        samples = heights.map((height, index): ProfileSample => [(index * total) / (heights.length - 1), height]);
    }
    return { samples, total, line, returns: shown.finish === 'return_same_way' };
});
/** The row of figures. What is not known is left out, and how many places there are is told by their own row. */
const figures = computed(() => {
    const known = measures.value;
    if (!known) return [];
    const ascent = walk.value?.ascent_m ?? (profile.value ? props.climb : undefined);
    return [
        {
            id: 'length',
            label: known.combined ? t('routes.details.mapped') : t('routes.details.length'),
            said: known.distance,
        },
        {
            id: 'ascent',
            label: t('walk.up'),
            said: typeof ascent === 'number' && metresText(ascent, number),
        },
        { id: 'time', label: t('routes.community.time'), said: duration.value || (profile.value && props.estimate) },
    ].flatMap(({ said, ...figure }) => (said ? [{ ...figure, pieces: piecesOf(said) }] : []));
});
/** The row is all there is: its preview could not be had. */
const lost = computed(() => !full.value && state.previewStatus !== 'loading' && state.previewStatus !== 'ready');
/** The distance has its own place once the preview arrives. */
const facts = computed(() => {
    const told = result.value;
    if (!told) return [];
    const chosen = part.value;
    // When the length has its own place, keep just the shape after the part number.
    const said = chosen
        ? [
              {
                  text: t('routes.parts.of', {
                      number: number(chosen.position ?? chosen.section + 1),
                      count: number(state.preview!.result.sections),
                  }),
              },
              ...partFacts(chosen, i18n).slice(measures.value?.distance ? 1 : 0),
          ]
        : // How far away it is stands under the button, and not here (`going`). Where there will be no button, it is here.
          factsOf(
              lost.value ? told : ({ ...told, start: undefined, awayM: undefined } as typeof told),
              lost.value ? props.position : null,
              i18n,
              !measures.value?.distance,
          );
    return told.marking ? [...said, { text: t(`routes.marking.${told.marking}`) }] : said;
});
/** As many parts as are listed before "Show all". */
const FOLDED = 8;
const unfolded = ref(false);
watch(
    () => state.selected?.id,
    () => (unfolded.value = false),
);
/** A path without a name or a number is never told as a route in parts. */
const parts = computed(() =>
    state.part === null && full.value?.label !== 'unnamed'
        ? [...(state.preview?.sections ?? [])].sort(
              (a, b) => (a.position ?? a.section + 1) - (b.position ?? b.section + 1),
          )
        : [],
);
const rows = computed(() =>
    (unfolded.value ? parts.value : parts.value.slice(0, FOLDED)).map((one) => ({
        number: one.section,
        id: String(one.section),
        title: t('routes.parts.one', { number: number(one.position ?? one.section + 1) }),
        facts: partFacts(one, i18n),
        path: pathOf(drawingOf(one.lines)),
    })),
);
/** All of them, or where the answer has only the longest, those: the count of all is said above. */
const unfold = computed(() => {
    const told = parts.value.length;
    if (unfolded.value || told <= FOLDED) return '';
    const count = number(told);
    return told < (full.value?.sections ?? 0) ? t('routes.parts.longest', { count }) : t('routes.parts.all', { count });
});
const rowOf = (at: number | null) => root.value?.querySelector<HTMLElement>(`[data-testid="route-part-${at}"]`);
/**
 * A part that is chosen gives the title the focus, as a route that is opened does. One that is left gives it back to the
 * part's row, unless the person is elsewhere (a publication that changed leaves a part by itself).
 */
watch(
    () => state.part,
    async (now, before) => {
        const held = document.activeElement;
        // The slider stays in place so another arrow key can move to the next section.
        if (now !== null && held?.matches('.route-strip')) return;
        const elsewhere = held !== document.body && !root.value?.closest('.map-finder, .route-panel')?.contains(held);
        if (now === null && elsewhere) return;
        await nextTick();
        const row = now === null ? rowOf(before) : null;
        if (row) return row.focus();
        const scroller = props.embedded ? panel() : root.value;
        if (scroller) scroller.scrollTop = 0;
        toTitle();
    },
);
/** The button goes: the focus goes to the first row it brought. */
async function unfoldAll() {
    unfolded.value = true;
    await nextTick();
    rowOf(parts.value[FOLDED]?.section ?? null)?.focus();
}

const below = useTemplateRef<HTMLElement>('below');
/**
 * What the line runs into comes over the button, often after it is there, and goes again: the rest glides, and takes no press
 * meanwhile. On its way out the strip takes no room.
 */
const stripped = ref<Along | null>(null);
const stripElement = () => below.value?.querySelector<HTMLElement>('.is-strip') ?? null;
const { shown: strip, leaving: stripLeaves } = useLeaving(() => stripped.value, computed(stripElement));
watch(
    () => (props.warned?.rows.length ? props.warned : null),
    (now, before) => {
        if (!!now === !!before) return void (stripped.value = now);
        const parts = [...(below.value?.children ?? [])].filter((part) => part !== stripElement());
        void glide(parts, () => (stripped.value = now), PANE_MS, { pointerEvents: 'none' });
    },
    { immediate: true },
);
/** Read out as it changes; the strip and the row are for the eye, and closed at first. */
const warnedSaid = computed(() => {
    const said = props.warned;
    if (!said) return '';
    if (said.none) return `${t('routes.preview.no_warnings')}. ${t('routes.preview.not_safe')}.`;
    return [...said.rows.map(({ title, days }) => `${title}, ${days}.`), ...said.notes.map(({ text }) => text)].join(
        ' ',
    );
});

/** "More" is there with what it acts on: the version on show, before the person. */
const ready = computed(() => !!(props.visible && props.may && state.preview && state.previewStatus === 'ready'));
/** In review it is looked at alone: there is nothing public to share, report or change. */
const acts = computed(() => ready.value && !state.preview?.waiting);
/** It waits for a reviewer, or was approved a moment ago. */
const { marks: approvals, celebrate, forget } = useMarks();
const review = computed<PinState | undefined>(() => {
    const id = state.preview?.result.id;
    if (!id) return row.value?.waiting && state.previewStatus === 'loading' ? 'pending' : undefined;
    return state.preview!.waiting ? 'pending' : approvals.value.get(id);
});
watch(
    () => state.preview,
    (now, before) => {
        if (before?.waiting && now && !now.waiting && now.result.id === before.result.id) celebrate([now.result.id]);
        else if (now?.result.id !== before?.result.id) forget();
    },
    { flush: 'sync' },
);
/** The buttons go with the decision: the focus goes to the title first, which stays. */
function settle(stale: boolean) {
    if (!stale && root.value?.querySelector('.route-decision')?.contains(document.activeElement)) toTitle();
    return props.decided!(stale);
}
// Its places are on the map too. Once it is public the messages draw them.
watchEffect((cleanup) => {
    const map = ready.value && state.preview?.waiting ? props.view?.live()?.map : undefined;
    if (!map?.project || !map.getContainer) return;
    cleanup(
        drawRoutePins(
            map,
            spots.value,
            [],
            null,
            (index) => (selectedPlace.value = index),
            (kind) => t(`trip.story.${kind}`),
            () => hoveredPlace.value ?? focusedPlace.value,
        ),
    );
});
// Both the row and its marker refer to the same place on this version of the route.
const authorOpen = ref(false);
const hoveredPlace = ref<number>();
const focusedPlace = ref<number>();
const selectedPlace = ref<number | null>(null);
const placeShown = computed(() => (selectedPlace.value === null ? undefined : places.value[selectedPlace.value]));
watch([walk, acts], () => {
    hoveredPlace.value = focusedPlace.value = undefined;
    authorOpen.value = false;
});
watch(ready, () => (selectedPlace.value = null));
// A place that is looked at stays open as it is approved, with another number in the new version.
watch(spots, (now, before) => {
    const open = selectedPlace.value === null ? undefined : before[selectedPlace.value];
    const index = open ? now.findIndex((place) => samePlace(place, open)) : -1;
    selectedPlace.value = index < 0 ? null : index;
});
function visitRoute(id: string, title: string) {
    authorOpen.value = false;
    if (acts.value && id !== state.preview?.result.id) props.model.select(id, title, true);
}
function locate(index: number | null) {
    const place = index === null ? undefined : places.value[index];
    selectedPlace.value = null;
    const camera = props.view?.camera();
    if (place && camera)
        props.view?.setCamera({ ...camera, lat: place.lat, lon: place.lon, zoom: Math.max(16, camera.zoom) });
}

const at = shallowRef<DOMRect | null>(null);
const more = computed(() =>
    acts.value
        ? {
              label: t('nav.more'),
              open: at.value !== null,
              press: (button: Element) => (at.value = button.getBoundingClientRect()),
          }
        : undefined,
);
watch(acts, (now) => now || (at.value = null));
async function addPhotos() {
    at.value = null;
    await nextTick();
    if (props.viewer && state.allowed) photos.value?.open();
}
function befriend(username: string) {
    at.value = null;
    emit('friend', username);
}

const waiting = useTemplateRef<HTMLElement>('waiting');
const { shown: waited, leaving } = useLeaving(() => props.wait, waiting);

/**
 * Back's word is where it goes: the whole route, the routes at the place that was pressed, the person's own tab, or all of them.
 */
const word = computed(() => {
    if (part.value) return t('routes.parts.whole');
    const here = state.choices?.length;
    if (!here) return t(props.mine ? 'map.finder.tab_mine' : 'routes.community.all');
    return here === 1 ? t('routes.here_one') : t('routes.here', { count: number(here) });
});
const licence = computed(() =>
    walk.value?.licence === 'CC0'
        ? 'https://creativecommons.org/publicdomain/zero/1.0/'
        : 'https://creativecommons.org/licenses/by/4.0/',
);
/** As it writes its own name: "CC BY 4.0". */
const licenceName = (code: string) => code.replaceAll('-', ' ');
const original = computed(() => walk.value && basedOn(walk.value.credit, t));
const note = computed(() => {
    const day = full.value?.reviewed_on;
    // Noon, so that no time zone turns the day into the one before.
    const reviewed = day ? `${t('routes.follow.reviewed', { date: date(`${day}T12:00:00Z`) })} ` : '';
    return reviewed + t('routes.follow.note');
});
</script>

<template>
    <article
        ref="root"
        class="route-preview"
        :class="embedded ? 'route-open' : 'map-finder-scroll comes from-right'"
        data-testid="route-preview"
    >
        <RouteHead
            v-if="!embedded"
            :title="title"
            :word="word"
            testid="route-preview-title"
            back="route-back"
            :clear="state.preview || state.previewStatus === 'loading' ? t('routes.selection.clear') : undefined"
            :label="part ? t('routes.parts.back') : undefined"
            :star="star"
            :more="more"
            @back="emit('back')"
        />
        <h2 v-if="!embedded" ref="heading" tabindex="-1" data-testid="route-preview-title">{{ title }}</h2>
        <div v-if="walk" class="route-byline" data-testid="route-author">
            <button
                v-if="acts && walk.author && walk.can_contact"
                type="button"
                class="walker-identity"
                data-testid="route-author-open"
                aria-haspopup="dialog"
                :title="t('routes.author.open', { name: walk.author })"
                :aria-label="t('routes.author.open', { name: walk.author })"
                @click="authorOpen = true"
            >
                <UserAvatar
                    class="walker-avatar"
                    :photo="walk.gravatar"
                    :initials="walk.author.slice(0, 1).toUpperCase()"
                />
                <span>
                    <strong>{{ walk.author }}</strong>, {{ t('routes.preview.walker') }}
                    <time v-if="walk.walked_on || walk.month" :datetime="walk.walked_on || walk.month || undefined">{{
                        walkedOn(walk, i18n)
                    }}</time>
                </span>
                <AppIcon name="chevron-down" :size="18" />
            </button>
            <div v-else class="walker-identity">
                <span class="walker-avatar" aria-hidden="true">
                    <template v-if="walk.author">{{ walk.author.slice(0, 1).toUpperCase() }}</template>
                    <AppIcon v-else name="user-round" :size="18" />
                </span>
                <span>
                    <strong>{{ walk.author ?? t('routes.community.anonymous') }}</strong>,
                    {{ t('routes.preview.walker') }}
                    <time v-if="walk.walked_on || walk.month" :datetime="walk.walked_on || walk.month || undefined">{{
                        walkedOn(walk, i18n)
                    }}</time>
                </span>
            </div>
        </div>
        <p v-if="result && (!embedded || lost)" class="route-preview-facts"><RouteFacts :facts="facts" /></p>
        <!-- There before its words are, or a screen reader passes over them. -->
        <div role="status" class="empty:absolute">
            <p v-if="review" class="route-suggested" :class="review" data-testid="route-preview-review">
                {{ placeState(review) }}
            </p>
        </div>

        <!-- One place says how the fetch goes, always there so that a change of it is read out. -->
        <p class="route-state" role="status" data-testid="route-preview-state">{{ sentence }}</p>
        <button
            v-if="sentence && state.previewStatus !== 'loading' && state.previewStatus !== 'not_found'"
            type="button"
            class="route-action"
            data-testid="route-preview-retry"
            :disabled="state.previewStatus === 'throttled' && state.waiting"
            @click="retry"
        >
            {{ t('routes.retry') }}
        </button>

        <!-- Every part of it stands beside the next, so that they glide when one opens or comes. -->
        <div v-if="state.preview" ref="below" class="route-about comes">
            <div v-if="figures.length" class="route-details" data-testid="route-details">
                <dl>
                    <div v-for="figure in figures" :key="figure.id" :data-testid="`route-details-${figure.id}`">
                        <dt>{{ figure.label }}</dt>
                        <dd>
                            <span
                                v-for="(piece, index) in figure.pieces"
                                :key="index"
                                :class="{ 'route-unit': !piece.figure }"
                                >{{ piece.text }}</span
                            >
                        </dd>
                    </div>
                </dl>
                <p v-if="measures?.combined && measures.distance">{{ t('routes.details.all') }}</p>
            </div>
            <RouteProfile
                v-if="profile && view && ready"
                :key="state.preview.result.id + '/' + state.preview.revision + '/' + state.part"
                :samples="profile.samples"
                :line="profile.line"
                :total="profile.total"
                :returns="profile.returns"
                :view="view"
                :edge="embedded"
            />
            <p v-if="about" data-testid="route-preview-about">{{ about }}</p>
            <ul v-if="restrictions.length" class="route-restrictions" data-testid="route-preview-restrictions">
                <li v-for="restriction in restrictions" :key="restriction">{{ restriction }}</li>
            </ul>
            <p class="sr-only" role="status" data-testid="route-warnings-state">{{ warnedSaid }}</p>
            <RouteWarnings v-if="strip" strip class="comes" :inert="stripLeaves" :said="strip" />
            <p v-if="waited" ref="waiting" class="comes" :inert="leaving" data-testid="route-preview-wait">
                {{
                    waited.minutes === null
                        ? t('routes.follow.wait_soon')
                        : t('routes.follow.wait', { min: number(waited.minutes) })
                }}
            </p>
            <div v-if="canPress || followed || (embedded && more)" class="route-actions">
                <p v-if="followed" class="route-note" data-testid="route-following">
                    {{ isRoute ? t('routes.follow.now_route') : t('routes.follow.now') }}
                </p>
                <!-- Never `disabled`: it keeps the focus while it rests, and a press then does nothing. -->
                <button
                    v-else-if="canPress"
                    ref="following"
                    type="button"
                    class="btn primary"
                    data-testid="route-follow"
                    :aria-disabled="rests"
                    @click="props.model.follow()"
                >
                    <template v-if="state.following === 'loading'">
                        {{ isRoute ? t('routes.follow.loading_route') : t('routes.follow.loading') }}
                    </template>
                    <template v-else>{{
                        isRoute ? t('routes.follow.start_route') : t('routes.follow.start')
                    }}</template>
                </button>
                <button
                    v-if="embedded && more"
                    type="button"
                    class="square"
                    data-testid="route-more"
                    aria-haspopup="dialog"
                    :aria-expanded="more.open"
                    :aria-label="more.label"
                    :title="more.label"
                    @click="more.press($event.currentTarget as Element)"
                >
                    <AppIcon name="ellipsis" :size="22" />
                </button>
            </div>
            <RouteDecision
                v-if="admin && decided && state.preview.waiting"
                :id="state.preview.result.id"
                :version="state.preview.revision"
                :has-photo-texts="state.preview.has_photo_texts"
                :decided="settle"
            />
            <p v-if="reason" data-testid="route-preview-reason">{{ reason }}</p>
            <!-- That it is on its way the button shows, and this tells. -->
            <p
                class="route-state"
                :class="{ 'sr-only': state.following === 'loading' }"
                role="status"
                data-testid="route-follow-state"
            >
                {{ said }}
            </p>
            <p v-if="towards" class="sr-only" data-testid="route-preview-towards">{{ towards }}</p>
            <p v-if="going" class="route-going" data-testid="route-preview-going">{{ going }}</p>

            <RouteMessages
                v-if="acts && view && may"
                :highlight="hoveredPlace ?? focusedPlace"
                :places="spots"
                :state-of="stateOf"
                :key="state.preview.result.id + '/' + state.preview.revision"
                :view="view"
                :preview="state.preview"
                @place="selectedPlace = $event"
                :may="may"
            >
                <ReportButton
                    :key="state.preview.result.id + '/' + state.preview.revision + '/' + viewer"
                    :preview="state.preview"
                    :viewer="viewer"
                    :zones-now="zonesNow"
                    :may="may"
                />
            </RouteMessages>
            <ul
                v-if="rows.length"
                class="map-trip-list"
                :aria-label="t('routes.parts.label')"
                data-testid="route-parts"
            >
                <RouteRow
                    v-for="item in rows"
                    :key="item.id"
                    :row="item"
                    :testid="`route-part-${item.id}`"
                    :lifted="props.pointed === item.number"
                    @press="props.model.choosePart(item.number)"
                    @point="(on: boolean) => emit('point', on ? item.number : null)"
                />
            </ul>
            <button v-if="unfold" type="button" class="route-action" data-testid="route-parts-all" @click="unfoldAll">
                {{ unfold }}
            </button>
            <p v-if="walk?.description" class="route-words-of" :lang="lang" data-testid="route-description">
                {{ walk.description }}
            </p>
            <a
                v-if="walk?.page && !state.preview.waiting"
                class="route-page-link"
                data-testid="route-page"
                :href="i18n.path(walk.page)"
            >
                <AppIcon name="route" :size="18" />{{ t('routes.preview.page') }}
            </a>
            <p v-if="start" class="route-more-of" data-testid="route-preview-start">{{ start }}</p>
            <p v-if="walk?.access" class="route-more-of">
                <strong>{{ t('routes.community.access') }}</strong> <span :lang="lang">{{ walk.access }}</span>
            </p>
            <p v-if="season" class="route-more-of"><strong>{{ t('routes.community.season') }}</strong> {{ season }}</p>
            <p v-if="suitable" class="route-more-of">
                <strong>{{ t('routes.community.suitable') }}</strong> {{ suitable }}
            </p>
            <PhotoButton
                ref="photos"
                v-if="may && state.allowed && state.previewStatus === 'ready'"
                :preview="may"
                :admin="admin"
                :waiting="state.preview.waiting"
                @reveal="emit('reveal')"
                :key="state.preview.result.id"
                :target="{ kind: 'route', id: state.preview.result.id, revision: state.preview.revision, places }"
                :title="title"
                :route="() => ({ lines: state.full ?? state.preview!.preview.lines })"
                :view="view"
            />
            <RouteWarnings v-if="warned && (warned.none || warned.notes.length)" :said="warned" />
            <RouteFold
                v-if="places.length"
                icon="map-pin"
                :title="
                    places.length === 1
                        ? t('routes.preview.place')
                        : t('routes.preview.places', { count: number(places.length) })
                "
                class="route-places"
                :line="places.map(({ name }) => name).join(', ')"
                testid="route-places"
                @turned="hoveredPlace = focusedPlace = undefined"
            >
                <div
                    v-for="(place, index) in places"
                    :key="place.lat + ',' + place.lon + ',' + place.kind"
                    class="walker-place"
                    :class="{ arrives: place.state }"
                    @mouseenter="hoveredPlace = index"
                    @mouseleave="hoveredPlace = undefined"
                    @focusin="focusedPlace = index"
                    @focusout="focusedPlace = undefined"
                >
                    <button
                        type="button"
                        class="walker-place-open"
                        data-testid="route-place-open"
                        aria-haspopup="dialog"
                        @click="selectedPlace = index"
                    >
                        <PlaceIcon :kind="place.kind" badge />
                        <span
                            ><span v-if="place.word" class="sr-only">{{ place.word }}: </span
                            ><strong>{{ place.name }}</strong
                            ><small v-if="place.state" class="route-suggested" :class="place.state">{{
                                placeState(place.state)
                            }}</small><small v-if="place.note" :lang="place.lang">{{ place.note }}</small></span
                        >
                    </button>
                    <button
                        type="button"
                        class="square"
                        data-testid="route-place-locate"
                        :aria-label="t('routes.preview.place_locate', { name: place.name })"
                        :title="t('routes.preview.place_locate', { name: place.name })"
                        @click="locate(index)"
                    >
                        <AppIcon name="locate" :size="19" />
                    </button>
                </div>
            </RouteFold>
            <RouteHistory
                v-if="acts && walk && may"
                :key="'history/' + state.preview.result.id + '/' + state.preview.revision"
                :id="state.preview.result.id"
                :revision="walk.revision"
                :editor="walk.editor"
                :may="may"
            />

            <footer class="route-foot">
                <p v-if="embedded && full?.marking">{{ t(`routes.marking.${full.marking}`) }}</p>
                <p v-if="followable" data-testid="route-follow-note">{{ note }}</p>
                <template v-if="walk">
                    <p v-if="original">{{ original }}</p>
                    <p
                        v-if="walk.changes && (!acts || !walk.revision || walk.revision === 1)"
                        class="whitespace-pre-line"
                        :lang="lang"
                    >
                        {{ walk.changes }}
                    </p>
                    <p>
                        <a class="route-licence" :href="licence" target="_blank" rel="noreferrer"
                            >{{ licenceName(walk.licence) }}<span class="sr-only">&nbsp;{{ t('nav.new_tab') }}</span></a
                        >
                    </p>
                </template>
            </footer>
            <RouteCredit v-if="credit && !walk" :credit="credit" dated :added="full?.added_on" :road="measures?.road" />
        </div>
        <RouteCredit v-else-if="credit" :credit="credit" dated />
        <AuthorRoutes
            v-if="acts && may && state.preview && walk?.author && walk.can_contact"
            :key="state.preview.result.id + '/' + state.preview.revision"
            :open="authorOpen"
            :author="walk.author"
            :id="state.preview.result.id"
            :may="may"
            @close="authorOpen = false"
            @select="visitRoute"
            @point="emit('pointRoute', $event)"
        />
        <RoutePlaceDialog
            v-if="places.length"
            :place="placeShown"
            @close="selectedPlace = null"
            @zoom="locate(selectedPlace)"
        >
            <div role="status" class="empty:absolute">
                <p v-if="placeShown?.state" class="route-suggested" :class="placeShown.state">
                    {{ placeState(placeShown.state) }}
                </p>
            </div>
            <!-- Nobody can add a photo to a place that is not public yet. -->
            <PlacePhotos
                v-if="placeShown && placeShown.state !== 'pending' && !state.preview?.waiting && photos"
                :place="placeShown"
                :album="photos"
                :can-add="!!viewer"
            />
        </RoutePlaceDialog>
        <RouteMore
            v-if="acts && state.preview && may"
            :id="state.preview.result.id"
            :key="state.preview.result.id + '/' + state.preview.revision"
            :at="at"
            :revision="state.preview.revision"
            :walk="!!walk"
            :viewer="viewer"
            :admin="admin"
            :friend="friend"
            :may="may"
            @close="at = null"
            @photos="addPhotos"
            @friend="befriend"
        />
    </article>
</template>
