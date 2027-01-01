<script lang="ts">
// The favourites' group of "Mine and shared" is of this chunk, and `map/RouteHost.vue` takes it from here with the views.
export { default as Favourites } from './RouteFavourites.vue';
// The followed route keeps its interactive chart after this finder closes, including offline.
export { default as Profile } from './RouteProfile.vue';
</script>

<script setup vapor lang="ts">
// Public search, favourite previews and the selected trail. The map owns the lines independently.
// This chunk mounts only when somebody asks for a list, a card or a route link.
import type { Controller } from '../../record/controller';
import { routeSelection, type RouteTab } from '../../routes/selection';
import {
    computed,
    inject,
    markRaw,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowReactive,
    shallowRef,
    useTemplateRef,
    watch,
    watchEffect,
} from 'vue';
import '../../../css/route-finder.css';
import { useI18n } from '../../i18n';
import type { Spot } from '../../map/route-layer';
import type { MapView } from '../../map/view';
import { PANE_MS, reducedMotion, REST_MS, useLeaving } from '../../motion';
import { hasLines, isFollowReason, type SearchResult, type Activity } from '../../routes/contract';
import { creditOf, mapCredit } from '../../routes/credit';
import {
    durationText,
    walkingMinutes,
    askedText,
    followFacts,
    pathTitle,
    routeMetres,
    rowOf,
    titleOf,
    wayOf,
    whyNot,
} from '../../routes/describe';
import { GUEST } from '../../record/types';
import { openRouteClient } from '../../routes/discovery';
import { favouritesOf, openers, type Trouble } from '../../routes/favourites';
import { linesOf, marksOf, outingOf, routeOf } from '../../routes/follow';
import { ACTIVITIES, createRouteFinder, isListed, TEXT_MAX, type Block, type Problem } from '../../routes/finder';
import { searchGround } from '../../routes/ground';
import { lineOf, type Line } from '../../routes/line';
import { closeWhenLeft } from '../map/dismiss';
import { PANEL_BACK, type PanelStar } from '../map/panel-head';
import { ROUTE_PREVIEW, type LinkedRoute } from '../map/screen';
import AppIcon from '../ui/AppIcon.vue';
import RouteCard from './RouteCard.vue';
import RouteCredit from './RouteCredit.vue';
import RouteHead from './RouteHead.vue';
import RoutePreview from './RoutePreview.vue';
import { cut, followedId, lookedAt } from '../../routes/parts';
import { onRouteDecided } from '../../routes/decided';
import RouteRow from './RouteRow.vue';
import { matchesSearch } from '../../record/format';
import { routesInReview } from '../../routes/in-review';
import '../../../css/community-finder.css';
import type { RouteSource } from '../../routes/client';

const props = defineProps<{
    ctl: Controller;
    view: MapView;
    tab: RouteTab;
    /** The finder is before the person (open, and not behind full screen). */
    open: boolean;
    /** A public route or outing id requested by a `/kart` view link (`r=`), or `{ id: null, seq }` to clear an open
     * preview. */
    linkRoute?: LinkedRoute | null;
}>();
const emit = defineEmits<{
    /** Reports the public route or outing UUID currently previewed on screen, or `null` when none. */
    preview: [id: string | null];
}>();

const i18n = useI18n();
const { t, number, date } = i18n;
const app = props.ctl.state;

// The list and the card share a client. Only the list may start a search.
const client = openRouteClient(props.ctl);
const selection = routeSelection(props.ctl);
const routes = selection.state;
const publicList = () => props.open && routes.list && props.tab === 'public' && !props.ctl.trips.state.follow;
const opened = computed(() => routes.step === 'open');
const hit = computed(selection.current);
/**
 * The map stands still while the panel slides in beside it or under it, so what it showed before is what it shows now with
 * the panel's share put back.
 */
function before() {
    const view = props.view.box;
    const map = props.view.live()?.map?.getContainer?.().getBoundingClientRect();
    const panel = document.querySelector('.map-finder')?.getBoundingClientRect();
    if (!view || !map?.width || !map.height || !panel) return null;
    const across = panel.right <= map.left + 1 ? panel.width / map.width : 0;
    const under = panel.top >= map.bottom - 1 ? panel.height / map.height : 0;
    const west = view.west - (view.east - view.west) * across;
    const south = view.south - (view.north - view.south) * under;
    return { ...view, west, south };
}
const area = searchGround(props.view, () => routes.step === 'list', before);
watch([() => props.view.box, () => props.view.staging], area.settled, { immediate: true });
const reviews = routesInReview(props.ctl, client.may);
const model = createRouteFinder({
    client,
    review: reviews.open,
    map: {
        view: area.now,
        before,
        // In the edge that is left of a covered map nobody looks for a place.
        keep: (place) => area.covered() || routes.layer?.centre(place),
        coming: (keep) => {
            const box = routes.layer?.coming(keep) ?? null;
            return box && area.covered() ? area.now() : box;
        },
        // A search has passed the gate: the paths are asked about again. It does nothing while there are none.
        admitted: () => routes.layer?.searched(),
        moving: () => props.view.staging || !!props.view.live()?.map?.isMoving?.(),
    },
    released: () => up,
    asked: (text) => askedText(text, i18n),
    following: () => app.locate === 'follow',
    position: () => app.position,
    follow: {
        start: props.ctl.trips.startFollowOuting,
        // The panel may be on its way out already, with this still in the page.
        wanted: () => app.panel === 'finder' && props.open && opened.value && inView.value,
        outing: async (core, line, preview) => {
            const { part } = state;
            const told = {
                name: titleOf(state.selected && isListed(state.selected) ? state.selected : preview.result, i18n),
                facts: followFacts(preview, line, i18n),
                credit: preview.community ? t('routes.community.walkers') : mapCredit(t('routes.credit.processed')),
            };
            // Of a part too it is the whole route's ground.
            const ground = (state.preview ?? preview).result.bounds;
            if (preview.result.kind !== 'route') {
                const marks = marksOf(preview.result, t);
                return hasLines(line) ? null : outingOf(core, line, preview, { ...told, marks });
            }
            const found = hasLines(line)
                ? await linesOf(core, line, preview, ground, told)
                : await routeOf(core, line, preview, told, t);
            // One part of a route is told apart from the others of it.
            return found && { ...found, id: followedId(found.id, part) };
        },
    },
});
const state = model.state;
routes.singleWalker = () => {
    const preview = state.preview;
    if (!opened.value || hit.value || preview?.waiting || !preview?.result.community_revision) return;
    return preview.result;
};
/** This view is before the person: its list on the public tab, or a preview, which a favourite opens from the other. */
const inView = computed(
    () => props.tab === 'public' || (routes.step !== 'list' && routes.step !== 'map') || !!state.selected,
);
/** A list can stand beside a card. Selecting its row leaves the group at the previous map press. */
function selectRow(id: string, title?: string) {
    if (hit.value) selection.openSingle();
    model.select(id, title, title !== undefined);
}
/** A favourite opens what its row shows. */
const opener = (id: string, title: string) => selectRow(id, title);
openers.set(props.ctl, opener);
onBeforeUnmount(() => openers.get(props.ctl) === opener && openers.delete(props.ctl));
/** What is looked at: the route or outing that is chosen, or the part of it that is (`routes/parts.ts`). */
const looked = computed(() => state.preview && lookedAt(state.preview, state.part));
// The card and details use one sample, even after paging away and back. A replaced preview naturally
// drops its sample. Branches, ferries and published walks with their own figures need no terrain reads.
type Terrain = { heights: number[]; climb?: number };
const samples = new WeakMap<object, Terrain>();
const ground = shallowRef<Terrain>();
const estimate = computed(() => {
    const route = looked.value?.result;
    const metres = route?.total_m ?? route?.length_m;
    const climb = ground.value?.climb;
    if (!metres || climb == null || route?.activity !== 'walking') return;
    return durationText(walkingMinutes(metres, climb), number);
});
watch(
    [looked, () => props.open, () => app.recorder.phase],
    async ([preview, visible, phase], _, cleanup) => {
        ground.value = undefined;
        if (
            !visible ||
            phase !== 'idle' ||
            !preview ||
            preview.community ||
            preview.waiting ||
            preview.result.crossing ||
            !['line', 'loop'].includes(preview.result.shape)
        )
            return;
        const tile = props.view.live()?.fetchTerrain;
        const lines = preview.preview.lines;
        if (!tile || lines.length !== 1) return;
        const cached = samples.get(lines);
        if (cached) {
            ground.value = cached;
            return;
        }
        let stopped = false;
        cleanup(() => {
            stopped = true;
        });
        try {
            const { terrainProfile } = await import('../../routes/follow-profile');
            const heights = await terrainProfile(
                lines,
                preview.result.finish === 'return_same_way',
                () => stopped,
                tile,
            );
            if (stopped || heights.length < 2) return;
            const { recordCore } = await import('../../record/core');
            const core = await recordCore();
            if (stopped) return;
            const terrain = { heights, climb: core.ascent([heights]) ?? undefined };
            samples.set(lines, terrain);
            ground.value = terrain;
        } catch {
            // Missing terrain or a disabled WebAssembly runtime leaves the known length and actions available.
        }
    },
    { immediate: true },
);
state.activities = routes.activities;
let gone = false;
let handledLinkSeq = 0;
watch(
    () => [props.linkRoute, app.ready, props.open, props.tab, app.recorder.phase === 'idle'] as const,
    ([link, ready, open, tab, idle]) => {
        if (!link || link.seq === handledLinkSeq) return;
        if (link.id === null) {
            // A camera alone returns to the map or the existing list. Only an explicit list sends the view.
            if (routes.step !== 'list' && routes.step !== 'map') {
                if (routes.list) selection.find();
                else selection.close();
            }
            handledLinkSeq = link.seq;
            if (state.selected) model.back();
            return;
        }
        if (!ready || !open || tab !== 'public' || !idle) return;
        handledLinkSeq = link.seq;
        if (link.frame) props.ctl.releaseFollow();
        selection.openSingle();
        model.selectExact(link.id);
    },
    { immediate: true },
);
const waitingRow = () => !!state.selected && isListed(state.selected) && !!state.selected.waiting;
const shownPreviewId = computed(() => {
    if (!inView.value || !opened.value) return null;
    if (state.preview) return state.preview.result.id;
    // Hold a view link's `r=` id while its preview is still loading so an early `moveend` does not drop `r=`.
    if (state.selected && !state.framePreview && state.previewStatus === 'loading') return state.selected.id;
    return null;
});
watch(
    shownPreviewId,
    (id) => {
        app.openRoute = id ?? undefined;
        // The address of one in review would open nothing for anybody else.
        emit('preview', state.preview?.waiting || waitingRow() ? null : id);
    },
    { immediate: true },
);
onBeforeUnmount(
    onRouteDecided(({ id, polled }) => {
        if (reviews.rows.value.some((one) => one.id === id)) void readReviews();
        else if (!polled && id === shownPreviewId.value) void model.refresh();
    }),
);
/**
 * What waits for a reviewer is read as the public view comes before the person, and again when an admin's count of it changes.
 * What was approved meanwhile is found among the public ones before it goes from here.
 */
