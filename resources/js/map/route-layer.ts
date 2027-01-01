// The route finder's own marks on the live map (`docs/web-map.md`, "Other trips, following and the finder"): the lines
// of all marked routes as paths (`route-paths.ts`), which results need a dot because no path shows them, the line of
// the chosen one, which of them are in front, and the camera moves those ask for. In the finder's lazy chunk, so it
// takes the map as `map/live.ts` hands it out and imports nothing of MapLibre.
//
//   * A fixed set of sources, layers and listeners, all of which goes with `dispose`. What a new base layer takes away is put
//     on again. A style made again after a restored graphics context is as it stood when that went: `restyled` makes it
//     as things are now. All of it is drawn by the map, so nothing here runs while the map moves.
//   * The camera: a chosen route is shown whole, at once where its extent is known, tilted too. Every move made here is
//     marked (`OURS`), and what a new size of the map brings is not the person's either. Any other is theirs. A preview that
//     comes after the person has moved the map is not framed, and Back returns the camera only if they have not moved it since.
//   * A route in parts: the part that is pointed at or chosen stands in front, the rest of its line and every path stepped
//     back, and a pointer or a press on a part is told (`parts`).
//   * The dots and paths are hidden from a screen reader: the list is their equal.
import type { GeoJSONSource, LngLatBoundsLike } from 'maplibre-gl';
import { PANE_MS, reducedMotion, SCREEN_MS } from '../motion';
import { lineDistance, type TrailHit, type TrailPicker } from './path-pointing';
import { routeContact } from './route-contact';
import { fitMargins, placeOf } from './room';
import { boundsOf } from '../routes/parts';
export type { TrailHit } from './path-pointing';
import { mapCredit } from '../routes/credit';
import type { Box } from '../trips/geometry';
import type { Course } from './course';
import { together } from './together';
export { together } from './together';
import { AERIAL_DIM, DIM, FADE_MS } from './pointing';
import { offStyle, routePaths, WIDE, type PathsView, type PathWords } from './route-paths';

type Live = Awaited<ReturnType<typeof import('./live').startLiveMap>>;
/** `[west, south, east, north]`. */
export type Bounds = number[];
/** Lines of `[lon, lat]`, apart from each other. */
export type Pieces = number[][][];

export interface Spot {
    id: string;
    lon: number;
    lat: number;
    /** A walker’s approved search overview stays out of the long-lived national tiles. */
    walker?: { revision: string; line: [number, number][]; activity: string; waiting?: boolean };
    kind?: 'route' | 'outing';
    /** An outing's route, whose path leads to it, and whether it is all of that route: the path is then its own too. */
    route?: string;
    covers?: boolean;
    bounds?: Bounds;
    name?: string;
    facts?: string;
    length_m?: number;
    grade?: string;
}

/** What the map has of the chosen result. */
export interface Chosen {
    /** The coarse preview line to draw until full detail arrives. */
    lines: Pieces;
    /** The line at full detail, once it has come. */
    full?: Pieces;
    /** The true extent of the whole. */
    bounds: Bounds;
    /** A walk credited to its contributor in the preview. */
    community?: boolean;
    /** It waits for a reviewer, and has the colour of that. */
    waiting?: boolean;
    /** Which way it is walked, of an outing that may be followed: the map's own arrows and names (`course.ts`). */
    course?: Course;
}

interface Camera {
    center: [number, number];
    zoom: number;
    bearing: number;
    pitch: number;
}

/** The most spots whose places are worked out in one task: in 3D each one's place asks the terrain for its height. */
const SLICE = 500;
/** No framing comes in closer than this: a short route keeps its surroundings. */
const MAX_ZOOM = 15;
const MOVE_MS = SCREEN_MS;
/** How far inside the map's edges a place must stand to count as in sight. */
const IN_SIGHT_PX = 44;
const SOURCE = 'found-route';
const CASING = 'found-route-casing';
/** The lowest layer of the chosen one's arrows and names, which lie over its line. */
const COURSE = 'chosen-course-way';
/** The told parts of a route that is in parts, one feature each. */
const PARTS = 'found-parts';
/** All of them, unseen: what a pointer or a finger meets. */
const REACH = 'found-parts-reach';
/** Two sets of casing and line that take turns, so that one part fades out while the next fades in. */
const FRONT_PARTS = ['found-part-0', 'found-part-1'];
/** How near a part a pointer and a finger reach it, in px. */
const REACH_PX = [9, 18];
const OURS = { turlinkRoute: true };
/** Ours too, and what a press asked for: the map looks somewhere new, which `live-map.ts` takes note of for the weather. */
const LOOKS = { ...OURS, looks: true };

