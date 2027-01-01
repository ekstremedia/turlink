// The layer lives as long as the map, even with no list or details mounted. Only a public list
// supplies a search area. This module loads after the base map has drawn its first frame.
import { watch } from 'vue';
import type { Controller } from '../record/controller';
import type { MapView } from '../map/view';
import { routeLayer } from '../map/route-layer';
import type { I18n } from '../i18n';
import { numberTitle, pathTitle, routeDistanceText } from './describe';
import { routeSelection } from './selection';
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
        const pages = s.hits.filter((item) => item.community && !item.waiting);
        const { signal } = (request = new AbortController());
        void walkerLines(may, signal).then((lines) => {
            if (signal.aborted) return;
            s.walkers = lines;
            layer.walkers(lines);
            // A withdrawn or replaced route may be a different page, with its previous detailed line cached.
            if (!pages.length && !single) return;
            const editions = new Map(lines.map(({ id, walker }) => [id, walker!.revision]));
            if (
                (single && single === s.singleWalker?.() && editions.get(single.id) !== single.community_revision) ||
                pages.some((item) => editions.get(item.id) !== item.community_revision && s.hits.includes(item))
            )
                selection.close();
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
        tracks();
        live.matchTracks(undefined);
        paths();
        layer.dispose();
        s.walkers = [];
        s.layer = null;
    };
}