const readReviews = () =>
    reviews.load(async (decided) => {
        const { selected, preview } = state;
        // Remove private map pages as soon as the queue excludes them, before waiting for a public search.
        if (routes.hits.some((hit) => hit.waiting && decided.some(({ id }) => id === hit.id)))
            return selection.withdraw();
        if (preview?.waiting && decided.some(({ id }) => id === selected?.id)) await model.refresh();
        await model.renew();
    });
watch(reviews.rows, (rows) => {
    state.inReview = rows;
    // A private page, including one behind another page, cannot outlive its row in the review queue.
    if (
        routes.hits.some(
            (hit) =>
                hit.waiting &&
                !rows.some((row) => row.id === hit.id && row.community_revision === hit.community_revision),
        )
    )
        selection.withdraw();
});
/** An admin decided on the one on show. Where the sender has sent another version since, that is what is to be read. */
async function decidedHere(stale: boolean) {
    await readReviews();
    if (stale && state.preview?.waiting && reviews.rows.value.some(({ id }) => id === state.selected?.id))
        model.retry();
}
watch(
    () => {
        const { account } = app;
        if (!app.ready || account.kind !== 'account') return null;
        const asks = publicList() && app.recorder.phase === 'idle';
        return [
            account.owner,
            asks,
            account.me.admin === true && account.me.badges?.pending_reviews,
            account.me.admin === true,
        ] as const;
    },
    (now, before) => {
        if (now?.[0] !== before?.[0] || now?.[3] !== before?.[3]) {
            reviews.forget();
            if (routes.hits.some((item) => item.waiting) || state.preview?.waiting || waitingRow())
                selection.withdraw();
        }
        if (now?.[1] && now.join() !== before?.join()) void readReviews();
    },
    { immediate: true },
);
/** The account was told of something, which for a sender can be a decision. */
const hinted = () => reviews.rows.value.length && onShow() && void readReviews();
window.addEventListener('turlink:shares', hinted);
const online = () => reviews.unread() && onShow() && void readReviews();
window.addEventListener('online', online);
onBeforeUnmount(() => {
    window.removeEventListener('online', online);
    window.removeEventListener('turlink:shares', hinted);
    reviews.forget();
});
/** Those that match what is asked for, less any that the public list has by now. */
const inReview = computed(() => {
    if (state.source === 'catalogue') return [];
    const found = new Set(state.results?.map(({ id }) => id));
    return state.inReview.filter(
        (one) =>
            !found.has(one.id) &&
            state.activities.includes(one.activity) &&
            matchesSearch(state.text, titleOf(one, i18n)),
    );
});
/** The list has those that the map shows, or with a name typed all of them. */
const listedReviews = computed(() => {
    const box = area.now();
    if (state.text.trim() || !box) return inReview.value;
    return inReview.value.filter(
        ({ bounds: [west, south, east, north] }) =>
            west <= box.east && east >= box.west && south <= box.north && north >= box.south,
    );
});
const beside = inject(ROUTE_PREVIEW, null);
/** Leave the preview in place behind the normal Friends dialog. Only the form's submit sends a request. */
function addAuthor(username: string) {
    if (!beside || app.account.kind !== 'account' || app.recorder.phase !== 'idle') return;
    beside.friendsOpener = 'route-more';
    beside.friendDraft = username;
    beside.friendsOpen = true;
}
/**
 * The line of what is previewed, or of the part that is looked at, for the warnings along it (R52): the whole line once it is
 * here, until then the preview's coarse one, which can tell of a warning it runs into but not that there is none.
 */
const routeLine = computed(() => {
    const preview = looked.value;
    if (!props.open || !opened.value || !beside?.warnings || !preview) return null;
    const { full, fullCounts, part } = state;
    const whole = full && (part === null ? full : fullCounts && cut(full, fullCounts)[part]);
    // Raw, so that the tens of thousands of points are not read through the screen's reactive state.
    return markRaw({
        lines: whole || preview.preview.lines,
        whole: !!whole,
        // A whole line with no word of which lines are the part's gives no line of the part's.
        lost: state.fullLost || (!!full && !whole),
    });
});
watch(routeLine, (line) => beside && (beside.routeLine = line), { immediate: true });
onBeforeUnmount(() => {
    gone = true;
    app.openRoute = undefined;
    emit('preview', null);
    if (beside) beside.routeLine = beside.startAt = null;
    routes.filters = null;
    routes.onPart = null;
    routes.singleWalker = null;
    routes.layer?.spots([]);
    routes.layer?.lift([]);
    routes.layer?.hush(false);
    model.dispose();
    client.dispose();
});

const field = useTemplateRef<HTMLInputElement>('field');
const root = useTemplateRef<HTMLElement>('root');