/** Whether a spot, in px of a map so wide and high, is clear of the edges: nothing need move for it. */
const inSight = (x: number, y: number, width: number, height: number) =>
    x > IN_SIGHT_PX && x < width - IN_SIGHT_PX && y > IN_SIGHT_PX && y < height - IN_SIGHT_PX;

export function routeLayer(
    live: Live,
    {
        press,
        pick,
        empty,
        point,
        words,
        may,
        unfollow,
        pointPart = () => {},
        pressPart = () => {},
    }: {
        press?: (ids: string[]) => void;
        pick?: TrailPicker['pick'];
        empty?: () => void;
        point: (ids: string[]) => void;
        words: PathWords;
        /** Whether the gate lets the paths' address be asked for now (`client.ts`). */
        may: () => Promise<boolean>;
        /** Ends following the position, before the button to come in moves the map. */
        unfollow: () => void;
        /** The part of the chosen route under the pointer, or `null` when it has left them. */
        pointPart?: (part: number | null) => void;
        pressPart?: (part: number) => void;
    },
) {
    const { map } = live;
    const contact = routeContact(map);
    let card: TrailHit | null = null;
    let pageToReveal: string | undefined;
    let ring: [number, number] | undefined;
    let view: PathsView | null = null;
    let framedBounds: Bounds | undefined;
    let keepFrame = false;
    let awaitingPart: number | null = null;
    let refitting: ReturnType<typeof setTimeout> | undefined;
    if (pick) live.pickTrails?.(true);
    let spots: ReadonlyArray<Spot> = [];
    let byId = new Map<string, Spot>();
    /** The dots as they were last gathered, each as the results it stands for, and what of the map they were gathered by. */
    let groups: string[][] = [];
    let gathered = '';
    /** The next of the spots, while their places are still being worked out. */
    let gathering: ReturnType<typeof setTimeout> | undefined;
    let lifted: ReadonlyArray<string> = [];
    let chosen: string | null = null;
    /** The path of the chosen one, where it is an outing that no list has. */
    let its: string | undefined;
    /** A name search is on: the found ones stand out. */
    let named = false;
    /** What a name search's rows are of, and whether they are all of it. */
    let answer = { of: '', whole: true };
    /** The paths under the pointer, and those of a press on several, which stay in front while they are listed. */
    let near: string[] = [];
    let listed: string[] = [];
    /** What is in front now, what was asked for first, and whether the others step back. */
    let focus: ReadonlyArray<string> = [];
    let front: ReadonlyArray<string> = [];
    let line: Chosen | null = null;
    /** What the chosen one's own source was last given. */
    let drawn: Pieces = [];
    let going: ReturnType<typeof setTimeout> | undefined;
    /** The camera before the first of the previews on show, and whether the person has moved it since. */
    let before: Camera | null = null;
    /** Where Back is taking the camera, while it is on its way. */
    let returning: Camera | null = null;
    let touched = false;
    /** A move that is not ours has come since the press that brought the finder. */
    let strayed = false;
    /** `touched`, `unframed` and `strayed` as they stood before the last move, and whether a new size is being settled. */
    let was = [false, false, false] as [boolean, boolean, boolean];
    let resizing = false;
    let framed = false;
    /** A route was chosen whose extent nobody has said yet: its preview does. */
    let unframed = false;

    const duration = (ms: number) => (reducedMotion() ? 0 : ms);

    /** The chosen route's parts, the one that is to stand in front, the one that does and by which set of layers. */
    let pieces: Pieces[] = [];
    let part: number | null = null;
    let stood: number | null = null;
    let turn = 0;
    let parting: ReturnType<typeof setTimeout> | undefined;
    /** The part under the pointer. */
    let over: number | null = null;
    let touchedAt = 0;

    type Pointed = { point: { x: number; y: number }; defaultPrevented?: boolean; preventDefault?: () => void };
    function partAt({ x, y }: { x: number; y: number }, finger: boolean): number | null {
        if (!pieces.length || !map.getLayer(REACH)) return null;
        const reach = REACH_PX[finger ? 1 : 0]!;
        const hits = map.queryRenderedFeatures(
            [
                [x - reach, y - reach],
                [x + reach, y + reach],
            ],
            { layers: [REACH] },
        );
        const first = hits[0];
        if (!first) return null;
        if (hits.length === 1) return Number(first.properties.part);
        // Nearby sections can share a hit box on a small screen. Drawing order only breaks a tie.
        let closest = first;
        let best = Infinity;
        for (const hit of hits) {
            const distance = lineDistance(map, hit.geometry, x, y);
            if (distance < best) {
                closest = hit;
                best = distance;
            }
        }
        return Number(closest.properties.part);
    }
    function overPart(next: number | null) {
        if (next === over) return;
        over = next;
        pointPart(next);
    }
    const movedOverPart = ({ point }: Pointed) => overPart(partAt(point, false));
    const leftParts = () => overPart(null);
    const touching = () => (touchedAt = Date.now());
    /** A press on a part is that part's, and no press of the path under it. */
    function partPressed(event: Pointed) {
        if (event.defaultPrevented) return;
        const at = partAt(event.point, Date.now() - touchedAt < 1000);
        if (at === null) return;
        event.preventDefault!();
        pressPart(at);
    }
    // Before the paths listen, which then leave a press on a part alone.
    map.on('click', partPressed);
    map.on('mousemove', movedOverPart);
    map.on('mouseout', leftParts);
    map.on('touchstart', touching);

    /**
     * Room for the tools, the credits and the notes at the map's edges, never more than 70 % of the map either way. A route's
     * or an outing's way has words at its first and last points, half of them to each side, and they are clear of all that
     * too: they are not on the map yet when a list's extent is framed, so every frame has their room.
     */
    function padding(checkingCard = false) {
        const { clientWidth: width, clientHeight: height } = map.getContainer();
        const host = map.getContainer();
        const panel = host.closest('.map-screen')?.querySelector<HTMLElement>('.route-panel:not([inert])');
        if (panel?.offsetWidth) {
            const box = placeOf(host);
            const pane = placeOf(panel);
            const below = panel.offsetWidth >= width - 24;
            const beside = below ? 0 : Math.max(0, Math.min(width - 24, pane.right - box.left));
            const covered = below ? Math.max(0, Math.min(height - 24, box.bottom - pane.top)) : 0;
            const weather = host.closest('.map-screen')?.querySelector<HTMLElement>('.map-weather:not([inert])');
            // Endpoint words extend on both sides of the dot and may sit below it, above the scale and credits.
            // When checking an existing view the compact card has no endpoint labels to fit.
            const [left, right] = checkingCard
                ? fitMargins(12, 12, width - beside)
                : fitMargins(56, 112, width - beside);
            const underWeather = weather?.offsetWidth && placeOf(weather).right > box.left + beside + left;
            const [top, bottom] = fitMargins(underWeather ? 88 : 36, 88, height - covered);
            return { left: beside + left, right, top, bottom: covered + bottom };
        }
        const low = height < 530;
        const room = { left: 64, top: low ? 48 : 64, right: 120, bottom: low ? 64 : 88 };
        const across = Math.min(1, (width * 0.7) / (room.left + room.right));
        const down = Math.min(1, (height * 0.7) / (room.top + room.bottom));
        return {
            left: room.left * across,
            right: room.right * across,
            top: room.top * down,
            bottom: room.bottom * down,
        };
    }

    /** Keep the comparison steady while the whole path fits clear of the card and controls. */
    function reveal(bounds: Bounds) {
        const { clientWidth, clientHeight } = map.getContainer();
        const { left, right, top, bottom } = padding(true);
        for (const lon of [bounds[0]!, bounds[2]!]) {
            for (const lat of [bounds[1]!, bounds[3]!]) {
                const { x, y } = map.project([lon, lat]);
                if (x < left || x > clientWidth - right || y < top || y > clientHeight - bottom) {
                    frame(bounds);
                    return;
                }
            }
        }
    }

    // A simplified preview can leave out a bend, or even a whole branch of the selected section.
    // Check its actual extent just once when both the fit and the detailed parts have arrived.
    function actualBounds() {
        if (!line?.full || awaitingPart === null) return;
        const lines = pieces[awaitingPart];
        if (!lines?.some((line) => line.length > 1)) return;
        awaitingPart = null;
        return boundsOf(lines);
    }

    function frame(bounds: Bounds) {
        keepFrame = false;
        framed = true;
        framedBounds = bounds;
        const options = { padding: padding(), maxZoom: MAX_ZOOM, duration: duration(MOVE_MS) };
        const pitch = map.getPitch();
        // `fitBounds` reckons as if the map lay flat. Tilted, its near half is drawn larger, and a corner of the route would
        // fall outside: the camera for the flat map then stands as much farther out as the near edge is larger. MapLibre's
        // field of view puts the camera 1.5 heights away, so the edge, half a height nearer the person, is that much.
        const flat = pitch ? map.cameraForBounds(bounds as LngLatBoundsLike, { padding: options.padding }) : undefined;
        if (flat?.zoom === undefined) return void map.fitBounds(bounds as LngLatBoundsLike, options, LOOKS);
        const zoom = Math.min(MAX_ZOOM, flat.zoom - Math.log2(1 + Math.sin((pitch * Math.PI) / 180) / 3));
        map.easeTo({ ...flat, zoom, duration: options.duration }, LOOKS);
    }

    const paths = routePaths(map, {
        words,
        may,
        unfollow,
        taken: () => live.trackUnder?.() ?? false,
        scaleWidth: live.scaleWidth,
        press: (ids) => pressed(ids),
        picker: pick
            ? {
                  pick,
                  empty,
                  walksAt: (point, radius) => live.walksAt?.(point, radius) ?? [],
              }
            : undefined,
        near: (ids) => {
            near = ids;
            show();
            point(ids);
        },
        changed: (dots) => {
            show();
            // The line first: whether the chosen one has a dot goes by what is drawn of it.
            if (line) render();
            if (dots) arrange();
        },
    });

    function pressed(ids: string[]) {
        listed = ids.length > 1 ? [...ids] : [];
        press?.(ids);
        show();
    }

    /**
     * What is pointed at is in front; with nothing pointed at, the chosen one, those listed to choose among, or what a name
     * search found.
     */
    function show() {
        focus = near.length ? near : lifted;
        live.selectTrack?.(card?.walk ? card.id : undefined, !!card || !!chosen || !!(view?.listing && !view.quiet));
        // The selected preview takes over from the tiles, which may still be loading after a page turn.
        if (card) return void paths.front(card.walk || card.lines?.length ? [] : [card.id], true, card);
        if (line && chosen)
            return void paths.front(
                focus.filter((id) => id !== chosen),
                true,
            );
        // A part in front is all that is: the path of its route steps back with the others.
        if (part !== null && pieces[part]) return void paths.front([], true);
        const own = chosen === null ? [] : its ? [chosen, its] : [chosen];
        // Many found by name stand forward by themselves in the paths, which say what is put in front until they do.
        const held = own.length ? own : listed.length ? listed : (view?.favourites ?? paths.held());
        // Keep the chosen path in front until the preview arrives.
        front = !focus.length ? held : chosen === null || focus.includes(chosen) ? focus : [...focus, ...own];
        paths.front(front, chosen !== null || listed.length > 0 || named || !!view?.quiet || !!view?.favourites);
    }

    /** Whether the chosen one's own line says where it is: it is drawn, and large enough to see. */
    const lined = () => !!line && drawn.length > 0 && !paths.tiny(line.bounds);
    /** Whether a result is to have a dot as things stand; `own` is what `lined` says. */
    function wanted(id: string, own: boolean) {
        if (!paths.contains(id)) return false;
        if (id === chosen && (paths.linesHidden() || line)) return !own;
        return paths.hidden() ? listed.includes(id) || lifted.includes(id) : paths.small(id);
    }

    /** What of the map itself the dots go by: its camera, and whether the chosen one's line is on it. */
    const seen = () => {
        const { lng, lat } = map.getCenter();
        return `${lng} ${lat} ${map.getZoom()} ${map.getBearing()} ${map.getPitch()} ${drawn.length > 0}`;
    };

    /**
     * The dots as the spots stand at this zoom, for those that no path shows. The chosen one has none while its own line is
     * drawn and large enough to see: the middle of a long line is no place of the route's. Else it keeps a dot of its own,
     * whatever stands by it, unless its line has a start of its own. From afar an area search has no dot, but for what is
     * looked at, listed or pointed at.
     */
    function arrange() {
        clearTimeout(gathering);
        gathered = seen();
        // A preview needs at most its own dot. Skip projecting and grouping the rest of the search.
        if (line && chosen !== null) {
            gathering = undefined;
            groups = [];
            return put(lined());
        }
        const placed: Array<{ id: string; x: number; y: number }> = [];
        const finish = () => {
            gathering = undefined;
            groups = together(placed);
            // Asked now: the chosen one's line may have come since the first of them.
            put(lined());
        };
        const take = (from: number) => {
            for (const { id, lon, lat } of spots.slice(from, from + SLICE)) {
                // Not the chosen one, whose own dot `put` sees to: so its line says nothing about the others.
                if (id === chosen || !wanted(id, false)) continue;
                const { x, y } = map.project([lon, lat]);
                placed.push({ id, x, y });
            }
            // With many, the page answers in between, also before they are laid together and handed to the map; what
            // changes meanwhile starts this over.
            if (from + SLICE < spots.length) gathering = setTimeout(take, 0, from + SLICE);
            else if (from) gathering = setTimeout(finish);
            else finish();
        };
        take(0);
    }

    /** Adds the chosen one's own dot to the groups, if it is to have one, and hands them to the map. */
    function put(own: boolean) {
        if (chosen !== null && !line?.course && byId.has(chosen) && wanted(chosen, own)) groups.push([chosen]);
        paths.dots(
            groups.map((ids) => {
                const { lon, lat } = byId.get(ids[0]!)!;
                return { ids, lon, lat };
            }),
        );
    }

    const data = () => ({ type: 'MultiLineString' as const, coordinates: drawn });

    /** A preview always supplies its own geometry, even where the catalogue has a tile. */
    function own(): Pieces {
        // Walks already have a dedicated highlight in the tracks or heatmap layer.
        const lines = card ? (card.walk ? undefined : card.lines) : (line?.full ?? line?.lines);
        return lines?.filter((piece) => piece.length > 1) ?? [];
    }

    /** A layer that stands so is left: a style that is touched draws a new frame. */
    function paint(ids: readonly string[], value: number) {
        for (const id of ids)
            if (map.getPaintProperty(id, 'line-opacity') !== value) map.setPaintProperty(id, 'line-opacity', value);
    }
    /** The chosen one's own line, which steps back from a part that is in front. */
    const opacity = (value: number) =>
        paint([CASING, SOURCE], stood === null ? value : value * (map.getLayer('imagery') ? AERIAL_DIM : DIM));

    const colored = (name: string) => getComputedStyle(map.getContainer()).getPropertyValue(name).trim();
    /** Of the chosen one's edge and line. A route that is approved while it is on show eases from the one to the other. */
    const tints = () => {
        const waiting = (card ?? line)?.waiting;
        return [
            [CASING, colored(waiting ? '--waiting-ring' : '--ring')],
            [SOURCE, colored(waiting ? '--waiting-route' : '--found-route')],
        ] as const;
    };
    const setOf = (at: number) => [`${FRONT_PARTS[at]}-casing`, FRONT_PARTS[at]!];
    const partData = () => ({
        type: 'FeatureCollection' as const,
        features: pieces.map((lines, at) => ({
            type: 'Feature' as const,
            properties: { part: at },
            geometry: { type: 'MultiLineString' as const, coordinates: lines.filter((line) => line.length > 1) },
        })),
    });
    function lineLayer(id: string, color: string, width: number, under: string | undefined) {
        map.addLayer(
            {
                id,
                type: 'line',
                source: PARTS,
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: {
                    'line-color': colored(color),
                    'line-width': width,
                    'line-opacity': 0,
                    'line-opacity-transition': { duration: duration(FADE_MS) },
                },
            },
            under,
        );
    }

    function eraseParts() {
        parting = undefined;
        stood = null;
        if (!map.getStyle()) return;
        for (const id of [REACH, ...setOf(0), ...setOf(1)]) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(PARTS)) map.removeSource(PARTS);
    }

    /** Puts the parts on the style that is on and brings the one in front forward, or fades it out and takes them off. */
    let given: Pieces[] = [];
    function renderParts() {
        const source = map.getSource<GeoJSONSource>(PARTS);
        if (!pieces.length) {
            if (!source || parting !== undefined) return;
            if (stood !== null) paint(setOf(turn), 0);
            stood = null;
            parting = setTimeout(eraseParts, duration(FADE_MS));
            return;
        }
        if (!map.getSource('position-ring')) return;
        clearTimeout(parting);
        parting = undefined;
        if (!source) {
            stood = null;
            given = pieces;
            map.addSource(PARTS, { type: 'geojson', data: partData() });
            const under = [COURSE, 'route-contact', 'water-name'].find((id) => map.getLayer(id));
            lineLayer(REACH, '--found-route', WIDE[1]!, under);
            for (const at of [0, 1]) {
                const [casing, line] = setOf(at);
                lineLayer(casing!, '--ring', WIDE[0]!, under);
                lineLayer(line!, '--found-route', WIDE[1]!, under);
                for (const id of setOf(at)) map.setFilter(id, ['==', ['get', 'part'], -1]);
            }
        } else if (given !== pieces) {
            given = pieces;
            void source.setData(partData());
        }
        const next = part !== null && pieces[part] ? part : null;
        if (next === stood) return;
        if (stood !== null) paint(setOf(turn), 0);
        stood = next;
        if (next === null) return;
        turn = 1 - turn;
        for (const id of setOf(turn)) map.setFilter(id, ['==', ['get', 'part'], next]);
        paint(setOf(turn), 1);
    }

    /**
     * Puts the chosen one's own line on the style that is on, brings it up to date, or fades it out. It comes in over its
     * path, as wide, so that nothing jumps when the full line arrives.
     */
    function render() {
        const next = own();
        contact.show(
            card ? card.lines : line?.course ? undefined : part === null ? next : pieces[part],
            ring,
            card?.walk,
        );
        const fresh = next.length !== drawn.length || next.some((piece, at) => piece !== drawn[at]);
        let source = map.getSource<GeoJSONSource>(SOURCE);
        if (!next.length) {
            drawn = next;
            if (!source || going !== undefined) return;
            opacity(0);
            going = setTimeout(erase, duration(PANE_MS));
            return;
        }
        // The base map puts its own on first, on every style; before that there is nothing to draw on.
        if (!map.getSource('position-ring')) return;
        drawn = next;
        // setData preserves the previous source's credit when switching between walkers and the catalogue.
        const catalogue = !(card ?? line)?.community;
        if (source && !!source.attribution !== catalogue) {
            clearTimeout(going);
            erase();
            source = undefined;
        }
        if (source) {
            // It may be fading, or be back clear on a style made again, where its fade ran out with no style.
            clearTimeout(going);
            going = undefined;
            opacity(1);
            for (const [id, tint] of tints())
                if (map.getPaintProperty(id, 'line-color') !== tint) map.setPaintProperty(id, 'line-color', tint);
            if (fresh) void source.setData(data());
            return;
        }
        map.addSource(SOURCE, {
            type: 'geojson',
            data: data(),
            ...(catalogue ? { attribution: mapCredit(words.processed) } : {}),
        });
        const above = [REACH, 'route-contact', 'water-name', COURSE].find((id) => map.getLayer(id));
        for (const [at, [id, tint]] of tints().entries()) {
            const layer = {
                id,
                type: 'line' as const,
                source: SOURCE,
                layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
                paint: {
                    'line-color': tint,
                    'line-color-transition': { duration: duration(PANE_MS) },
                    'line-width': WIDE[at]!,
                    'line-opacity': 0,
                    'line-opacity-transition': { duration: duration(PANE_MS) },
                },
            };
            map.addLayer(layer, above);
        }
        opacity(1);
    }

    function erase() {
        going = undefined;
        // Nothing is left to take off a map that is gone.
        if (!map.getStyle()) return;
        for (const id of [SOURCE, CASING]) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(SOURCE)) map.removeSource(SOURCE);
    }

    /** The map has come to rest: which dots are needed, and whether a path still shows the chosen one, may have changed. */
    function rested() {
        returning = null;
        if (line) render();
        arrange();
    }

    function moved(event: unknown) {
        const { turlinkRoute, firstFix } = event as { turlinkRoute?: boolean; firstFix?: boolean };
        if (turlinkRoute || resizing) return;
        pageToReveal = undefined;
        was = [touched, unframed, strayed];
        touched = strayed = true;
        // The map goes by itself to the first position: a route that was opened before it is still to be shown.
        if (!firstFix) unframed = false;
    }
    /**
     * A new size is no move of the person's, as when a phone is turned. MapLibre says `movestart` and then `resize` in one
     * go, so what that start changed is put back; and what the page does in the same task to keep its place counts for
     * nothing either (`live-map.ts`'s `resize`).
     */
    function resized() {
        if (!map.isMoving()) [touched, unframed, strayed] = was;
        resizing = true;
        queueMicrotask(() => (resizing = false));
        reframe();
    }

    /** Recalculate panel clearance after layout settles, including when a phone is turned. */
    function reframe() {
        clearTimeout(refitting);
        refitting = setTimeout(() => {
            if (chosen && framedBounds && !touched && !keepFrame) frame(framedBounds);
            keepFrame = false;
        }, duration(FADE_MS));
    }

    /** What is found by name is told as it changes, not at every row: thousands of ids are work to go through. */
    function find() {
        paths.found(named ? spots.map(({ id }) => id) : [], answer.of, answer.whole);
    }

    /**
     * Makes what is on the map as the finder has it now. A style made again (a restored graphics context) has it all as it
     * stood when that went, and what has been said since met no style. Before the base map has put its own on there is
     * nothing to do; what stands so is not touched.
     */
    function match() {
        paths.render();
        renderParts();
        render();
    }
    function restyled() {
        match();
        // What is in front and what steps back, and the dots, were worked out with no style to go by.
        show();
        arrange();
    }
    /**
     * After every hover, fade and tile: the dots are gathered anew only where the camera has moved, or a line has come that
     * the map was not ready for. What else they go by gathers them as it changes.
     */
    function idled() {
        match();
        if (seen() !== gathered) arrange();
    }
    const restyling = () => paths.tidy();
    map.on('movestart', moved);
    map.on('moveend', rested);
    map.on('resize', resized);
    map.on('style.load', restyled);
    map.on('idle', idled);
    // A new base map is over ours from the frame that first draws it, and `idle` waits for all of its tiles.
    map.on('styledata', restyling);

    return {
        /**
         * All that was found so far; an empty list takes the markers away. `of` is the name and activities they are of, and
         * `whole` whether no more of them are coming, which may be all that has changed.
         */
        spots(next: ReadonlyArray<Spot>, of = '', whole = true) {
            answer = { of, whole };
            if (next === spots) {
                find();
                show();
                return;
            }
            spots = next;
            byId = new Map(next.map((spot) => [spot.id, spot]));
            paths.know(next);
            find();
            show();
            arrange();
        },

        /** Refresh the short-lived shared routes without disturbing the list or the camera. */
        walkers(next: readonly Spot[]) {
            paths.walkers(next);
            if (spots.some((s) => s.walker)) arrange();
        },

        /** An arrow or swipe requests a fit once the new page has its line. A later pan cancels it. */
        revealPage(id: string) {
            pageToReveal = id;
        },

        /** Show a card or its hover preview. Only an explicit turn can move the map. */
        card(hit: TrailHit | null, at?: [number, number], bounds?: Bounds) {
            card = hit;
            ring = hit ? at : undefined;
            listed = [];
            show();
            render();
            paths.hush(!!card);
            if (hit?.id !== pageToReveal) pageToReveal = undefined;
            if (pageToReveal && hit?.lines?.some((piece) => piece.length)) {
                pageToReveal = undefined;
                reveal(bounds ?? boundsOf(hit.lines));
            }
        },

        reframe,

        /** The name the paths gave a route, for one that is pressed there and is in no list. */
        nameOf: (id: string) => paths.nameOf(id),

        /** Keeps the button that comes in to the paths off the map, while a preview or a list to choose from is on show. */
        hush: (on: boolean) => paths.hush(on),

        /** A search has passed the gate: the catalogue may show another publication than the paths are drawn from. */
        searched: () => paths.recheck(),

        /** The paths of the marked routes, wherever the map goes, or `null` while they are not to be shown or asked for. */
        paths(next: PathsView | null) {
            view = next;
            named = !!view?.named;
            paths.set(view);
            find();
            show();
            arrange();
        },

        /** The rows under the pointer or with the focus. */
        lift(ids: ReadonlyArray<string>) {
            lifted = ids;
            // From afar the row's place is marked only now. A row that is left keeps its dot unseen, so that it can fade.
            if (ids.length && paths.hidden()) arrange();
            show();
        },

        /**
         * A preview opens (or another takes its place), or closes. The camera before the first is kept until `forget`. The
         * chosen route is shown whole at once, where the list knows its extent, unless `options.frame` is `false` (a route
         * opened from a `/kart` view link keeps the link's camera). `path` is the route of an outing in no list, or,
         * with none chosen, of the outings that are listed to choose among: it stays in front meanwhile.
         */
        choose(id: string | null, path?: string, options?: { frame?: boolean }) {
            // The outing in the place of its own path is the same press: a map that was moved since is left where it is.
            const framing = options?.frame === false ? false : path === undefined || path !== chosen || unframed;
            if (!id && path) listed = [path];
            if (chosen !== id) {
                framedBounds = undefined;
                awaitingPart = null;
            }
            chosen = id;
            its = path;
            unframed = false;
            if (id) {
                if (!before) {
                    const { lng, lat } = map.getCenter();
                    // Chosen while Back is still on its way: the camera to return to is the one it is going to.
                    before = returning ?? {
                        center: [lng, lat],
                        zoom: map.getZoom(),
                        bearing: map.getBearing(),
                        pitch: map.getPitch(),
                    };
                    touched = framed = false;
                }
                const spot = framing ? spots.find((one) => one.id === id) : undefined;
                if (spot?.bounds) frame(spot.bounds);
                else unframed = framing;
            }
            show();
            arrange();
        },

        /**
         * The parts of the chosen route, where it is in parts, and which of them stands in front; `undefined` when it is
         * not, or none is chosen.
         */
        parts(next: Pieces[] | undefined, front: number | null) {
            pieces = next ?? [];
            part = front;
            if (!pieces.length) overPart(null);
            renderParts();
            render();
            show();
            const actual = actualBounds();
            if (actual && !touched && actual.some((value, at) => value !== framedBounds?.[at])) frame(actual);
        },

        /** Fit the selected section, independent of which section is under the pointer. */
        fit(bounds: Bounds, selected: number | null = null) {
            awaitingPart = selected;
            frame(actualBounds() ?? bounds);
        },

        /** The chosen one's preview, which frames a route that no list had the extent of; `null` takes it away. */
        draw(next: Chosen | null) {
            const before = line?.course?.way;
            line = next;
            paths.focus(!!next && chosen !== null);
            show();
            render();
            // The same preview comes again with its full line: what lies over the line stays as it is.
            const turned = next?.course?.way !== before;
            if (turned) live.setCourse('chosen', next?.course ?? null);
            arrange();
            if (next && unframed) {
                unframed = false;
                frame(next.bounds);
            }
        },

        /** Leave the comparison behind, whether returning to the results or dismissing them. */
        forget() {
            before = null;
            // Closing the list beside an open route gives it more room. Keep this view through that resize.
            keepFrame = !!chosen && !!framedBounds;
            listed = [];
            // From afar those listed had dots for that alone.
            if (paths.hidden()) arrange();
            show();
        },

        /** Back: the camera as it was, if the person has not moved it. Says whether it is on its way there. */
        restore(): boolean {
            const to = before;
            before = null;
            if (!to || !framed || touched) return false;
            map.easeTo({ ...to, duration: duration(MOVE_MS) }, LOOKS);
            // After the call, which ends a move under way and says so.
            if (map.isMoving()) returning = to;
            return true;
        },

        /**
         * Puts a place the panel has covered, as on a phone, in the middle of what is left of the map. One still in sight
         * stays where it is: the map stands still while the panel slides in. At once, since a move on the way could be taken
         * for the person's; not while the map is on the move, and not once it has been moved by other than us, as by a
         * pan made and finished while the panel slid in.
         */
        centre({ lat, lon }: { lat: number; lon: number }) {
            if (map.isMoving() || strayed) return;
            const { x, y } = map.project([lon, lat]);
            const { clientWidth: width, clientHeight: height } = map.getContainer();
            if (!inSight(x, y, width, height)) map.jumpTo({ center: [lon, lat] }, OURS);
        },

        /**
         * What the map will show when the panel stands, with `keep` where `centre` will then put it. The screen has its new
         * layout from the start, only the drawing of it moves, and the ground stays where it is on the screen
         * (`components/map/stage.ts`): so what lies now where the terrain stands is what the map will show. `null` where
         * that does not hold: while the map moves, and tilted (3D), where a new size keeps no such thing.
         */
        coming(keep: { lat: number; lon: number } | null): Box | null {
            // The layer was already there before the press, including for the first GPS fix.
            strayed = false;
            const own = map.getContainer();
            const terrain = own.closest<HTMLElement>('.map-terrain');
            if (!terrain?.clientWidth || map.isMoving() || map.getPitch()) return null;
            const [now, then] = [own.getBoundingClientRect(), terrain.getBoundingClientRect()];
            const [width, height] = [terrain.clientWidth, terrain.clientHeight];
            // The middle of the map as it will be, in px of the map as it is.
            let x = own.clientWidth / 2 + (then.left + then.right - now.left - now.right) / 2;
            let y = own.clientHeight / 2 + (then.top + then.bottom - now.top - now.bottom) / 2;
            if (keep) {
                const at = map.project([keep.lon, keep.lat]);
                if (!inSight(at.x - x + width / 2, at.y - y + height / 2, width, height)) ({ x, y } = at);
            }
            const corners = [-1, 1].flatMap((across) =>
                [-1, 1].map((down) => map.unproject([x + (across * width) / 2, y + (down * height) / 2])),
            );
            const lons = corners.map(({ lng }) => lng);
            const lats = corners.map(({ lat }) => lat);
            return {
                west: Math.min(...lons),
                south: Math.min(...lats),
                east: Math.max(...lons),
                north: Math.max(...lats),
            };
        },

        dispose() {
            clearTimeout(going);
            clearTimeout(gathering);
            clearTimeout(parting);
            clearTimeout(refitting);
            if (pick) live.pickTrails?.(false);
            live.selectTrack?.(undefined, false);
            map.off('click', partPressed);
            map.off('mousemove', movedOverPart);
            map.off('mouseout', leftParts);
            map.off('touchstart', touching);
            map.off('movestart', moved);
            map.off('moveend', rested);
            map.off('resize', resized);
            map.off('style.load', restyled);
            map.off('idle', idled);
            map.off('styledata', restyling);
            if (line?.course) live.setCourse('chosen', null);
            line = null;
            offStyle(map, () => {
                eraseParts();
                contact.clear();
                erase();
            });
            paths.dispose();
        },
    };
}

export type RouteLayer = ReturnType<typeof routeLayer>;
