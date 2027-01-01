<script setup vapor lang="ts">
// The three lists, the shared heading and the return path from a card or an opened route.
// The public route panel loads on demand. Only showing Mine marks shared walks seen.
import { routeSelection } from '../../routes/selection';
import { useFinderBack } from '../../routes/back';
import { computed, toRef, nextTick, onBeforeUnmount, provide, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useI18n, withMessages } from '../../i18n';
import type { MapView } from '../../map/view';
import { canMove, REST_MS, useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { badgeText, listDistanceText, matchesSearch, wayText } from '../../record/format';
import { routePath } from '../../trips/geometry';
import type { FinderRow } from '../../trips/types';
import AppIcon from '../ui/AppIcon.vue';
import { keepFromMap, keepSecondPressFrom, secondPress } from './double-press';
import FavouritesHost from './FavouritesHost.vue';
import FinderGroup from './FinderGroup.vue';
import { PANEL_BACK, PANEL_HEAD, type PanelFavourites, type PanelHead } from './panel-head';
import { finderLabels, routeCount, type FavouritesGroup } from './route-finder-source';
import RouteHost from './RouteHost.vue';
import { useMedia, focusTestId, ROUTE_PREVIEW, waitingText, type ScreenUi } from './screen';

/** So long after the last key a search says what it found. */
const SAID_AFTER_MS = 600;

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView }>();
const i18n = useI18n();
const { t, number, path } = i18n;

const state = props.ctl.state;
const trips = props.ctl.trips;
const root = useTemplateRef<HTMLElement>('root');
/** The person has it before them. */
const open = computed(() => state.panel === 'finder' && !props.ui.fullscreen);
const selection = routeSelection(props.ctl);
const routes = selection.state;
const tab = toRef(routes, 'tab');
const sideBySide = useMedia('(min-width: 1112px) and (min-height: 511px)');
// The selection clears at once. The inert panel keeps the shape it had while it slides out.
const { shown: shape } = useLeaving(
    () =>
        state.panel === 'finder' && {
            step: routes.step,
            list: routes.list,
            height: routes.step === 'open' ? (routes.full ? 'full' : 'half') : routes.step === 'list' && routes.level,
        },
    root,
);
const shown = computed(() => shape.value?.step);
const listShown = computed(() => shown.value === 'list' || (!!shape.value?.list && sideBySide.value));
/**
 * A card's own parts, and its pins on the map, go the moment the finder closes or full screen puts it aside. A still
 * picture of it slides out in its place, unless what it showed may no longer be read.
 */
let still: HTMLElement | undefined;
watch(
    open,
    (now) => {
        still?.remove();
        still = undefined;
        const card = root.value?.querySelector<HTMLElement>('.route-panel');
        if (now || !card || routes.withdrawn || !canMove(card)) return;
        still = card.cloneNode(true) as HTMLElement;
        still.classList.add('route-still');
        for (const part of [still, ...still.querySelectorAll('[data-testid]')]) part.removeAttribute('data-testid');
        root.value!.append(still);
        still.scrollTop = card.scrollTop;
    },
    { flush: 'sync' },
);
const phone = useMedia('(max-width:743.98px) and (min-height:511px),(max-width:599.98px)');
const small = computed(() => phone.value && shown.value === 'list' && routes.level === 'small');
watch(
    () => state.panel,
    (panel) => {
        if (panel === 'finder') {
            if (routes.step === 'map') {
                if (props.ui.linkRoute?.id) selection.open();
                else selection.find();
            }
            return;
        }
        selection.close();
    },
    { immediate: true, flush: 'sync' },
);
watch(
    () => routes.step,
    (step, before) => {
        // Follow commits the outing before it closes the finder. The map now belongs to that line.
        const following = step === 'map' && trips.state.follow?.source === 'outing';
        if (before === 'open' && step !== 'open' && !following) routes.layer?.restore();
        if (step === 'map') {
            routes.layer?.card(null);
            routes.layer?.choose(null);
            routes.layer?.draw(null);
            routes.layer?.parts(undefined, null);
            routes.layer?.forget();
            props.ui.previewRoute = null;
            props.ui.linkRoute = null;
            if (state.panel === 'finder') props.ctl.openPanel('none');
        }
    },
    { flush: 'sync' },
);
useFinderBack(
    () => state.panel === 'finder',
    () => {
        if (props.ui.layersOpen) props.ui.layersOpen = false;
        else if (props.ui.finderBack) props.ui.finderBack();
        else props.ctl.openPanel('none');
    },
);
// A `/kart` view link with `r=` always opens the public tab.
watch(
    () => props.ui.linkRoute,
    (link) => {
        if (link?.id) tab.value = 'public';
    },
    { immediate: true },
);
/** The public view could not be brought: the person's own is shown meanwhile. */
const failed = ref(false);
const mine = computed(() => tab.value === 'mine' || failed.value);
/** What the public view has in the list's place says what the head is to be, also over the person's own view. */
const standing = shallowRef<PanelHead | null>(null);
provide(PANEL_HEAD, standing);
const routeBack = shallowRef<(() => void) | null>(null);
provide(PANEL_BACK, routeBack);
/** A previewed route's line goes to the warnings' code, and what is warned along it comes back (R52). */
provide(ROUTE_PREVIEW, props.ui);
const head = computed(() => (failed.value ? null : standing.value));
const tabPanel = computed(() => listShown.value && !head.value && !failed.value);
const preview = computed(() => head.value?.testid === 'route-preview-title');
const mounted = computed(() => !!shown.value);
/** A head has been up: the tabs then come back as the list does, from the left. */
const returning = ref(false);