// The favourites are asked for when the finder opens, never with the page: once it is known whose they are, and outside a
// walk.
const favourites = favouritesOf(props.ctl);
watch(
    () => app.ready && app.recorder.phase === 'idle' && `${app.account.kind} ${app.account.owner}`,
    (now) => now && void favourites.load(),
    { immediate: true },
);
// Another account's page: the client ends a search and closes what was looked at in it, but has nothing to tell where
// there was none, as under a preview that a favourite opened. That one is closed here. Not on a guest's page: it has
// nothing of an account's, and a signed-in person's is one until the server has answered, with a link's route on show.
watch(
    () => app.account.owner,
    (_, before) => {
        if (!state.selected) return;
        if (before !== GUEST) return model.back();
        // Discovery can invalidate the guest request before the first public preview has even left the device.
        if (
            !state.framePreview &&
            !state.preview &&
            props.open &&
            app.recorder.phase === 'idle' &&
            (state.previewStatus === 'loading' || state.previewStatus === 'ended')
        ) {
            model.selectExact(state.selected.id);
        }
    },
);
// A list that was not read, or could not be read anew, is asked for again once the network is back, while the finder is
// there to show it; one that was not read, also when something is opened.
const reconnected = () => (!favourites.list() || favourites.unread()) && void favourites.load();
window.addEventListener('online', reconnected);
onBeforeUnmount(() => window.removeEventListener('online', reconnected));
watch(
    () => state.selected?.id,
    (id) => id && !favourites.list() && void favourites.load(),
);
/** What is on show was named by a link, which opens that and nothing in its place (`selectExact`). */
const linked = () => !state.framePreview;
watch(
    () => state.preview,
    (preview) => {
        if (!preview) return;
        if (!preview.waiting) favourites.renew(preview);
        // Only where the favourite was pressed: an outing chosen in a list or named by a link is meant itself.
        const { selected } = state;
        if (hit.value || !selected || !('itself' in selected) || !selected.itself || linked()) return;
        const instead = favourites.outlived(preview.result);
        if (instead) opener(instead, selected.name ?? '');
    },
);
// An outing that has lapsed gives way to the route its favourite is kept under.
watch(
    () => (state.previewStatus === 'not_found' ? state.selected?.id : undefined),
    (id) => {
        const instead = id && favourites.lost(id);
        if (instead && !hit.value && !linked()) opener(instead, state.selected!.name ?? '');
    },
);
const unsaved = (why: Trouble) => (why === 'full' ? t('routes.favourite.full') : t('routes.favourite.failed'));
/** The star beside the ✕: of the whole of what is previewed, once it is known whether that is a favourite. */
const star = computed<PanelStar | undefined>(() => {
    const preview = state.preview;
    if (!preview || preview.waiting || !favourites.list()) return;
    const on = favourites.has(preview.result);
    return {
        on,
        name: t('routes.favourite.row'),
        label: on ? t('routes.favourite.remove') : t('routes.favourite.add'),
        press: async () => {
            const why = await favourites.set(preview, !on);
            return why && unsaved(why);
        },
    };
});
/** What a favourite's row is read out with, beside its star. */
const starred = (result: Parameters<typeof favourites.has>[0]) =>
    favourites.has(result) ? t('routes.favourite.row') : undefined;

/**
 * The public view is before the person: its one search, at once, of what the map will show when the panel has slid in (the
 * panel moves meanwhile). Where that cannot be told, it waits for the map's new size and searches what it then shows. Not
 * before the device has been read either: until then it is not known that no walk is being taken and nothing may be asked,
 * which an address that opens the finder would run into.
 */
watch(
    () => (publicList() ? (app.ready ? 'ask' : 'shown') : ''),
    async (now, before) => {
        if (!now) return;
        // Where the map stood when the view was opened, before the panel takes its room.
        if (!before) model.aim();
        if (now !== 'ask') return;
        // All of this script stands, and the view is in the page.
        await nextTick();
        if (gone || !publicList()) return;
        const ahead = model.openAhead();
        // A little past the screen's own timer: the map has its new size by then.
        await new Promise((resolve) => setTimeout(resolve, reducedMotion() ? 0 : PANE_MS + 100));
        if (gone) return;
        const there = publicList();
        if (ahead) return model.stands(there);
        if (!there) return;
        model.open();
    },
    { immediate: true },
);
watch(
    () => props.view.box,
    () => {
        // A gesture back to the previous area may not need a search, so there would be no answer to stop us.
        if (widening.value && !atWiderView()) stopWidening();
        model.viewChanged();
    },
);
// The map is compared anew once it has its new size, and when it follows the position no more or again.
watch([() => props.view.staging, () => app.locate], ([staging]) => staging || model.viewChanged());
// The map is not followed while the list is not before the person, while a walk is taken, or without a network: what it
// shows is compared with the list once that is over.
const away = ref(document.hidden);
const offline = ref(!navigator.onLine);
const seen = () => (away.value = document.hidden);
const lost = () => (offline.value = true);
const found = () => {
    offline.value = false;
    model.online();
};
document.addEventListener('visibilitychange', seen);
window.addEventListener('offline', lost);
window.addEventListener('online', found);
watch(
    () => !publicList() || app.recorder.phase !== 'idle' || away.value || offline.value,
    (held) => model.hold(held),
    { immediate: true },
);
/**
 * Set while a pointer is down on the list: resolves when it is up. A touch that scrolls is down until it is lifted. The main
 * button or a finger only, and not for longer than a while: a release can be lost, to a menu or another window.
 */
let up: Promise<void> | undefined;
let lifts: (() => void) | undefined;
const HELD_MS = 3000;
function pressOn(event: Event) {
    if (up || ('button' in event && event.button !== 0)) return;
    up = new Promise((resolve) => {
        const ends = ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const;
        const longest = setTimeout(() => lift(), HELD_MS);
        const lift = (event?: Event) => {
            // The browser cancels a finger's pointer when it starts to scroll, with the finger still down.
            if (event && 'pointerType' in event && event.pointerType === 'touch') return;
            clearTimeout(longest);
            for (const type of ends) window.removeEventListener(type, lift, true);
            lifts = undefined;
            // After the click that the release makes, which must meet the row that was pressed.
            setTimeout(() => {
                up = undefined;
                resolve();
            }, 100);
        };
        for (const type of ends) window.addEventListener(type, lift, true);
        lifts = () => lift();
    });
}
onBeforeUnmount(() => {
    lifts?.();
    document.removeEventListener('visibilitychange', seen);
    window.removeEventListener('offline', lost);
    window.removeEventListener('online', found);
});
// From 920 px the field has the focus when the panel opens; on a phone it has not (the keyboard would cover the list).
onMounted(
    () =>
        void (
            publicList() &&
            routes.step === 'list' &&
            matchMedia('(min-width: 920px)').matches &&
            field.value?.focus()
        ),
);

const filtering = ref(false);
const picker = useTemplateRef<HTMLElement>('picker');
const sheet = useTemplateRef<HTMLElement>('sheet');
const filter = useTemplateRef<HTMLButtonElement>('filter');
const { shown: choosing, leaving: chosenAway } = useLeaving(
    () => filtering.value,
    sheet,
    () => filter.value,
);
// A press elsewhere and Tab out of it close the sheet. A press on the list behind it only closes it: a shade takes that one.
const focusOut = closeWhenLeft(picker, filtering);
function closeSheet() {
    filtering.value = false;
    filter.value?.focus({ preventScroll: true });
}
/** None chosen is all of them (`routes/finder.ts`). */
const all = computed(() => state.activities.length === ACTIVITIES.length);
/** Several, but not all: the eye sees how many, a screen reader is told which. */
const several = computed(() => !all.value && state.activities.length > 1);
const searchPrompt = computed(() => {
    if (!routes.count) return t('routes.search');
    return routes.count === 1
        ? t('routes.search_count_one')
        : t('routes.search_count', { count: number(routes.count) });
});
const chosenNames = computed(() => state.activities.map((activity) => t(`routes.activity.${activity}`)).join(', '));
const chosenText = computed(() => {
    if (all.value) return t('routes.activities.all');
    return several.value ? t('routes.activities.short', { count: number(state.activities.length) }) : chosenNames.value;
});
/** From all of them, one press chooses that one alone; after that each press adds or takes away. */
function choose(activity: Activity) {
    const chosen = state.activities;
    if (all.value) return model.setActivities([activity]);
    model.setActivities(
        chosen.includes(activity) ? chosen.filter((other) => other !== activity) : [...chosen, activity],
    );
}
/** A name is being typed: the sheet is out of the way of what it finds. */
function typed(event: Event) {
    filtering.value = false;
    model.type((event.target as HTMLInputElement).value);
}

/** The line under the field: it stays where the list scrolls, and takes the focus of a button that goes. */
const line = useTemplateRef<HTMLElement>('line');

// The day of the data stands in the map's credits (`MapCredits.vue`) as long as anything of the catalogue is drawn from here:
// the paths and marks of this view, or an outing that is followed after the panel has gone.
const outingFollowed = computed(() => props.ctl.trips.state.follow?.source === 'outing');
const dataDay = computed(() => {
    // Of the preview where there is one: one that a favourite opened may have no search before it.
    const day = (state.preview ? creditOf(state.preview.notice) : state.credit)?.sourceDate;
    // Noon, so that no time zone turns the day into the one before.
    return day ? date(`${day}T12:00:00Z`) : '';
});
function tellDay(on: boolean) {
    if (on && dataDay.value) props.view.sourceDay = dataDay.value;
    // An outing that is followed keeps its day: a finder that has no answer yet has none to tell.
    else if (!outingFollowed.value) props.view.sourceDay = '';
}
watch([() => (props.open && inView.value) || !!state.preview, dataDay, outingFollowed], ([on]) => tellDay(on), {
    immediate: true,
});
onBeforeUnmount(() => tellDay(false));

