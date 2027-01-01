// A private layer owned by one viewer. Style reloads read the current lease, never a captured snapshot.
import type { Marker, GeoJSONSource } from 'maplibre-gl';
import { watch } from 'vue';
import type { I18n } from '../i18n';
import { canMove, PANE_MS, reducedMotion, SCREEN_MS, settled } from '../motion';
import { liveDistance } from '../trips/live-distance';
import type { LiveFriends } from '../trips/live-friends';
import { metresApart } from '../trips/drawn';
import { nameNear, TOLD_ANEW_M } from './near-name';
import { fixAge, remaining, sameGrant, sameWalk, visibleWalks, type LiveWalk, type Trail } from '../trips/live-walk';

// The first marker loads the same details panel opened by a name in Friends.
export { default as LiveFriendPanel } from '../components/map/LiveFriendPanel.vue';

const source = 'live-friend';
const casing = 'live-friend-casing';

/** Dispose before the map or account goes away, including while a style is loading. */
export function overlay(
    { map, Marker, LngLatBounds }: Awaited<ReturnType<typeof import('./live').startLiveMap>>,
    model: LiveFriends,
    { t, number }: I18n,
) {
    const { state } = model;
    const markers = new Map<
        string,
        { pin: Marker; walk: LiveWalk; card: HTMLElement; name: HTMLElement; details: HTMLElement }
    >();
    /** Dots on their way out. */
    const going = new Set<Marker>();
    let drawn: Trail['lines'] | undefined;
    let highlighted = false;

    let entering = false;

    function opacity() {
        map.setPaintProperty(source, 'line-opacity', highlighted ? 1 : 0.65);
        map.setPaintProperty(casing, 'line-opacity', highlighted ? 0.9 : 0.55);
    }

    // Wait for MapLibre's worker so the line is on screen for the whole fade.
    function reveal() {
        if (!entering || !map.getLayer(source) || !map.isSourceLoaded(source)) return;
        cancelEntrance();
        opacity();
    }
    function cancelEntrance() {
        if (entering) map.off('render', reveal);
        entering = false;
    }
    function erase() {
        cancelEntrance();
        drawn = undefined;
        if (map.getLayer(source)) map.removeLayer(source);
        if (map.getLayer(casing)) map.removeLayer(casing);
        if (map.getSource(source)) map.removeSource(source);
    }

    function draw(trail: Trail | null, highlight: boolean) {
        if (!trail) return erase();
        const existing = map.getSource<GeoJSONSource>(source);
        if (drawn !== trail.lines || !existing) {
            const coordinates = trail.lines.filter((line) => line.length > 1);
            if (!coordinates.length) return erase();
            const data = { type: 'MultiLineString' as const, coordinates };
            if (existing) {
                // A worker can reject a superseded style or geometry. It may clear only its own current display.
                void existing.setData(data).catch(() => {
                    if (drawn === trail.lines && map.getSource(source) === existing) model.rendererFailure();
                });
            } else {
                cancelEntrance();
                entering = !reducedMotion();
                map.addSource(source, { type: 'geojson', lineMetrics: true, data });
                const colors = getComputedStyle(map.getContainer());
                for (const id of [casing, source]) {
                    const color = colors.getPropertyValue(id === source ? '--friend-line' : '--ring').trim();
                    map.addLayer({
                        id,
                        type: 'line',
                        source,
                        layout: { 'line-cap': 'round', 'line-join': 'round' },
                        paint: {
                            'line-opacity': 0,
                            'line-opacity-transition': { duration: entering ? PANE_MS : 0, delay: 0 },
                            // Put the transparent stop before the start so older fixes stay visible.
                            // Line progress starts again after a privacy or recording gap.
                            'line-gradient': [
                                'interpolate',
                                ['linear'],
                                ['line-progress'],
                                -1.2,
                                'transparent',
                                0.65,
                                color,
                                1,
                                color,
                            ],
                        },
                    });
                }
                if (entering) map.on('render', reveal);
            }
            drawn = trail.lines;
        }
        if (existing && highlighted === highlight) return;
        map.setPaintProperty(source, 'line-width', highlight ? 5 : 3);
        map.setPaintProperty(casing, 'line-width', highlight ? 8 : 5);
        highlighted = highlight;
        if (!entering) opacity();
    }

    function marker(walk: LiveWalk) {
        if (!walk.position) return;
        const { lon, lat } = walk.position;
        let pick = markers.get(walk.source);
        if (!pick) {
            const element = document.createElement('button');
            element.type = 'button';
            element.className = 'friend-pick';
            element.dataset.testid = 'live-friend-marker';
            const dot = document.createElement('span');
            dot.className = 'friend-dot';
            const card = document.createElement('span');
            card.className = 'friend-card';
            card.dataset.testid = 'live-friend-card';
            card.id = 'live-walk-' + walk.source;
            const name = document.createElement('strong');
            const details = document.createElement('small');
            card.append(name, details);
            element.setAttribute('aria-controls', card.id);
            element.append(dot, card);
            const pin = new Marker({ element, anchor: 'center' }).setLngLat([lon, lat]).addTo(map);
            pick = { pin, walk, card, name, details };
            const entry = pick;
            element.addEventListener('click', (event) => {
                event.stopPropagation();
                // The map can consume pointer focus. Give the panel a button to return to on close.
                element.focus({ preventScroll: true });
                model.pick(entry.walk);
            });
            element.addEventListener('keydown', (event) => {
                if (event.key === 'Escape' && !entry.card.inert) {
                    event.stopPropagation();
                    model.dismiss();
                }
            });
            markers.set(walk.source, pick);
        } else if (pick.pin.getLngLat().lng !== lon || pick.pin.getLngLat().lat !== lat) pick.pin.setLngLat([lon, lat]);
        pick.walk = walk;
        const seconds = fixAge(walk)!;
        const age = seconds >= 45 ? t('map.live.stale', { seconds }) : t('map.live.age', { seconds });
        const element = pick.pin.getElement();
        const open = !!state.focused && sameWalk(state.focused, walk);
        const name = walk.name || walk.username;
        element.dataset.stale = String(seconds >= 45);
        element.setAttribute('aria-expanded', String(open));
        // An open card gives the button its full accessible name, including distance and age.
        if (open) element.removeAttribute('aria-label');
        else element.setAttribute('aria-label', name);
        pick.card.inert = !open;
        if (pick.name.textContent !== name) pick.name.textContent = name;
        const distance = open && liveDistance(state.trail, walk, number);
        const details = [distance, age, state.disconnected && t('map.live.disconnected')].filter(Boolean).join(' · ');
        if (pick.details.textContent !== details) pick.details.textContent = details;
    }

    /** Takes a friend's dot off the map: it fades, unless everything has to go at once. */
    async function leave({ pin }: { pin: Marker }, atOnce: boolean) {
        const element = pin.getElement();
        // The friend's walk has ended, or is not to be seen: the keyboard goes on from the map, and not from the top of the page.
        if (element.contains(document.activeElement)) map.getCanvas().focus({ preventScroll: true });
        const dot = element.querySelector<HTMLElement>('.friend-dot');
        if (!atOnce && canMove(dot)) {
            going.add(pin);
            element.inert = true;
            await settled(dot);
            going.delete(pin);
        }
        pin.remove();
    }

    /** Puts the chosen friend's place among the names, for the panel's words: anew when the friend has come some way. */
    function locate(drawn = false) {
        const chosen = state.focused;
        const walk = chosen && visibleWalks(model).find((one) => sameWalk(chosen, one));
        if (!walk?.position) return void (state.place &&= null);
        const at: [number, number] = [walk.position.lon, walk.position.lat];
        const before = state.place?.source === walk.source ? state.place : null;
        if (before && metresApart(before.at, at) < TOLD_ANEW_M && (before.near || !drawn)) return;
        state.place = { source: walk.source, at, near: nameNear(map, at) };
    }
    // Where no name could be read, there may be one when the map has been drawn.
    const settledMap = () => locate(true);

    function render() {
        const visible = visibleWalks(model);
        locate();
        for (const [key, pick] of markers) {
            if (visible.some((walk) => walk.source === key && walk.position)) continue;
            void leave(pick, state.concealed || !model.allowed());
            markers.delete(key);
        }
        for (const walk of visible) marker(walk);
        // The base map installs its sources first on every style.load.
        if (!map.getSource('position-ring')) return;
        const candidate = state.trail;
        const trail =
            candidate && remaining(candidate.walk) > 0 && visible.some((walk) => sameGrant(walk, candidate.walk))
                ? candidate
                : null;
        draw(trail, !!trail && !!state.focused && sameWalk(state.focused, trail.walk));
        if (!trail || state.camera !== trail || !model.idle()) return;
        const fix = trail.walk.position!;
        const bounds = new LngLatBounds().extend([fix.lon, fix.lat]);
        for (const line of trail.lines) for (const point of line) bounds.extend(point);
        const host = map.getContainer();
        const padding = Math.min(96, host.clientHeight / 4, host.clientWidth / 4);
        // A fit looks somewhere new (`looks`, `live-map.ts`).
        map.fitBounds(bounds, { duration: reducedMotion() ? 0 : SCREEN_MS, maxZoom: 16, padding }, { looks: true });
        model.fitted(trail);
    }

    function safeRender() {
        try {
            render();
        } catch {
            model.rendererFailure();
        }
    }
    function sourceError(event: unknown) {
        if ((event as { sourceId?: string }).sourceId === source && map.getSource(source)) model.rendererFailure();
    }
    map.on('error', sourceError);
    map.on('style.load', safeRender);
    map.on('click', model.dismiss);
    map.on('idle', settledMap);
    const unwatch = watch(
        () => [
            state.rendererFailed,
            state.concealed,
            state.disconnected,
            state.now,
            state.walks,
            state.trail,
            state.focused,
            state.camera,
            state.hidden,
        ],
        safeRender,
        { immediate: true, flush: 'sync' },
    );
    return () => {
        unwatch();
        map.off('style.load', safeRender);
        map.off('error', sourceError);
        map.off('click', model.dismiss);
        map.off('idle', settledMap);
        for (const pin of [...going, ...[...markers.values()].map((pick) => pick.pin)]) pin.remove();
        erase();
    };
}