const shared = computed(() => (state.account.kind === 'account' ? state.account.me.badges.shared_trips : 0));
const TABS = ['public', 'mine', 'favourites'] as const;
const tabs = useTemplateRef<HTMLElement>('tabs');
/** The chosen view, as the tabs say it: a view that could not be brought gives way to the person's own. */
const chosen = computed(() => (mine.value ? 'mine' : tab.value));
/** Where the bar under the words stands. It is drawn once that is known, so that it does not slide in from nowhere. */
const bar = shallowRef<{ x: number; y: number; width: number } | null>(null);
function place() {
    const tab = tabs.value?.querySelector<HTMLElement>('[aria-selected="true"]');
    bar.value = tab ? { x: tab.offsetLeft, y: tab.offsetTop + tab.offsetHeight - 1, width: tab.offsetWidth } : null;
}
watch([chosen, tabs, shared], place, { flush: 'post' });
// A font that arrives, larger text or a narrower panel: the words are elsewhere then.
const sized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
watch(
    tabs,
    (element) => {
        sized?.disconnect();
        if (!element) return;
        for (const each of [element, ...element.querySelectorAll('[role="tab"]')]) sized?.observe(each);
    },
    { flush: 'post' },
);
onBeforeUnmount(() => sized?.disconnect());
// A scrollbar that takes room (a mouse's, on most desktops) comes out of the lists' right padding (`map.css`), so that what is
// in a list ends where the field does.
watch(
    root,
    (panel) => {
        if (!panel) return;
        const list = panel.appendChild(document.createElement('div'));
        list.className = 'map-finder-scroll';
        panel.style.setProperty('--bar', `${list.offsetWidth - list.clientWidth}px`);
        list.remove();
    },
    { flush: 'post' },
);
/** The arrow keys, Home and End choose the other view and move the focus onto its tab. */
function tabKey(event: KeyboardEvent) {
    const at = TABS.indexOf(chosen.value);
    const to: Record<string, number> = {
        ArrowRight: (at + 1) % TABS.length,
        ArrowLeft: (at + TABS.length - 1) % TABS.length,
        Home: 0,
        End: TABS.length - 1,
    };
    const next = to[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tab.value = TABS[next]!;
    (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
}
watch(head, (now) => now && (returning.value = true));
// The card can appear before the route view has finished loading.
watch(
    [head, routeBack, () => routes.step],
    ([now, go, step]) => {
        props.ui.finderBack = go ?? (now ? () => now.go() : step !== 'map' && step !== 'list' ? selection.back : null);
    },
    { immediate: true },
);
/** When Back last took a step, on the events' own clock. */
let stepped = -Infinity;
watch(
    () => routes.returnedAt,
    (at) => (stepped = at),
);
// What is opened from the list since has a ✕ of its own, and a press on it is another one.
watch(head, (now, before) => now && !before && (stepped = -Infinity));
/** The second press of one does nothing at all: nor does it take the focus from where the first one left it. */
function second(event: MouseEvent) {
    if (secondPress(event, stepped)) event.preventDefault();
}
async function pressStar() {
    const said = await head.value?.star?.press();
    if (said) props.ui.say(said);
}
/** The chooser has one way back. A preview also has a separate close button. */
function back(event: MouseEvent) {
    if (secondPress(event, stepped)) return;
    stepped = event.timeStamp;
    head.value?.go();
    // The second half of a double click on Back can land on the tab that replaces it.
    if (event.detail) void nextTick(() => keepSecondPressFrom(event, tabs.value));
}
function cross(event: MouseEvent) {
    if (head.value && !preview.value) return back(event);
    if (secondPress(event, stepped)) return;
    keepFromMap(event);
    if (routes.list && routes.step !== 'list') {
        selection.hideList();
        focusTestId(routes.step === 'pick' ? 'map-finder-close' : 'route-preview-title');
        return;
    }
    props.ctl.openPanel('none');
}
/** The person's own view is before them: only then are its lists asked for, and what was shared marked seen. */
const openMine = computed(() => open.value && listShown.value && !small.value && tab.value === 'mine');
const guest = computed(() => state.account.kind === 'guest' || state.account.kind === 'deleted');
const query = ref('');
const search = useTemplateRef<HTMLInputElement>('search');
// Another search of one's own makes another list, which starts at its top.
const ownList = useTemplateRef<HTMLElement>('ownList');
watch(query, () => ownList.value && (ownList.value.scrollTop = 0), { flush: 'post' });
const close = useTemplateRef<HTMLButtonElement>('close');
/** The tabs go with a public view that cannot be brought: the focus on one of them goes to the ✕, which stays. */
function broughtNot(now: boolean) {
    if (now) {
        if (tabs.value?.contains(document.activeElement)) close.value?.focus();
        props.ui.previewRoute = null;
    }
    failed.value = now;
}

/**
 * The row's second line: "{place} · {length}"; a Nearby row's place is its distance from the person, a "Shared with me" row's the
 * name of who shared it, a quiet unfinished trip's when it was last heard from, any other's its date.
 */
function detailOf(row: FinderRow): string {
    if (row.startedAtMs === null) {
        const unavailable = t('map.finder.unavailable');
        return row.owner && row.owner !== row.name ? row.owner + ' · ' + unavailable : unavailable;
    }
    const length = row.distanceM === null ? '' : listDistanceText(row.distanceM, number);
    const place =
        row.owner !== null
            ? row.owner
            : row.heardAtMs !== null
              ? t('map.trips.last_heard', {
                    time: i18n.date(row.heardAtMs, { dateStyle: 'medium', timeStyle: 'short' }),
                })
              : row.awayM === null
                ? i18n.date(row.startedAtMs, { dateStyle: 'medium' })
                : t('map.finder.away', { distance: wayText(row.awayM, number) });
    return length ? `${place} · ${length}` : place;
}

interface Shown extends FinderRow {
    detail: string;
    drawing: string;
}
/** The rows that the search matches. Only they are drawn: a drawing goes through every point of its trip. */
const matching = (rows: FinderRow[]): Shown[] =>
    rows
        .map((row) => ({ row, detail: detailOf(row) }))
        .filter(({ row, detail }) => matchesSearch(query.value, `${row.name} ${detail}`))
        .map(({ row, detail }) => ({ ...row, detail, drawing: routePath(row.lines ?? row.picture ?? []) }));

interface Groups {
    nearby: Shown[];
    mine: Shown[];
    shared: Shown[];
    hasPosition: boolean;
    /** How many there are, whatever is searched for. */
    total: number;
}
const NO_GROUPS: Groups = { nearby: [], mine: [], shared: [], hasPosition: false, total: 0 };
// The groups are read from the model on every change of what it holds (its state is reactive and the device's trips are the
// controller's): a row that the search does not match is left out, and so is a group left with none. Nothing is read while the
// list is not drawn: a walk being recorded changes the trips all the time, also with the finder closed.
const groups = computed((): Groups => {
    if (!shown.value || !mine.value) return NO_GROUPS;
    void trips.state.ghosts;
    void trips.state.listed;
    void trips.state.shared;
    void trips.state.pictures;
    void trips.state.away;
    void state.trips;
    const all = trips.finderRows();
    return {
        nearby: matching(all.nearby),
        mine: matching(all.mine),
        shared: matching(all.shared),
        hasPosition: all.hasPosition,
        total: all.nearby.length + all.mine.length + all.shared.length,
    };
});
const NONE: PanelFavourites = { total: 0, shown: 0 };
const kept = shallowRef(NONE);
/** The favourites' group, while the route views it came with are there. */
const favourites = shallowRef<FavouritesGroup | null>(null);
const favQuery = ref('');
const words = withMessages(i18n, () => favourites.value?.texts ?? {});
const labels = computed(() => favourites.value && finderLabels(words));
const summary = computed(() => {
    if (!labels.value) return t('nav.find');
    if (tab.value === 'mine') return t('map.finder.tab_mine');
    if (tab.value === 'favourites') return labels.value.favourites;
    return [routeCount(words, routes.count), routes.activity].filter(Boolean).join(' · ');
});
watch([groups, query, () => routes.list, tab], () => {
    routes.own =
        routes.list && tab.value === 'mine' && query.value.trim()
            ? [...groups.value.nearby, ...groups.value.mine, ...groups.value.shared].map((row) => row.uuid)
            : undefined;
});
watch(tab, () => {
    if (routes.step !== 'list' && routes.list) selection.find();
});
const level = () => (routes.level === 'full' ? 'half' : 'full');
let drag: number | undefined;
let moved = false;
function gripDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return;
    drag = event.clientY;
    moved = false;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}
function gripUp(event: PointerEvent) {
    if (drag === undefined) return;
    const delta = event.clientY - drag;
    drag = undefined;
    if (Math.abs(delta) < 24) return;
    moved = true;
    routes.level =
        delta > 0 ? (routes.level === 'full' ? 'half' : 'small') : routes.level === 'small' ? 'half' : 'full';
}
function resize(event: MouseEvent) {
    if (!moved || !event.detail) routes.level = small.value ? 'half' : level();
    moved = false;
}
function grow(event: FocusEvent) {
    if (phone.value && (event.target as HTMLElement)?.matches('input[type=search]')) routes.level = 'full';
}
function brought(group: FavouritesGroup | null) {
    favourites.value = group;
    // What a group that has gone told is not counted, nor opened by Enter.
    if (!group) kept.value = NONE;
}
const shownCount = computed(() => groups.value.nearby.length + groups.value.mine.length + groups.value.shared.length);
const total = computed(() => groups.value.total);
/** "No routes nearby yet" is said when there is a position to be near, and no search is hiding the rows that are. */
const noneNearby = computed(
    () =>
        groups.value.hasPosition &&
        trips.state.finder === 'ready' &&
        groups.value.nearby.length === 0 &&
        query.value === '',
);

/**
 * How many rows a search leaves, for who does not see them: a moment after the last key, so that the typing is not talked over,
 * and nothing before there is a search.
 */
function useFound(typed: () => string, count: () => number, words: (count: number) => string) {
    const found = ref('');
    watch([typed, count], ([text, rows], _, cleanup) => {
        const pause = setTimeout(() => (found.value = text.trim() && words(rows)), SAID_AFTER_MS);
        cleanup(() => clearTimeout(pause));
    });
    return found;
}
const found = useFound(
    () => query.value,
    () => shownCount.value,
    (count) => {
        if (!count) return t('map.finder.empty');
        return count === 1 ? t('map.finder.found_one') : t('map.finder.found', { count: number(count) });
    },
);
// That none are left the favourites say themselves.
const foundKept = useFound(
    () => favQuery.value,
    () => kept.value.shown,
    (count) => (count ? routeCount(words, count) : ''),
);

/** The account's trips could not be read: said until they are, also while they are asked for again. */
const unread = ref(false);
watch(
    () => trips.state.finder,
    (finder) => finder !== 'loading' && (unread.value = finder === 'failed'),
);
/** Something is not in the lists that may be there: the person's own trips, or those of friends. */
const missing = computed(() => unread.value || trips.state.sharedUnread);
/** "Try again". The button goes with a good answer, and the field has the focus then. */
async function readAgain() {
    await trips.loadFinder(true);
    await nextTick();
    if (document.activeElement === document.body) search.value?.focus({ preventScroll: true });
}

// The map is told of the row that what points at it rests on, and of the line that row has: a trip that is not drawn is
// drawn from it, and nothing is asked of the server for a hover.
let resting: ReturnType<typeof setTimeout> | undefined;
/** The trip that is pointed at, and the button that is: a button that has left the page never says it was left. */
let held: { uuid: string; button: Element } | null = null;
function tell() {
    const { nearby, mine: own, shared } = groups.value;
    const row = held && [...nearby, ...own, ...shared].find((one) => one.uuid === held!.uuid);
    props.view.pointTrack(row ? { uuid: row.uuid, lines: row.lines } : null);
}
function point(uuid: string | null, button?: Element) {
    clearTimeout(resting);
    resting = setTimeout(() => {
        held = uuid && button?.isConnected ? { uuid, button } : null;
        tell();
    }, REST_MS);
}
/** The list is not before the person any more: at once, nothing of it stays in front. */
function letGo() {
    clearTimeout(resting);
    if (held === null) return;
    held = null;
    tell();
}
onBeforeUnmount(letGo);

/** A row was pressed (or Enter in the field): the trip's review opens over the map and the finder closes (R41). */
function openTrip(uuid: string) {
    void trips.openReview(uuid);
}
/** Enter in the field opens the first row (R39). */
function openFirst() {
    const first = [...groups.value.nearby, ...groups.value.mine, ...groups.value.shared].find((row) => row.openable);
    if (first) openTrip(first.uuid);
}

watch(openMine, (now, _, cleanup) => {
    if (!now) return letGo();
    cleanup(() => trips.cancelSeen());
    void trips.loadFinder();
});
// Once the list is drawn anew: a row that the search has taken, or that stands in another group as another button, is
// forgotten until it is pointed at again; one whose line has just come is told.
watch(
    groups,
    () => {
        if (held === null) return;
        if (!held.button.isConnected) held = null;
        tell();
    },
    { flush: 'post' },
);
// A row that moves to another group, as when its line comes, is another button there: the focus goes along.
let focused: string | undefined;
watch(groups, () => (focused = root.value?.querySelector<HTMLElement>('.map-trip:focus')?.dataset.testid));
watch(groups, () => focused && document.activeElement === document.body && focusTestId(focused), { flush: 'post' });
watch(() => state.account.owner, letGo);
watch(mounted, (now) => {
    // Closed: the next opening starts with an empty search and asks for the public view anew.
    if (!now) {
        query.value = favQuery.value = '';
        failed.value = false;
        returning.value = false;
        props.ui.linkRoute = null;
        props.ui.previewRoute = null;
        return;
    }
    // From 920 px the field has the focus when the panel opens; on a phone it has not (the keyboard would cover the list).
    void nextTick(() => matchMedia('(min-width: 920px)').matches && search.value?.focus());
});
// Shown before `/account/me` answered, the view asked the server for nothing and would say there are no trips: ask then.
watch(
    () => state.account.kind === 'account',
    (confirmed) => confirmed && openMine.value && void trips.loadFinder(),
);
</script>

<template>
    <section
        v-if="mounted"
        v-show="shown"
        ref="root"
        class="map-finder"
        :class="{ 'route-only': !listShown, 'route-beside': listShown && shown !== 'list' }"
        :data-step="shown"
        :data-height="shape?.height || undefined"
        :inert="!open"
        data-testid="map-finder"
        @focusin="grow"
        :data-small="small || undefined"
        :aria-label="t('nav.find')"
    >
        <div v-if="small" class="route-summary">
            <button
                type="button"
                data-testid="route-handle"
                class="route-small"
                @pointerdown="gripDown"
                @pointerup="gripUp"
                @click="resize"
            >
                {{ summary }}
            </button>
            <button
                type="button"
                class="square"
                data-testid="map-finder-close"
                :aria-label="t('nav.close')"
                @click="cross"
            >
                <AppIcon name="x" :size="22" />
            </button>
        </div>
        <button
            v-if="listShown && phone && !small && favourites"
            type="button"
            class="route-grip"
            data-testid="route-handle"
            :aria-expanded="routes.level === 'full'"
            :aria-label="labels?.size"
            @pointerdown="gripDown"
            @pointerup="gripUp"
            @pointercancel="drag = undefined"
            @click="resize"
        ></button>
        <div v-show="listShown && !small" class="map-finder-title">
            <button
                v-if="head && preview"
                type="button"
                class="square route-back comes from-right"
                :data-testid="head.back"
                :title="head.label"
                @mousedown="second"
                @click="back"
            >
                <AppIcon name="chevron-right" :size="22" /><span>{{ head.word }}</span>
            </button>
            <h2 v-else-if="head" class="comes from-right" tabindex="-1" :data-testid="head.testid">{{ head.title }}</h2>
            <!-- Without the public view there is nothing to choose between: the panel says what it is. -->
            <h2 v-else-if="failed">{{ t('nav.find') }}</h2>
            <template v-else>
                <h2 class="sr-only" tabindex="-1">{{ t('nav.find') }}</h2>
                <div
                    ref="tabs"
                    class="map-finder-tabs"
                    :class="{ 'comes from-left': returning }"
                    role="tablist"
                    :aria-label="t('map.finder.tab_label')"
                    data-testid="route-tabs"
                    @keydown="tabKey"
                >
                    <button
                        id="map-finder-tab-public"
                        type="button"
                        role="tab"
                        aria-controls="map-finder-view"
                        :aria-selected="chosen === 'public'"
                        :tabindex="chosen === 'public' ? 0 : -1"
                        data-testid="route-tab-public"
                        @click="tab = 'public'"
                    >
                        {{ t('map.finder.tab_public') }}
                    </button>
                    <button
                        id="map-finder-tab-mine"
                        type="button"
                        role="tab"
                        aria-controls="map-finder-view"
                        :aria-selected="chosen === 'mine'"
                        :tabindex="chosen === 'mine' ? 0 : -1"
                        data-testid="route-tab-mine"
                        @click="tab = 'mine'"
                    >
                        {{ t('map.finder.tab_mine') }}
                        <template v-if="shared">
                            <span class="map-badge" data-testid="route-tab-badge" aria-hidden="true">{{
                                badgeText(shared)
                            }}</span>
                            <span class="sr-only">, {{ waitingText(i18n, shared) }}</span>
                        </template>
                    </button>
                    <button
                        v-if="favourites"
                        id="map-finder-tab-favourites"
                        type="button"
                        role="tab"
                        aria-controls="map-finder-view"
                        :aria-selected="chosen === 'favourites'"
                        :tabindex="chosen === 'favourites' ? 0 : -1"
                        data-testid="route-tab-favourites"
                        @click="tab = 'favourites'"
                    >
                        {{ labels?.favourites }}
                    </button>
                    <span
                        v-if="bar"
                        class="map-finder-bar"
                        aria-hidden="true"
                        :style="{ translate: `${bar.x}px ${bar.y}px`, scale: `${bar.width / 100} 1` }"
                    ></span>
                </div>
            </template>
            <button
                v-if="head?.star"
                type="button"
                class="square route-star comes"
                data-testid="route-favourite"
                :aria-pressed="head.star.on"
                :aria-label="head.star.name"
                :title="head.star.label"
                @click="pressStar"
            >
                <AppIcon name="star" :size="22" />
            </button>
            <button
                v-if="head?.more"
                type="button"
                class="square comes"
                data-testid="route-more"
                aria-haspopup="dialog"
                :aria-expanded="head.more.open"
                :aria-label="head.more.label"
                :title="head.more.label"
                @click="head.more.press($event.currentTarget as Element)"
            >
                <AppIcon name="ellipsis" :size="22" />
            </button>
            <button
                ref="close"
                type="button"
                class="square"
                :data-testid="
                    head && !preview
                        ? head.back
                        : routes.step === 'list' && !small
                          ? 'map-finder-close'
                          : 'route-list-close'
                "
                :aria-label="head && !preview ? head.label : t('nav.close')"
                :title="head && !preview ? head.label : undefined"
                @mousedown="second"
                @click="cross"
            >
                <AppIcon name="x" :size="22" />
            </button>
        </div>

        <!-- What the tabs choose between. A route or a choice of routes stands here without them. -->
        <div
            v-show="!small"
            id="map-finder-view"
            class="map-finder-view"
            :role="tabPanel ? 'tabpanel' : undefined"
            :aria-labelledby="tabPanel ? `map-finder-tab-${chosen}` : undefined"
        >
            <RouteHost
                :ctl="ctl"
                :view="view"
                :open="open"
                :tab="tab"
                :link-route="ui.linkRoute"
                @failed="broughtNot"
                @brought="brought"
                @preview="(id) => (ui.previewRoute = id)"
            />

            <div
                v-if="favourites && chosen === 'favourites'"
                :hidden="!listShown"
                class="map-finder-mine comes"
                data-testid="route-favourites-view"
            >
                <div class="map-finder-top">
                    <label class="control map-finder-field map-finder-find">
                        <AppIcon name="search" :size="19" />
                        <span class="sr-only">{{ labels?.search }}</span>
                        <input
                            type="search"
                            v-model="favQuery"
                            data-testid="route-favourite-search"
                            :placeholder="labels?.search"
                            autocomplete="off"
                            spellcheck="false"
                            @keydown.enter="kept.openFirst?.()"
                        />
                    </label>
                </div>
                <p class="sr-only" role="status" data-testid="route-favourites-found">{{ foundKept }}</p>
                <div class="map-finder-scroll">
                    <FavouritesHost
                        v-if="favourites"
                        :group="favourites"
                        :ctl="ctl"
                        :ui="ui"
                        :query="favQuery"
                        @told="(told: PanelFavourites) => (kept = told)"
                    />
                </div>
            </div>
            <div v-if="mine" class="map-finder-mine comes" :hidden="!listShown" data-testid="map-finder-mine-view">
                <div class="map-finder-top">
                    <div class="control map-finder-field">
                        <label class="map-finder-find">
                            <AppIcon name="search" :size="19" />
                            <span class="sr-only">{{ labels?.mine ?? t('map.finder.search') }}</span>
                            <input
                                ref="search"
                                v-model="query"
                                type="search"
                                data-testid="map-finder-search"
                                :placeholder="labels?.mine ?? t('map.finder.search')"
                                autocomplete="off"
                                class="keeper-ignore"
                                data-1p-ignore="true"
                                data-bwignore="true"
                                data-lpignore="true"
                                spellcheck="false"
                                @keydown.enter="openFirst"
                            />
                        </label>
                    </div>
                </div>

                <p class="sr-only" role="status" data-testid="map-finder-found">{{ found }}</p>
                <div ref="ownList" class="map-finder-scroll">
                    <div v-if="guest" class="map-ask" data-testid="map-finder-signin">
                        <p>{{ t('map.trips.guest_note') }}</p>
                        <a class="btn primary" :href="path('/logg-inn')">{{ t('map.trips.signin') }}</a>
                    </div>

                    <div v-if="missing" data-testid="map-finder-unread">
                        <p class="map-empty" role="status">
                            {{ unread ? t('map.finder.unread') : t('map.finder.shared_unread') }}
                        </p>
                        <button type="button" class="map-add" data-testid="map-finder-retry" @click="readAgain">
                            {{ t('map.note.tiles_retry') }}
                        </button>
                    </div>
                    <FinderGroup
                        v-if="groups.nearby.length"
                        :heading="t('map.finder.nearby')"
                        :rows="groups.nearby"
                        testid="map-finder-nearby"
                        list
                        @open="openTrip"
                        :lifted="view.pointed"
                        @point="point"
                    />
                    <p v-else-if="noneNearby" class="map-empty" data-testid="map-finder-none-nearby">
                        {{ t('map.finder.none_nearby') }}
                    </p>
                    <FinderGroup
                        v-if="groups.mine.length"
                        :heading="t('map.tracks.switch')"
                        :rows="groups.mine"
                        testid="map-finder-mine"
                        :list="!groups.nearby.length"
                        @open="openTrip"
                        :lifted="view.pointed"
                        @point="point"
                    />
                    <FinderGroup
                        v-if="groups.shared.length"
                        :heading="t('map.finder.shared')"
                        :rows="groups.shared"
                        testid="map-finder-shared"
                        :list="!groups.nearby.length && !groups.mine.length"
                        @open="openTrip"
                        :lifted="view.pointed"
                        @point="point"
                    />

                    <p v-if="shownCount === 0 && total > 0" class="map-empty" data-testid="map-finder-empty">
                        {{ t('map.finder.empty') }}
                    </p>
                    <!-- Not before the lists have come: on a slow connection that is a while. -->
                    <p
                        v-else-if="total === 0 && !noneNearby && !missing && trips.state.finder !== 'loading'"
                        class="map-empty"
                    >
                        {{ t('map.trips.empty') }}
                    </p>

                    <button
                        type="button"
                        class="map-add"
                        data-testid="map-finder-add"
                        @click="ui.say(t('map.note.not_ready'), 'map-note-not-ready')"
                    >
                        <AppIcon name="file-plus-2" :size="20" />{{ t('map.finder.add') }}
                    </button>
                    <p class="map-small" data-testid="map-finder-add-note">{{ t('map.finder.add_note') }}</p>
                </div>
            </div>
        </div>
    </section>
</template>