/** One plain sentence for why there is no answer. No code and no text of the server's reaches the screen. */
function problem(why: Problem): string {
    switch (why) {
        case 'recording':
            // A walk that is stored as running, but that this page does not record, is picked up by loading it again.
            return app.recorder.phase === 'idle' ? t('routes.state.recording_stored') : t('routes.state.recording');
        case 'too_broad':
            // With a name typed, to type one is no help.
            return state.text.trim() ? t('routes.state.too_broad_name') : t('routes.state.too_broad');
        case 'too_wide':
        case 'invalid':
            return t('routes.state.too_wide');
        case 'throttled':
            return t('routes.state.throttled', { seconds: number(state.retryAfterS) });
        case 'stale':
            return t('routes.state.stale');
        case 'no_network':
            return t('routes.state.offline');
        case 'unavailable':
            return t('routes.state.unavailable');
        case 'ended':
            return t('routes.state.ended');
        case 'not_found':
            return t('routes.state.not_found');
        default:
            return t('routes.state.broken');
    }
}

// A row is made once, with its distance from where the device was when the search was answered: so a list that grows, or a
// new fix, costs little with thousands of rows.
const made = new WeakMap<SearchResult, ReturnType<typeof rowOf>>();
function listed(result: SearchResult) {
    let item = made.get(result);
    if (!item) made.set(result, (item = rowOf(result, state.from, i18n)));
    return item;
}
/** The rows that have come. */
const count = computed(() => state.results?.length ?? 0);

/**
 * A block's height before it has been drawn, after which the screen remembers the true one. By the row's measures (`map.css`):
 * the lines of its name (21 px, about 29 characters each on a phone) and of its facts (19 px, about 38),
 * the gap and padding, and a source badge only for walkers and pending reviews.
 */
function high({ results }: Block): number {
    return results.reduce((sum, result) => {
        const { title, facts } = listed(result);
        const facing = facts.map(({ text }) => text).join(' · ').length > 38 ? 38 : 19;
        return (
            sum +
            Math.max(
                62,
                19 +
                    (result.waiting || result.community_revision ? 23 : 0) +
                    21 * Math.ceil(title.length / 29) +
                    facing,
            )
        );
    }, 0);
}
// A route that is not in the list has no more than what the map called it, until its preview.
const choices = computed(() =>
    (state.choices ?? []).map((choice) =>
        isListed(choice)
            ? listed(choice)
            : {
                  id: choice.id,
                  title: choice.name ?? pathTitle('other', i18n),
                  facts: choice.going ? wayOf(choice.going, i18n) : [],
                  path: '',
              },
    ),
);
/** As `starred`, for a choice: one that is in no list is known by its id alone. */
const starredChoice = (id: string) => {
    const choice = state.choices?.find((one) => one.id === id);
    return starred(choice && isListed(choice) ? choice : { kind: 'route', id });
};
/** The path that was pressed, where the choices are the outings of its route (`leadTo` in the model). */
const chosenFrom = computed(() => {
    for (const choice of state.choices ?? []) {
        if (isListed(choice)) continue;
        if (choice.path || choice.itself) return choice.path ?? choice.id;
    }
    return undefined;
});
/** What a choice lights on the map: an outing that is in no list is lit by the path it was found from. */
const lights = (id: string) => {
    const choice = state.choices?.find((one) => one.id === id);
    return choice && !isListed(choice) ? (chosenFrom.value ?? id) : id;
};

// What the map shows of the finder. The row under the pointer or with the focus lifts its marker, and the other way round.
const row = shallowRef<string[] | null>(null);
const marker = computed(() => routes.pointed);
// The rows a marker lifts, kept apart so that pointing at one redraws those rows alone.
const pointed = shallowReactive(new Set<string>());
// The map is told of the row that what points at it rests on (`REST_MS`), and not of those passing.
let resting: ReturnType<typeof setTimeout> | undefined;
function point(id: string | null, route?: string) {
    clearTimeout(resting);
    resting = setTimeout(() => {
        row.value = id ? (route && route !== id ? [id, route] : [id]) : null;
    }, REST_MS);
}
watch(
    () => routes.pointedFavourite,
    (item) => point(item?.opens ?? null, item?.id),
);
watch(
    () => props.tab,
    () => {
        clearTimeout(resting);
        row.value = null;
    },
);
onBeforeUnmount(() => clearTimeout(resting));
watch(marker, (now) => {
    pointed.clear();
    for (const id of now) pointed.add(id);
});
const lifted = computed(() => row.value ?? marker.value);
// What the map is given, while the public view is before the person: each route of the list, and which paths to draw.
const onShow = publicList;
const spots = computed(() => (onShow() ? [...inReview.value, ...(state.results ?? [])].map(spot) : []));
/** No more rows are coming for what is on show: until then, what a name has found only grows on the map. */
const whole = computed(() => state.status !== 'loading' && state.rest !== 'coming');
// Made once too: the list of them is handed over again with every piece that is added.
const spotted = new WeakMap<SearchResult, Spot>();
function spot(result: SearchResult): Spot {
    let made = spotted.get(result);
    if (!made) {
        const {
            id,
            kind,
            bounds,
            marker: [lon, lat],
        } = result;
        const { title, facts } = listed(result);
        const told = facts.map(({ text }) => text).join(' · ');
        const outing =
            result.community_revision && result.walker_path
                ? {
                      walker: {
                          revision: result.community_revision,
                          line: result.walker_path,
                          activity: result.activity,
                          waiting: 'waiting' in result,
                      },
                  }
                : { route: result.route_id, covers: result.covers_route };
        spotted.set(
            result,
            (made = {
                id,
                lon: lon!,
                lat: lat!,
                kind,
                bounds,
                name: title,
                facts: told,
                length_m: routeMetres(result),
                grade: result.grade,
                ...outing,
            }),
        );
    }
    return made;
}
watchEffect(() => {
    routes.activities = state.activities;
    routes.activity = chosenText.value;
    routes.count = state.total ?? count.value;
    routes.filters = onShow()
        ? {
              activities: state.activities,
              named: state.named,
              source: state.source,
              matches: state.named ? spots.value.flatMap(({ id, route }) => (route ? [id, route] : [id])) : undefined,
          }
        : null;
});
/** The review may have lapsed since the preview was fetched: a press was told so. */
const followable = computed(() => !!looked.value?.result.follow && !isFollowReason(state.following));
const chosenLine = computed(() => {
    const preview = state.preview;
    if (!preview) return null;
    // The whole stands on the map also while one part of it is chosen, which is then in front of the rest.
    const { lines } = preview.preview;
    // The coarse line runs the way it is walked, which the full one does not say.
    const outing = preview.result.kind === 'outing';
    const course = !followable.value
        ? undefined
        : outing
          ? { way: lines, marks: marksOf(preview.result, t) }
          : undefined;
    return {
        lines,
        bounds: preview.result.bounds,
        full: state.full ?? undefined,
        ...(preview.community ? { community: true } : {}),
        ...(preview.waiting ? { waiting: true } : {}),
        course,
    };
});
// The parts of a route that is in parts: their lines, the one pointed at on the list or on the map, and the one that
// stands in front, which is that one or else the chosen one.
const rowPart = ref<number | null>(null);

