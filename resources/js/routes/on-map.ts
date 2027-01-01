// The layer lives as long as the map, even with no list or details mounted. Only a public list
// supplies a search area. This module loads after the base map has drawn its first frame.
import { watch } from 'vue';
import type { Controller } from '../record/controller';
import type { MapView } from '../map/view';
import { routeLayer } from '../map/route-layer';
import { listDistanceText } from '../record/format';
import type { I18n } from '../i18n';
import { numberTitle, pathTitle } from './describe';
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
            distance: (m) => listDistanceText(m, words.number),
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
    const paths = watch(
        () =>
            enabled()
                ? {
                      activities: s.activities,
                      named: false,
                      ...s.filters,
                      heat: app.settings.heat && !!trips.heat.trails,
                      own: s.own,
                      favourites: s.list && s.tab === 'favourites' ? s.favouriteIds : undefined,
                      listing: s.list,
                      quiet: s.list && s.tab === 'mine',
                  }
                : null,
        (value) => layer.paths(value),
        { immediate: true, flush: 'sync' },
    );
    // A change of account, a revoked cut or a layer being hidden invalidates any private pages at this spot.
    const privatePages = watch(
        [
            () => app.account.owner,
            () => app.settings.tracks,
            () => app.settings.heat,
            () => app.settings.heatFriends,
            () => trips.heat.trails,
            () => trips.ghosts,
            active,
        ],
        () => {
            if (s.hits.some((item) => item.walk)) selection.close();
        },
        { flush: 'sync' },
    );
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
        clearTimeout(timer);
        request?.abort();
        if (!enabled() || document.hidden || s.filters?.source === 'catalogue') {
            layer.walkers([]);
            return;
        }
        const { signal } = (request = new AbortController());
        void walkerLines(may, signal).then((lines) => {
            if (signal.aborted) return;
            layer.walkers(lines);
            // A withdrawn or replaced route may be a different page, with its previous detailed line cached.
            const publicPages = s.hits.filter((item) => item.community && !item.waiting);
            if (!publicPages.length) return;
            const editions = new Map(lines.map(({ id, walker }) => [id, walker!.revision]));
            if (publicPages.some((item) => editions.get(item.id) !== item.community_revision)) selection.close();
        });
        timer = setTimeout(update, 60_000);
    }
    const walkers = watch([enabled, () => s.filters?.source === 'catalogue'], update, {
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
        privatePages();
        walkers();
        paths();
        layer.dispose();
        s.layer = null;
    };
}
