<script setup vapor lang="ts">
// The finder (`map-finder`), opened by Find routes in the bar or by the address `/kart#find`: a panel under the map on
// a phone, a column beside it from 744 px (the layout is `map.css`). It slides in from the edge it stands at, and out
// again. Full screen slides it out too, and it comes back as it was, with its search text (R38). The head has the two
// views as tabs, with a bar under the chosen one, and a ✕; the panel's own heading is for a screen reader alone. The
// views: "Routes" (public, first; `RouteHost.vue` brings it when the finder first opens) and "Mine and shared", which
// is here: a search field that filters the rows by name as you type (R39: accents and case ignored, every word must be
// in the row; Enter opens the first), then the groups: "Nearby · 10 km" (the trips whose line comes within 10 km of the
// position, nearest first), "My tracks" (the rest of the account's trips and the device's, newest first) and "Shared
// with me" (what friends shared, the unseen first and then newest share first, the sharer's name where the others have
// a date; showing this view asks for the list and marks it seen, which clears the badges: `Trips.loadFinder`. Nothing
// of it is asked for while the public view is the one shown). A group with no rows is not drawn. Every row has a
// drawing of its route, its name and "{place} · {length}", and is a button that opens the review (R41); the walk being
// recorded is a row too, a button that is disabled (it has no review to open). A row under the pointer or with the
// focus brings its trip forward on the map and the others step back, and a trip under the pointer on the map lifts its
// row (`map/track-pointing.ts`). Under the groups "Add GPX tracks" answers "not ready yet" (R40). A guest is told what
// signing in is for (R10). The finder closes from its button, from Escape (the screen's handler), when a walk starts
// and when a row opens the review. Which view is chosen is remembered while the page lives. The head and each view's
// field stand still while the list under them scrolls.
//
// The panel has one head. While a marked route's preview, or the list to choose one from, stands in the list's place, its title
// stands where the tabs do. Back and Escape return one step. Closing a preview leaves its line on the map and a
// button with its name to open the details again.
// "Mine and shared" has the favourite marked routes first (`FavouritesHost.vue`); one that is pressed shows its preview over
// that view, which stays as it is under it.
import { computed, nextTick, onBeforeUnmount, provide, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import type { MapView } from '../../map/view';
import { REST_MS, useLeaving } from '../../motion';
import type { Controller } from '../../record/controller';
import { badgeText, listDistanceText, matchesSearch, wayText } from '../../record/format';
import { routePath } from '../../trips/geometry';
import type { FinderRow } from '../../trips/types';
import AppIcon from '../ui/AppIcon.vue';
import { keepFromMap, keepSecondPressFrom, secondPress } from './double-press';
import FavouritesHost from './FavouritesHost.vue';
import FinderGroup from './FinderGroup.vue';
import { PANEL_HEAD, PANEL_SHEET, type PanelFavourites, type PanelHead } from './panel-head';
import type { FavouritesGroup } from './route-finder-source';
import RouteHost from './RouteHost.vue';
import { focusTestId, ROUTE_PREVIEW, waitingText, type ScreenUi } from './screen';

const props = defineProps<{ ctl: Controller; ui: ScreenUi; view: MapView }>();
const i18n = useI18n();
const { t, number, path } = i18n;

const state = props.ctl.state;
const trips = props.ctl.trips;
const root = useTemplateRef<HTMLElement>('root');
/** Drawn from when it is opened until it has slid out; in full screen it is out and waits. */
const { shown } = useLeaving(() => state.panel === 'finder', root);
/** The person has it before them. */
const open = computed(() => state.panel === 'finder' && !props.ui.fullscreen);
const tab = ref<'public' | 'mine'>('public');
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
const sheet = shallowRef<(() => void) | null>(null);
provide(PANEL_SHEET, sheet);
/** A previewed route's line goes to the warnings' code, and what is warned along it comes back (R52). */
provide(ROUTE_PREVIEW, props.ui);
const head = computed(() => (failed.value ? null : standing.value));
const preview = computed(() => head.value?.testid === 'route-preview-title');
/** Keep the owner of the chosen line mounted while its panel is out of sight. */
const collapsed = ref(false);
const mounted = computed(() => !!shown.value || collapsed.value);
watch(
    [
        () => state.panel,
        () => trips.state.follow?.uuid,
        () => trips.state.review,
        () => state.recorder.phase,
        () => head.value?.clear,
    ],
    ([panel, follow, review, phase, clear], [before, previous]) => {
        if (panel === 'finder' && collapsed.value) focusTestId('route-preview-title');
        collapsed.value =
            panel !== 'finder' &&
            (before === 'finder' || collapsed.value) &&
            !!clear &&
            phase === 'idle' &&
            !review &&
            (!follow || follow === previous);
    },
);
const chip = useTemplateRef<HTMLElement>('chip');
const { shown: selection, leaving: fading } = useLeaving(
    () =>
        collapsed.value &&
        !props.ui.fullscreen &&
        !props.ui.weatherOpen &&
        !props.ui.layersOpen &&
        !state.placing &&
        head.value,
    chip,
);
/** Clear only the preview. Unmounting disposes its layer without restoring the list's old camera. */
function clearSelection(event: MouseEvent) {
    keepFromMap(event);
    collapsed.value = false;
    focusTestId('map-find');
}
/** A head has been up: the tabs then come back as the list does, from the left. */
const returning = ref(false);

const shared = computed(() => (state.account.kind === 'account' ? state.account.me.badges.shared_trips : 0));
const TABS = ['public', 'mine'] as const;
const tabs = useTemplateRef<HTMLElement>('tabs');
/** The chosen view, as the tabs say it: a view that could not be brought gives way to the person's own. */
const chosen = computed(() => (mine.value ? 'mine' : 'public'));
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
    const to: Record<string, number> = { ArrowRight: 1 - at, ArrowLeft: 1 - at, Home: 0, End: 1 };
    const next = to[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tab.value = TABS[next]!;
    (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
}
watch(head, (now) => now && (returning.value = true));
// Escape on the screen takes the same step (`MapScreen.vue`): the focus is not always in the panel.
watch([head, sheet], ([now, close]) => (props.ui.finderBack = now ? () => now.go() : close), { immediate: true });
/** When Back last took a step, on the events' own clock. */
let stepped = -Infinity;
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
    props.ctl.openPanel('none');
}
/** The person's own view is before them: only then are its lists asked for, and what was shared marked seen. */
const openMine = computed(() => open.value && mine.value);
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
function brought(group: FavouritesGroup | null) {
    favourites.value = group;
    // What a group that has gone told is not counted, nor opened by Enter.
    if (!group) kept.value = NONE;
}
const shownCount = computed(
    () => groups.value.nearby.length + groups.value.mine.length + groups.value.shared.length + kept.value.shown,
);
const total = computed(() => groups.value.total + kept.value.total);
/** "No routes nearby yet" is said when there is a position to be near, and no search is hiding the rows that are. */
const noneNearby = computed(
    () =>
        groups.value.hasPosition &&
        trips.state.finder === 'ready' &&
        groups.value.nearby.length === 0 &&
        query.value === '',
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
    if (kept.value.openFirst) return kept.value.openFirst();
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
        query.value = '';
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
    <div
        v-if="selection"
        ref="chip"
        class="route-selected glass comes from-above"
        :inert="fading"
        :style="{ '--beside': ui.weatherWidth ? `${ui.weatherWidth + 8}px` : '0px' }"
    >
        <button
            type="button"
            data-testid="route-selected-open"
            :title="selection.title"
            @click="ctl.openPanel('finder')"
        >
            <AppIcon name="route" />
            <span>{{ selection.title }}</span>
        </button>
        <button
            type="button"
            class="square"
            data-testid="route-selected-clear"
            :aria-label="selection.clear"
            :title="selection.clear"
            @click="clearSelection"
        >
            <AppIcon name="x" />
        </button>
    </div>
    <section
        v-if="mounted"
        v-show="shown"
        ref="root"
        class="map-finder"
        :inert="!open"
        data-testid="map-finder"
        :aria-label="t('nav.find')"
    >
        <div class="map-finder-title">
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
                :aria-label="head.star.label"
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
                :data-testid="head && !preview ? head.back : 'map-finder-close'"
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
            id="map-finder-view"
            class="map-finder-view"
            :role="head || failed ? undefined : 'tabpanel'"
            :aria-labelledby="head || failed ? undefined : `map-finder-tab-${chosen}`"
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

            <div v-if="mine" class="map-finder-mine comes" :hidden="!!head" data-testid="map-finder-mine-view">
                <div class="map-finder-top">
                    <div class="control map-finder-field">
                        <label class="map-finder-find">
                            <AppIcon name="search" :size="19" />
                            <span class="sr-only">{{ t('map.finder.search') }}</span>
                            <input
                                ref="search"
                                v-model="query"
                                type="search"
                                data-testid="map-finder-search"
                                :placeholder="t('map.finder.search')"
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

                <div ref="ownList" class="map-finder-scroll">
                    <div v-if="guest" class="map-ask" data-testid="map-finder-signin">
                        <p>{{ t('map.trips.guest_note') }}</p>
                        <a class="btn primary" :href="path('/logg-inn')">{{ t('map.trips.signin') }}</a>
                    </div>

                    <FavouritesHost
                        v-if="favourites"
                        :group="favourites"
                        :ctl="ctl"
                        :ui="ui"
                        :query="query"
                        @told="(told: PanelFavourites) => (kept = told)"
                    />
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