let restingPart: ReturnType<typeof setTimeout> | undefined;
function pointPart(part: number | null) {
    clearTimeout(restingPart);
    restingPart = setTimeout(() => (rowPart.value = part), REST_MS);
}
onBeforeUnmount(() => clearTimeout(restingPart));
const pointedPart = computed(() => routes.part ?? rowPart.value);
const partLines = computed(() => {
    const sections = state.preview?.sections;
    if (!sections) return undefined;
    // Cut out of the line at full detail once that has come.
    return state.full && state.fullCounts ? cut(state.full, state.fullCounts) : sections.map(({ lines }) => lines);
});
const frontPart = computed(() => pointedPart.value ?? state.part);
routes.onPart = (part) => model.choosePart(part);
watchEffect(() => routes.layer?.spots(spots.value, state.of, whole.value));
watchEffect(() => routes.layer?.lift(lifted.value));
watch(
    () => app.panel,
    (panel) => (panel === 'finder' ? model.resume() : model.collapse()),
);
// Returning to the card preserves the preview, but invalidates a pending Follow even if the card reopens at once.
watch(opened, (now) => !now && model.cancelFollow(), { flush: 'sync' });
watch(
    () => state.selected,
    (selected) => {
        if (!selected || hit.value) return;
        selection.open();
        if (app.recorder.phase === 'idle') props.ctl.releaseFollow();
    },
);
// Moving between pages never searches the surrounding area.
watch(
    () => routes.hits,
    () => model.clearPages(),
);
watch(
    hit,
    (item) => {
        if (!item) return;
        if (item.waiting) model.select(item.id);
        else model.turnPage(item.walk ? undefined : item.id, item.name);
    },
    { immediate: true },
);
// Browsing the whole route or a different section in details leaves the original map press in place.
watch(
    [() => state.preview, () => routes.step],
    ([preview, step], [before]) => {
        if (!preview || (preview === before && step !== 'card')) return;
        const item = hit.value;
        if (item?.id === preview.result.id) model.choosePart(item.part ?? null);
    },
    { flush: 'sync' },
);
// A row can bring its line forward without changing the page, moving the map or requesting a preview.
const pointedChoice = ref<string | null>(null);
watch(
    () => routes.step,
    () => (pointedChoice.value = null),
    { flush: 'sync' },
);
watchEffect(
    () => {
        const item = hit.value;
        if (!item || opened.value) return routes.layer?.card(null);
        if (routes.step === 'pick') {
            const compare = pointedChoice.value && routes.hits.find((hit) => hit.id === pointedChoice.value);
            return routes.layer?.card(compare || item, routes.at);
        }
        const section = frontPart.value === null ? undefined : partLines.value?.[frontPart.value];
        const lines = section ?? looked.value?.preview.lines;
        const card = lines ? { ...item, lines, part: frontPart.value ?? item.part } : item;
        routes.layer?.card(card, routes.at, looked.value?.result.bounds);
    },
    { flush: 'post' },
);
watch(
    [() => routes.layer, opened, () => state.selected],
    ([layer, open, selected]) => {
        if (!layer) return;
        if (!open || !selected) {
            layer.choose(null, chosenFrom.value);
            layer.draw(null);
            layer.parts(undefined, null);
            return;
        }
        layer.choose(selected.id, isListed(selected) ? undefined : selected.path, {
            frame: !hit.value && (state.framePreview || !!props.linkRoute?.frame),
        });
    },
    { immediate: true },
);
watchEffect(() => {
    if (!opened.value) return;
    routes.layer?.draw(chosenLine.value);
    routes.layer?.parts(partLines.value, frontPart.value);
});
watch(
    [opened, looked, () => routes.layer],
    ([open, preview, layer]) => {
        if (open && preview && (hit.value || props.linkRoute?.frame)) layer?.fit(preview.result.bounds, state.part);
    },
    { flush: 'post' },
);
watch(
    [() => routes.full, () => props.view.staging],
    () => {
        if (opened.value && !props.view.staging) routes.layer?.reframe();
    },
    { flush: 'post' },
);
watch(
    () => state.part,
    () => {
        clearTimeout(restingPart);
        rowPart.value = routes.part = null;
        if (!hit.value && opened.value && looked.value) routes.layer?.fit(looked.value.result.bounds, state.part);
    },
);
function back() {
    if (state.part !== null && !hit.value) return model.choosePart(null);
    if (state.choices) {
        if (state.selected) model.back();
        else model.unchoose();
    }
    selection.back();
}
watch(
    () => routes.step,
    (step) => {
        if (step === 'list' && state.selected) model.back();
    },
);
/** An answer is on its way over another, and not for long yet. */
const soon = computed(() => state.status === 'loading' && !state.late && state.results !== null);
const widening = shallowRef<ReturnType<MapView['camera']>>(null);
const sentence = computed<string>((last) => {
    if (widening.value) return t('routes.state.searching');
    // What was said stays until the answer is there, or has been long about it.
    if (soon.value) return last ?? '';
    const status = state.status;
    if (status === 'idle' || status === 'loading') return t('routes.state.searching');
    if (status === 'waiting') return props.view.failed ? t('routes.state.no_map') : t('routes.state.waiting');
    if (app.settings.routes && routes.layer && ['no_network', 'unavailable', 'bad_answer'].includes(status))
        return t('routes.list_failed');
    if (status !== 'ready') return problem(status);
    // Of the search that was answered, not of what is being typed: `inArea` is told where the whole catalogue was looked in.
    if (!count.value) {
        if (!state.named) return t('routes.state.empty');
        return state.inArea === undefined ? t('routes.state.empty_name') : t('routes.state.empty_name_anywhere');
    }
    // Not all came: what stopped it, in one sentence.
    if (partial.value) {
        if (state.rest === 'stale') return problem(state.rest);
        return state.rest === 'throttled' && state.waiting
            ? t('routes.state.partial_wait', { seconds: number(state.retryAfterS) })
            : t('routes.state.partial');
    }
    // With rows on the screen only a screen reader is told what the headings say, with both numbers of a name search.
    return there.value ? `${heading.value}. ${elsewhereSaid(there.value)}` : heading.value;
});

// Past thousands of rows with the keyboard: to what stands after the last.
const end = useTemplateRef<HTMLElement>('end');
const skip = () => end.value?.focus();

/** A button goes with what it ends: the focus goes to something that stays, before it does. */
function act(run: () => void, stays: HTMLElement | null) {
    tried = { id: action.value?.id, stays };
    stays?.focus({ preventScroll: true });
    run();
}
/** The button that was pressed last, and what has held the focus for it since. */
let tried: { id?: string; stays: HTMLElement | null } | null = null;

/** Enter searches at once and, where a keyboard stands on the screen (a narrow window), puts it away. */
function submit() {
    model.submit();
    if (!matchMedia('(min-width: 920px)').matches) field.value?.blur();
}

/** The list is shown, and the rest of it stopped coming. */
const partial = computed(() => state.status === 'ready' && state.rest !== null && state.rest !== 'coming');

/** How many rows that have come are in the area: all of them, but for a name looked for in the whole catalogue. */
const rowsInArea = computed(() => state.results?.filter(({ awayM }) => awayM === undefined).length ?? 0);
/** How many are elsewhere: by the server's numbers while more are coming, then by the list's own. */
const there = computed(() => {
    if (state.inArea === undefined) return 0;
    return state.rest ? (state.total ?? 0) - state.inArea : count.value - rowsInArea.value;
});
const elsewhereSaid = (n: number) =>
    n === 1 ? t('routes.elsewhere_one') : t('routes.elsewhere_count', { count: number(n) });
/** Keep walker matches first even when the first page ends outside the view. */
const parts = computed(() =>
    [true, false]
        .flatMap((walkers) =>
            [false, true].map((elsewhere) => ({
                elsewhere,
                id: (elsewhere ? 'route-elsewhere' : 'route-heading') + (walkers ? '-walkers' : ''),
                blocks: state.blocks.filter(
                    (block) => block.elsewhere === elsewhere && !!block.results[0]?.community_revision === walkers,
                ),
            })),
        )
        .filter(({ blocks }) => blocks.length),
);
/** The line under the field counts those in the area: where all are elsewhere, their own heading says it. */
const inAreaShown = computed(() => parts.value.some(({ elsewhere }) => !elsewhere));

/** How many routes there are and where; only where, until the number is known. Nothing before an answer. */
const heading = computed(() => {
    if (!state.results) return '';
    const where = state.middle ? 'middle' : 'view';
    const count = state.rest ? (state.inArea ?? state.total) : rowsInArea.value;
    if (count === undefined) return t(`routes.area.${where}`);
    return count === 1 ? t(`routes.area.${where}_one`) : t(`routes.area.${where}_count`, { count: number(count) });
});

