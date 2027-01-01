// The layer lives as long as the map, even with no list or details mounted. Only a public list
// supplies a search area. This module loads after the base map has drawn its first frame.
import { watch } from 'vue';
import type { Controller } from '../record/controller';
import type { MapView } from '../map/view';
import { routeLayer } from '../map/route-layer';
import type { I18n } from '../i18n';
import { numberTitle, pathTitle, routeDistanceText } from './describe';
import { routeSelection, trailPages } from './selection';
import { walkerLines } from './walkers';
import '../../css/route-lines.css';

/** Connect one ready map, returning the listener and request cleanup for its owner. */
export function showRoutes(ctl: Controller, view: MapView, words: I18n) {
    const live = view.live()!;
    const selection = routeSelection(ctl);
    const s = selection.state;
    const app = ctl.state;
    const trips = ctl.trips.state;
    const active = () => app.ready && app.recorder.phase === 'idle' && !trips.follow && !trips.review && !app.placing;
    const may = async () => active() && (await ctl.gateState()).recording === false && active();
    // The review replaces the finder. Keep a way back to the other choices for just this walk.
    const clearChoices = watch(
        [
            () => trips.review?.uuid,
            () => trips.review?.trimming,
            () => app.account.owner,
            () => app.settings.tracks,
            () => app.settings.routes,
            () => app.settings.heat,
            () => app.settings.heatFriends,
        ],
        () => (s.reviewChoices = null),
        { flush: 'sync' },
    );
    s.reviewWalk = (walk, hits, at) => {
        void ctl.trips.openReview(walk.id);
        if (trips.review?.uuid !== walk.id || hits.length < 2) return;
        // Shared cuts and publications can be withdrawn during review. Resolve their ids from the
        // current heatmap and the next public overview when the list reopens.
        const choices = hits.map((hit): typeof hit => {
            if (hit.shared) return { id: hit.id, walk: true, shared: true };
            if (hit.community && !hit.waiting)
                return { id: hit.id, community: true, community_revision: hit.community_revision };
            return hit;
        });
        s.reviewChoices = {
            count: choices.length,
            label: words.t('routes.here', { count: words.number(choices.length) }),
            show() {
                ctl.trips.closeReview();
                selection.resumeChoices(choices, walk.id, at);
                ctl.openPanel('finder');
            },
        };
    };
    const layer = routeLayer(live, {
        words: {
            processed: words.t('routes.credit.processed'),
            numbered: (number) => numberTitle(number, words),
            path: (activity, place) => pathTitle(activity, words, place),
            distance: (m) => routeDistanceText(m, words.number),
            zoomIn: words.t('routes.zoom_in'),
        },
        may,
        unfollow: () => ctl.releaseFollow(),
        point: (ids) => (s.pointed = ids),
        pointPart: (part) => (s.part = part),
        pressPart: (part) => s.onPart?.(part),
        pick(hits, at) {
            if (!active() || (app.panel !== 'none' && app.panel !== 'finder')) return;
            const current = selection.current();
            if (s.step === 'card' && current?.walk && hits.some((entry) => entry.id === current.id)) {
                void ctl.trips.openReview(current.id);
                return;
            }
            // A heat trail summarises several visits. Keep its comparison and the busy-trail list.
            if (
                hits.length <= 5 &&
                (hits.length === 1 || !app.settings.heat) &&
                hits.some((item) => item.walk && !item.shared)
            ) {
                const pages = trailPages(hits);
                s.reviewWalk?.(pages[0]!, pages, at);
                return;
            }
            selection.pick(hits, at);
            ctl.openPanel('finder');
        },
        empty() {
            if (s.step !== 'list' && s.step !== 'map') ctl.openPanel('none');
        },
    });
    s.layer = layer;
    const enabled = () => active() && app.settings.routes;
    // Mine filters walks already drawn by My tracks or the heatmap, independently of the public layer.
    const tracks = watch(
        () => (active() ? s.own : undefined),
        (ids) => live.matchTracks(ids),
        { immediate: true, flush: 'sync' },
    );
    const paths = watch(
        () =>
            enabled()
                ? {
                      activities: s.activities,
                      named: false,
                      ...s.filters,
                      heat: app.settings.heat && !!trips.heat.trails,
                      favourites: s.list && s.tab === 'favourites' ? s.favouriteIds : undefined,
                      listing: s.list,
                      quiet: s.list && s.tab === 'mine',
                  }
                : null,
        (value) => layer.paths(value),
        { immediate: true, flush: 'sync' },
    );
    const needWalkers = () =>
        active() && ((app.settings.routes && s.filters?.source !== 'catalogue') || s.needsWalkerNames);
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
        clearTimeout(timer);
        request?.abort();
        if (!needWalkers() || document.hidden) {
            s.walkers = [];
            layer.walkers([]);
            return;
        }
        // An overview that started before a new edition was opened cannot revoke its preview.
        const single = s.singleWalker?.();
        const previous = s.hits;
        const { signal } = (request = new AbortController());
        void walkerLines(may, signal).then((lines) => {
            if (signal.aborted) return;
            s.walkers = lines;
            layer.walkers(lines);
            // A withdrawn or replaced route may be a different page, with its previous detailed line cached.
            // Closing the review starts this request just before the chooser restores its bare ids.
            const pages = s.hits.filter(
                (item) => item.community && !item.waiting && (!item.lines || previous.includes(item)),
            );
            if (!pages.length && !single) return;
            const overview = new Map(lines.map((spot) => [spot.id, spot]));
            if (
                (single &&
                    single === s.singleWalker?.() &&
                    overview.get(single.id)?.walker?.revision !== single.community_revision) ||
                pages.some((item) => overview.get(item.id)?.walker?.revision !== item.community_revision)
            ) {
                selection.withdraw();
                return;
            }
            if (pages.some((item) => !item.lines)) {
                s.hits = s.hits.map((item) => {
                    if (!item.community || item.waiting || item.lines) return item;
                    const spot = overview.get(item.id);
                    return spot?.walker
                        ? { ...item, name: spot.name, lines: [spot.walker.line], length_m: spot.length_m }
                        : item;
                });
            }
        });
        timer = setTimeout(update, 60_000);
    }
    const walkers = watch(needWalkers, update, {
        immediate: true,
        flush: 'sync',
    });
    document.addEventListener('visibilitychange', update);
    window.addEventListener('online', update);
    return () => {
        document.removeEventListener('visibilitychange', update);
        window.removeEventListener('online', update);
        clearTimeout(timer);
        request?.abort();
        walkers();
        clearChoices();
        s.reviewChoices = null;
        s.reviewWalk = null;
        tracks();
        live.matchTracks(undefined);
        paths();
        layer.dispose();
        s.walkers = [];
        s.layer = null;
    };
}
