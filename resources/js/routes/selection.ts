// The finder's visible steps (R39). A card exists only while its trail is selected. The list can stay
// mounted behind it, retaining its search, scroll and height until the person comes back.
import { shallowReactive } from 'vue';
import type { Controller } from '../record/controller';
import type { Activity, PreviewAnswer } from './contract';
import type { TrailHit, RouteLayer, Spot } from '../map/route-layer';

/** The three lists available from Find routes. */
export type RouteTab = 'public' | 'mine' | 'favourites';
type Level = 'small' | 'half' | 'full';
type Step = 'map' | 'list' | 'pick' | 'card' | 'open';

/** Keep personal walks first, then shared walks and public routes, shortest first in each group. */
export function trailPages(hits: TrailHit[]) {
    const order = (item: TrailHit) => (!item.walk ? 2 : item.shared ? 1 : 0);
    return [...hits].sort((a, b) => order(a) - order(b) || (a.length_m ?? Infinity) - (b.length_m ?? Infinity));
}

/** State shared by the map, the dock and the lazily loaded finder of one screen. */
export function createSelection() {
    const state = shallowReactive({
        step: 'map' as Step,
        list: false,
        level: 'half' as Level,
        full: false,
        /** What was chosen may no longer be read. It goes at once, and no picture of it slides out (R43). */
        withdrawn: false,
        returnedAt: -Infinity,
        tab: 'public' as RouteTab,
        hits: [] as TrailHit[],
        /** Other trails at the map press that opened a personal trip review. */
        reviewChoices: null as { count: number; label: string; show: () => void } | null,
        reviewWalk: null as ((walk: TrailHit, hits: TrailHit[], at?: [number, number]) => void) | null,
        /** A list row, favourite or address opens a preview without any map hits. */
        singleWalker: null as (() => PreviewAnswer['result'] | undefined) | null,
        index: 0,
        at: undefined as [number, number] | undefined,
        activities: ['walking'] as Activity[],
        activity: '',
        count: 0,
        layer: null as RouteLayer | null,
        pointed: [] as string[],
        part: null as number | null,
        onPart: null as ((part: number) => void) | null,
        filters: null as import('../map/route-paths').PathsView | null,
        favouriteIds: [] as string[],
        /** A saved outing can also stand for the catalogue route underneath it. */
        pointedFavourite: null as { id: string; opens: string } | null,
        /** Guest favourites resolve names against the same short-lived public overview as the map. */
        walkers: [] as readonly Spot[],
        needsWalkerNames: false,
        own: undefined as string[] | undefined,
    });
    // Back returns to a card only if one was shown, even if a walk has since disappeared from the group.
    let fromCard = false;
    function clear(step: 'map' | 'list' | 'open') {
        const list = step === 'open' ? state.list : step === 'list';
        if (step !== 'map') state.withdrawn = false;
        Object.assign(state, { step, list, hits: [], at: undefined, index: 0, full: false });
        fromCard = false;
    }
    /** Closes what the person may not read any more, such as a walk that is no longer shared. */
    function withdraw() {
        state.withdrawn = true;
        clear('map');
    }
    function current() {
        return state.hits[state.index];
    }
    /** A new viewport may change or withdraw walks without changing the public page being read. */
    function refreshWalks(refresh: (item: TrailHit) => TrailHit | undefined) {
        const selected = current();
        const hits: TrailHit[] = [];
        let index = -1;
        for (const item of state.hits) {
            const next = item.walk ? refresh(item) : item;
            if (!next) continue;
            if (item === selected) index = hits.length;
            hits.push(next);
        }
        if (index < 0) return withdraw();
        if (hits.length === state.hits.length && hits.every((item, i) => item === state.hits[i])) return;
        state.hits = hits;
        state.index = index;
    }
    function open() {
        if (state.step === 'open') return;
        fromCard = state.step === 'card';
        state.step = 'open';
    }
    function pick(hits: TrailHit[], at?: [number, number]) {
        if (!hits.length) return;
        const hit = current();
        if (state.step === 'card' && hit && hits.some((other) => other.id === hit.id && other.part === hit.part)) {
            return open();
        }
        const pages = trailPages(hits);
        fromCard = false;
        const direct = pages.length === 1 && !pages[0]!.walk;
        const step = direct ? 'open' : pages.length > 5 ? 'pick' : 'card';
        Object.assign(state, { step, hits: pages, index: 0, at, full: false, withdrawn: false });
    }
    function page(index: number) {
        const n = state.hits.length;
        if (!n) return;
        state.index = ((index % n) + n) % n;
        if (state.step === 'pick' || current()?.walk) state.step = 'card';
        state.full = false;
    }
    function back() {
        if (state.step === 'open' && state.full) state.full = false;
        else if ((state.step === 'open' || state.step === 'pick') && fromCard) state.step = 'card';
        else if (state.step !== 'list' && state.list) clear('list');
        else clear('map');
    }
    return {
        state,
        current,
        refreshWalks,
        pick,
        page,
        back,
        find() {
            clear('list');
            state.level = 'half';
        },
        /** Dismiss the results beside a selection, including the view Back would return to. */
        hideList() {
            state.list = false;
            state.layer?.forget();
        },
        returnToList(at: number) {
            state.returnedAt = at;
            clear('list');
        },
        open,
        /** A row or address names exactly one route, independent of any pages at the last map press. */
        openSingle() {
            clear('open');
        },
        /** Resume the list at the walk just reviewed. There was no intermediate card to go back to. */
        resumeChoices(hits: TrailHit[], id: string, at?: [number, number]) {
            fromCard = false;
            const index = hits.findIndex((item) => item.walk && item.id === id);
            Object.assign(state, { step: 'pick', hits, index, at, full: false, withdrawn: false });
        },
        choose() {
            fromCard = true;
            state.step = 'pick';
        },
        close() {
            clear('map');
        },
        withdraw,
    };
}

const selections = new WeakMap<Controller, ReturnType<typeof createSelection>>();

/** One selection per mounted map, independent of the lifetime of any list or preview. */
export function routeSelection(controller: Controller) {
    let selection = selections.get(controller);
    if (!selection) selections.set(controller, (selection = createSelection()));
    return selection;
}