/** The one button of the state, if it has one. */
function stateAction() {
    if (widening.value) return null;
    const retry = (label: string, disabled = false) => ({ id: 'retry', label, disabled, run: () => model.retry() });
    switch (state.status) {
        case 'ready':
            if (partial.value) {
                return {
                    id: 'rest',
                    label: state.rest === 'stale' ? t('routes.search_again') : t('routes.rest'),
                    disabled: state.rest === 'throttled' && state.waiting,
                    run: () => model.fetchRest(),
                };
            }
            if (state.canWiden) {
                return {
                    id: 'widen',
                    label: t('routes.widen'),
                    disabled: state.elsewhere || props.view.staging || props.view.atMinZoom || offline.value,
                    run: widen,
                };
            }
            // The name is nowhere among the chosen activities.
            return !count.value && state.inArea !== undefined && state.activities.length < ACTIVITIES.length
                ? {
                      id: 'every-activity',
                      label: t('routes.search_every'),
                      disabled: false,
                      run: () => {
                          model.setActivities(ACTIVITIES);
                          // A press, not typing: at once.
                          model.submit();
                      },
                  }
                : null;
        case 'recording':
            return app.recorder.phase === 'idle'
                ? { id: 'reload', label: t('routes.reload'), disabled: false, run: () => location.reload() }
                : null;
        case 'unread':
        case 'no_network':
        case 'unavailable':
        case 'bad_answer':
        case 'rejected':
        case 'too_large':
        case 'not_found':
            return retry(t('routes.retry'));
        case 'throttled':
            return retry(t('routes.retry'), state.waiting);
        case 'stale':
        case 'ended':
            return retry(t('routes.search_again'));
        // Too much or too large: zoom in, and it is asked by itself.
        default:
            return null;
    }
}
/** The ordinary settled-map search still controls the pace, privacy checks and search limit of each step. */
function widen() {
    props.ctl.releaseFollow();
    widening.value = props.view.camera();
    props.view.zoomOut();
    // At a camera limit there may be no moveend and therefore no search to end the sequence.
    if (!props.view.live()?.map?.isMoving?.() && props.view.camera()?.zoom === widening.value?.zoom) stopWidening();
}
function stopWidening() {
    widening.value = null;
}
/** The camera must have stopped exactly one level out around the same point. */
function atWiderView() {
    const before = widening.value;
    const now = props.view.camera();
    return (
        before &&
        now &&
        !props.view.live()?.map?.isMoving?.() &&
        Math.abs(before.zoom - now.zoom - 1) <= 0.001 &&
        Math.abs(before.lat - now.lat) + Math.abs(before.lon - now.lon) <= 0.000001 &&
        before.pitch === now.pitch &&
        before.bearing === now.bearing
    );
}
watch(
    [
        () => props.open,
        () => props.tab,
        () => state.text,
        () => state.activities,
        () => state.source,
        () => state.selected,
        () => state.choices,
        () => props.view.staging,
        () => props.view.failed,
        () => app.recorder.phase,
        offline,
        away,
        filtering,
    ],
    stopWidening,
);
watch(
    () => state.status,
    (status) => {
        if (!widening.value || status === 'loading') return;
        if (status !== 'ready' || !state.canWiden || props.view.atMinZoom || state.elsewhere || !atWiderView())
            return stopWidening();
        widen();
    },
);
const action = computed<ReturnType<typeof stateAction>>((last) => (soon.value ? (last ?? null) : stateAction()));

/** Why the other area the map shows has not been asked about, where the rows are still those of the one before. */
const heldBy = computed<'no_network' | 'throttled' | null>((last) => {
    if (!state.elsewhere || state.status !== 'ready') return null;
    if (offline.value) return 'no_network';
    // Where what held it back is over and no search has begun, the words stay: the count is not of what the map shows.
    return state.waiting ? 'throttled' : (last ?? null);
});
/** The state's sentence as the line says it. */
const lineSaid = computed(() => (heldBy.value ? problem(heldBy.value) : sentence.value));
/** What the line under the field says, and where the state's button stands. */
const told = computed<Line>((before) =>
    lineOf(
        { status: state.status, rows: count.value, late: state.late, action: !!action.value, held: !!heldBy.value },
        before ?? { words: 'state', button: null },
    ),
);
/** What a screen reader is told: a count once per answer that changed it, and not each search over a list. */
const spoken = computed<string>((last) =>
    state.status === 'loading' && state.results !== null ? (last ?? '') : lineSaid.value,
);
/** With no rows the state's button stands under the line; what did not all come has it at the list's end. */
const under = computed(() => (told.value.button === 'below' && !partial.value ? action.value : null));
/** The state's button at the end of the line. */
const inLine = computed(() => (told.value.button === 'line' ? action.value : null));
/** Nothing is offered over an open sheet: the button's corner would show at the sheet's own. */
const offered = computed(() => (filtering.value ? null : inLine.value));
/** What the line's button says, kept while it fades. */
const label = computed<string>((last) => inLine.value?.label ?? last ?? '');
// The words in the line stay until they have faded.
const stateWords = useTemplateRef<HTMLElement>('stateWords');
const { shown: saysState, leaving: stateGoes } = useLeaving(
    () => told.value.words === 'state' && lineSaid.value,
    stateWords,
);
const here = useTemplateRef<HTMLButtonElement>('here');
// A button that is not offered any more would take the focus with it: the line has it then. Nobody else's focus is moved.
const belowButton = useTemplateRef<HTMLButtonElement>('belowButton');
const endButton = useTemplateRef<HTMLButtonElement>('endButton');
function keepFocus(offer: () => unknown, button: () => HTMLElement | null) {
    watch(
        () => !!offer(),
        (now) => {
            if (!now && document.activeElement === button()) line.value?.focus({ preventScroll: true });
        },
    );
}
keepFocus(
    () => offered.value,
    () => here.value,
);
keepFocus(
    () => under.value,
    () => belowButton.value,
);
keepFocus(
    () => partial.value && action.value,
    () => endButton.value,
);
/** The line's button goes once it is pressed. The focus stays where it is unless it is the button that has it. */
function pressLine(event: MouseEvent) {
    if (!inLine.value) return;
    if (event.currentTarget === document.activeElement) act(inLine.value.run, line.value);
    else inLine.value.run();
}
// What was pressed has failed and its button is back: so is the focus, unless it has moved on meanwhile.
watch(
    () => (state.status !== 'loading' && action.value && !action.value.disabled ? action.value.id : ''),
    (id) => {
        if (!id) return;
        const before = tried;
        tried = null;
        if (before?.id !== id) return;
        // The line's button is still hidden in the frame it begins to ease in.
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                if (before.stays && document.activeElement === before.stays)
                    inRoot(`route-${id}`)?.focus({ preventScroll: true });
            }),
        );
    },
    { flush: 'post' },
);

const previewSentence = computed(() => {
    if (state.previewStatus === 'ready') return '';
    return state.previewStatus === 'loading' ? t('routes.preview.loading') : problem(state.previewStatus);
});

/** The route that is followed, when it is the one on show, or what to call it when it is another. */
const isFollowed = computed(() => {
    const follow = props.ctl.trips.state.follow;
    const { preview, part } = state;
    if (follow?.source !== 'outing' || !preview || follow.uuid !== followedId(preview.result.id, part)) return false;
    // A part's number holds only within one publication; a whole route keeps its id from one to the next.
    return part === null || follow.outing?.revision === preview.revision;
});
const otherFollowed = computed(() => (isFollowed.value ? undefined : props.ctl.trips.state.follow?.name));
/**
 * Where the reviewed outing on show begins, for the weather's word on waiting there (R46): only while its preview is before
 * the person, since the server is then asked about the rain at it, and only for one that may be followed and is not yet.
 */
const outingStart = computed(() => {
    const result = state.preview?.result;
    if (!props.open || !opened.value || !inView.value || !followable.value || isFollowed.value) return null;
    return result?.kind === 'outing' ? (result.start ?? null) : null;
});
watch(outingStart, (at) => beside && (beside.startAt = at), { immediate: true });
/** How a press on "Follow the outing" goes, or why it did not go through and that what was followed before goes on. */
const pressed = computed(() => {
    const why = state.following;
    if (!why) return '';
    if (state.previewStatus !== 'ready') return '';
    const isRoute = state.preview?.result.kind === 'route';
    if (why === 'loading') return isRoute ? t('routes.follow.loading_route') : t('routes.follow.loading');
    // What is on show now may not be followed at all, and says so itself.
    if (why === 'updated' && !followable.value) return '';
    const updated = isRoute ? t('routes.follow.updated_route') : t('routes.follow.updated');
    const said = why === 'updated' ? updated : isFollowReason(why) ? whyNot(why, i18n) : problem(why);
    return otherFollowed.value ? `${said} ${t('routes.follow.still', { name: otherFollowed.value })}` : said;
});

// The preview and the chooser stand in the list's place: each scrolls by itself, from its top, and the focus goes to their
// title, which is the panel's own (`RouteHead.vue`); Back gives the list as it was left, with the focus on the row (from a
// marker's chooser, on the first of its rows). The panel scrolls too where the window has no room for the field and the list.
const panel = () => root.value?.closest<HTMLElement>('.map-finder');
const list = useTemplateRef<HTMLElement>('list');
const inRoot = (testid: string) => root.value?.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const at = computed(() => state.selected?.id ?? (state.choices ? 'choices' : ''));
/** Where the list and the panel were scrolled to when something was opened. */
let scrolled = [0, 0];
/** How far below the panel's top the opened row stood. */
let stood: number | undefined;
let firstChoice = '';
const offset = (testid: string) => {
    const [item, around] = [inRoot(testid), panel()];
    return item && around ? item.getBoundingClientRect().top - around.getBoundingClientRect().top : undefined;
};
/**
 * Puts the row back where it stood, should the scroll alone not: a turned phone, a list that has other rows now, or a
 * browser that has forgotten the height of a block out of sight. A few times at most, as each move may draw another block.
 */
async function restand(testid: string, want = stood, around: Element | null | undefined = panel()) {
    for (let turn = 0; turn < 3; turn++) {
        const item = inRoot(testid);
        if (!item || !around || !list.value || want === undefined) return;
        const off = item.getBoundingClientRect().top - around.getBoundingClientRect().top - want;
        if (Math.abs(off) < 1) return;
        list.value.scrollTop += off;
        await new Promise(requestAnimationFrame);
    }
}
/** The first row that is in sight, and how far below the list's top it stands. */
function firstInSight() {
    const top = list.value?.getBoundingClientRect().top;
    if (top === undefined) return;
    const below = (element: Element) => element.getBoundingClientRect().bottom > top + 1;
    // The block first, so that the rows of those above are not laid out for it.
    const block = [...list.value!.querySelectorAll('.route-block')].find(below);
    const row = [...(block?.querySelectorAll<HTMLElement>('[data-testid^="route-row-"]') ?? [])].find(below);
    return row && { testid: row.dataset.testid!, top: row.getBoundingClientRect().top - top };
}
// A new search makes other elements of the same routes. After a move of the map the first row in sight keeps its place,
// where it is among the new ones; else the answer starts at its top, also behind a route that is open. The focus stays
// with its row, and where that is gone it goes to the line above the list.
let first = state.blocks[0]?.key;
watch(
    () => state.blocks,
    async (blocks) => {
        // Rows added at the end, or one taken away, leave the first block the one it was.
        const anew = blocks[0]?.key !== first;
        first = blocks[0]?.key;
        const followed = state.followed;
        const kept = anew && followed && !at.value ? firstInSight() : undefined;
        if (anew) {
            scrolled[0] = 0;
            stood = undefined;
        }
        const held = document.activeElement as HTMLElement | null;
        const inList = !!held && !!root.value?.querySelector('.route-results')?.contains(held);
        await nextTick();
        if (anew && list.value) list.value.scrollTop = 0;
        const placed = kept && restand(kept.testid, kept.top, list.value);
        if (inList && !held.isConnected) {
            const same = inRoot(held.dataset.testid!);
            // After a press of the person's the row is to be in sight; an answer the map asked for moves no focus.
            const seen =
                same && (followed || list.value!.getBoundingClientRect().bottom >= same.getBoundingClientRect().bottom);
            (seen ? same : line.value)?.focus({ preventScroll: true });
        }
        await placed;
    },
);
/** Near the end of what has come, the rest is not waited with. */
function scrolling() {
    const box = list.value;
    if (state.rest === 'coming' && box && box.scrollTop + 2 * box.clientHeight >= box.scrollHeight) model.more();
}
// Capture before the parent switches the panel layout. Once hidden even a scrolled list measures zero.
watch(
    at,
    (now, before) => {
        if (!now || before) return;
        scrolled = [list.value?.scrollTop ?? 0, panel()?.scrollTop ?? 0];
        const selected = now === 'choices' ? state.choices?.[0]?.id : now;
        stood = offset(`route-row-${selected}`);
    },
    { flush: 'sync' },
);
// Before the screen draws the change: the scroll is still the list's. `nextTick` then comes after the drawing.
watch(at, async (now, before) => {
    routes.layer?.hush(!!now);
    // A row that leaves the screen from under the pointer says nothing about it.
    clearTimeout(resting);
    row.value = null;
    if (!now) routes.layer?.forget();
    if (now === 'choices') firstChoice = state.choices![0]!.id;
    if (now) filtering.value = false;
    // The head, with its ✕, is the panel's and not this view's.
    const inside = panel()?.contains(document.activeElement) || document.activeElement === document.body;
    await nextTick();
    const around = panel();
    if (around) around.scrollTop = now ? 0 : scrolled[1]!;
    // From one preview to another the element stays.
    const over = root.value?.querySelector('.route-preview, .route-chooser');
    if (over) over.scrollTop = 0;
    else if (list.value) list.value.scrollTop = scrolled[0]!;
    const still = { preventScroll: true };
    // Whoever turns the pages goes on turning them: the card says which route it is.
    if (now && before && document.activeElement?.closest('.route-pager')) return;
    const chosen = now === 'choices' && before ? inRoot(`route-choice-${before}`) : null;
    if (chosen) chosen.focus(still);
    else if (now)
        (inRoot('route-preview-title') ?? around?.querySelector<HTMLElement>('.map-finder-title h2'))?.focus(still);
    else {
        const left = `route-row-${before === 'choices' ? firstChoice : before}`;
        if (inside) (inRoot(left) ?? filter.value)?.focus(still);
        if (!around?.classList.contains('route-beside')) await restand(left);
    }
});

// Only the screen handles Escape, so layers and dialogs come first wherever the focus is.
// On a wide screen the activities can open beside a card. Close them before leaving the card.
const step = inject(PANEL_BACK)!;
watchEffect(() => {
    if (filtering.value && props.tab === 'public') step.value = closeSheet;
    else step.value = inView.value && (state.selected || state.choices || hit.value) ? back : null;
});
onBeforeUnmount(() => (step.value = null));
</script>

<template>
    <div ref="root" class="route-root" :hidden="!inView" data-testid="route-finder">
        <div class="route-public comes" :hidden="!inView" data-testid="route-public">
            <!-- The panel's route-only class hides the list. Keep it drawn while the finder slides out. -->
            <div class="route-list comes from-left" :hidden="props.tab !== 'public' || !!state.choices">
                <div class="map-finder-top">
                    <div ref="picker" @focusout="focusOut">
                        <div class="control map-finder-field">
                            <label class="map-finder-find">
                                <AppIcon name="search" :size="19" />
                                <span class="sr-only">{{ t('routes.search') }}</span>
                                <input
                                    ref="field"
                                    type="search"
                                    data-testid="route-search"
                                    :value="state.text"
                                    :maxlength="TEXT_MAX"
                                    :placeholder="searchPrompt"
                                    autocomplete="off"
                                    class="keeper-ignore"
                                    data-1p-ignore="true"
                                    data-bwignore="true"
                                    data-lpignore="true"
                                    spellcheck="false"
                                    enterkeyhint="search"
                                    @input="typed"
                                    @keydown.enter="submit"
                                />
                            </label>
                            <span class="route-divider" aria-hidden="true"></span>
                            <button
                                ref="filter"
                                type="button"
                                class="route-acts"
                                data-testid="route-activities"
                                :aria-expanded="filtering"
                                @click="filtering = !filtering"
                            >
                                <span class="sr-only"
                                    >{{ t('routes.activities.label') }}: {{ several ? `${chosenNames}, ` : '' }}</span
                                >
                                <span>{{ chosenText }}</span>
                                <AppIcon name="chevron-down" :size="17" />
                            </button>
                        </div>

                        <div
                            v-if="choosing"
                            ref="sheet"
                            class="route-sheet comes from-above"
                            :inert="chosenAway"
                            data-testid="route-chips"
                        >
                            <label class="route-source-filter">
                                {{ t('routes.community.source') }}
                                <select
                                    data-testid="route-source"
                                    :value="state.source"
                                    @change="model.setSource(($event.target as HTMLSelectElement).value as RouteSource)"
                                >
                                    <option value="all">{{ t('routes.community.all') }}</option>
                                    <option value="walkers">{{ t('routes.community.walkers') }}</option>
                                    <option value="catalogue">{{ t('routes.community.catalogue') }}</option>
                                </select>
                            </label>
                            <button
                                type="button"
                                class="route-option"
                                data-testid="route-all"
                                :aria-pressed="all"
                                @click="model.setActivities(ACTIVITIES)"
                            >
                                <span class="route-check"><AppIcon v-if="all" name="check" :size="18" /></span>
                                {{ t('routes.activities.every') }}
                            </button>
                            <div class="route-sheet-line" aria-hidden="true"></div>
                            <div class="route-options" role="group" :aria-label="t('routes.activities.label')">
                                <button
                                    v-for="activity in ACTIVITIES"
                                    :key="activity"
                                    type="button"
                                    class="route-option"
                                    :data-testid="`route-activity-${activity}`"
                                    :aria-pressed="!all && state.activities.includes(activity)"
                                    @click="choose(activity)"
                                >
                                    <span class="route-check">
                                        <AppIcon
                                            v-if="!all && state.activities.includes(activity)"
                                            name="check"
                                            :size="18"
                                        />
                                    </span>
                                    {{ t(`routes.activity.${activity}`) }}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- As tall with a button as without one, so that nothing under it moves. -->
                <div
                    ref="line"
                    class="route-line"
                    :class="{
                        'route-free': !offered,
                        'route-empty': !count && !listedReviews.length && !offered,
                        'sr-only': (!offered && told.words === 'count') || (!count && state.status === 'loading'),
                    }"
                    tabindex="-1"
                    data-testid="route-line"
                >
                    <div class="route-said">
                        <!-- What is read out comes and goes as text; what is seen stands beside it, and fades. -->
                        <p class="sr-only" role="status" data-testid="route-state">{{ spoken }}</p>
                        <p
                            v-if="saysState"
                            ref="stateWords"
                            class="route-words route-sentence"
                            :class="{ 'route-gone': stateGoes }"
                            aria-hidden="true"
                            data-testid="route-line-state"
                        >
                            {{ saysState }}
                        </p>
                        <div class="route-count" :class="{ 'route-gone': told.words !== 'count' }">
                            <h3 v-if="count && inAreaShown" id="route-heading">
                                <span data-testid="route-area">{{ heading }}</span>
                            </h3>
                            <!-- Kept in its place, so that the line is as tall with it as without. -->
                            <span
                                v-if="count"
                                class="route-coming"
                                :class="{ 'route-now': state.rest === 'coming' }"
                                data-testid="route-coming"
                                >{{ inAreaShown ? `· ${t('routes.coming')}` : t('routes.coming') }}</span
                            >
                        </div>
                    </div>
                    <button
                        ref="here"
                        type="button"
                        class="route-here"
                        :class="{ 'route-worth': offered }"
                        :data-testid="inLine ? `route-${inLine.id}` : 'route-line-action'"
                        :disabled="!!inLine?.disabled"
                        @click="pressLine"
                    >
                        {{ label }}
                    </button>
                </div>

                <!-- Over the list while the sheet is open: its press closes the sheet and reaches nothing under it. -->
                <div
                    v-if="filtering"
                    class="route-shade"
                    data-testid="route-shade"
                    aria-hidden="true"
                    @pointerdown.stop
                    @mousedown.prevent
                    @click="closeSheet"
                ></div>

                <div
                    ref="list"
                    class="map-finder-scroll"
                    @scroll.passive="scrolling"
                    @pointerdown="pressOn"
                    @touchstart.passive="pressOn"
                >
                    <div
                        v-if="!count && state.status === 'loading'"
                        class="route-skeleton"
                        data-testid="route-loading"
                        aria-hidden="true"
                    >
                        <div v-for="n in 5" :key="n"></div>
                    </div>
                    <button
                        v-if="under"
                        ref="belowButton"
                        type="button"
                        class="route-action"
                        :data-testid="`route-${under.id}`"
                        :disabled="under.disabled"
                        @click="act(under.run, line)"
                    >
                        {{ under.label }}
                    </button>

                    <!-- What waits for a reviewer comes first, for the one who sent it and for an admin. -->
                    <div
                        v-if="listedReviews.length"
                        class="route-rows"
                        role="list"
                        :aria-label="t('photos.pending')"
                        data-testid="route-in-review"
                    >
                        <RouteRow
                            v-for="result in listedReviews"
                            :key="result.id"
                            role="listitem"
                            :row="listed(result)"
                            :testid="`route-row-${result.id}`"
                            :lifted="pointed.has(result.id)"
                            @press="selectRow(result.id)"
                            @point="(on: boolean) => point(on ? result.id : null)"
                        />
                    </div>
                    <div
                        v-if="count"
                        class="route-results comes"
                        :aria-busy="state.status === 'loading'"
                        data-testid="route-results"
                    >
                        <a class="route-skip" href="#route-end" data-testid="route-skip" @click.prevent="skip">{{
                            t('routes.skip')
                        }}</a>
                        <div v-for="part in parts" :key="part.id">
                            <h3 v-if="part.elsewhere" :id="part.id">
                                <span data-testid="route-elsewhere">{{ t('routes.elsewhere') }}</span>
                            </h3>
                            <div
                                class="route-rows"
                                role="list"
                                :aria-labelledby="part.elsewhere ? part.id : 'route-heading'"
                            >
                                <div
                                    v-for="block in part.blocks"
                                    :key="block.key"
                                    class="route-block"
                                    role="none"
                                    :style="{ '--high': `${high(block)}px` }"
                                >
                                    <RouteRow
                                        v-for="result in block.results"
                                        :key="result.id"
                                        role="listitem"
                                        :row="listed(result)"
                                        :testid="`route-row-${result.id}`"
                                        :lifted="pointed.has(result.id)"
                                        :starred="starred(result)"
                                        @press="selectRow(result.id)"
                                        @point="(on: boolean) => point(on ? result.id : null)"
                                    />
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Also under an empty answer: the paths of the publication are on the map then, and its credit is due. -->
                    <div
                        v-if="count || state.credit"
                        id="route-end"
                        ref="end"
                        class="route-end"
                        tabindex="-1"
                        data-testid="route-end"
                    >
                        <template v-if="partial">
                            <!-- What the status above reads out, seen where the rows stop. -->
                            <p class="route-state" aria-hidden="true" data-testid="route-stopped">{{ sentence }}</p>
                            <button
                                v-if="action"
                                ref="endButton"
                                type="button"
                                class="route-action"
                                :data-testid="`route-${action.id}`"
                                :disabled="action.disabled"
                                @click="act(action.run, end)"
                            >
                                {{ action.label }}
                            </button>
                        </template>
                        <RouteCredit v-if="state.credit" :credit="state.credit" />
                    </div>
                </div>
            </div>

            <section
                v-if="state.choices && !state.selected"
                class="route-chooser map-finder-scroll comes from-right"
                data-testid="route-chooser"
            >
                <RouteHead
                    :title="
                        choices.length === 1
                            ? t('routes.here_one')
                            : t('routes.here', { count: number(choices.length) })
                    "
                    testid="route-chooser-title"
                    back="route-chooser-back"
                    @back="back"
                />
                <ul class="map-trip-list">
                    <RouteRow
                        v-for="item in choices"
                        :key="item.id"
                        :row="item"
                        :testid="`route-choice-${item.id}`"
                        :lifted="false"
                        :starred="starredChoice(item.id)"
                        @press="model.select(item.id)"
                        @point="(on: boolean) => point(on ? lights(item.id) : null)"
                    />
                </ul>
                <RouteCredit v-if="state.credit" :credit="state.credit" />
            </section>

            <RouteCard
                v-if="opened || hit"
                :ctl="ctl"
                :model="model"
                :star="star"
                :estimate="estimate"
                :pointed="pointedPart"
                @point-part="pointPart"
                @point="pointedChoice = $event"
                @back="back"
                @say="beside?.say($event)"
            >
                <RoutePreview
                    v-if="opened && state.selected"
                    embedded
                    :heights="ground?.heights"
                    :climb="ground?.climb"
                    :estimate="estimate"
                    :model="model"
                    :position="app.position"
                    :sentence="previewSentence"
                    :view="props.view"
                    :zones-now="props.ctl.zonesNow"
                    :visible="props.open && inView && state.allowed && app.recorder.phase === 'idle'"
                    :viewer="app.account.kind === 'account' ? app.account.me.user.id : undefined"
                    :viewer-name="app.account.kind === 'account' ? app.account.me.user.username : undefined"
                    :admin="app.account.kind === 'account' && app.account.me.admin === true"
                    :may="client.may"
                    :followable="followable"
                    :followed="isFollowed"
                    :said="pressed"
                    :mine="props.tab === 'mine'"
                    :pointed="pointedPart"
                    :star="star"
                    :warned="beside?.warnedAlong"
                    :wait="beside?.startWait"
                    :decided="decidedHere"
                    @reveal="!props.open && ctl.openPanel('finder')"
                    @friend="addAuthor"
                    @point="pointPart"
                    @point-route="point"
                    @back="back"
                />
            </RouteCard>
        </div>
    </div>
</template>
