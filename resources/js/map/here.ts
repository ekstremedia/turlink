// Where the visitor is, on a trip's map: the button that goes there, the dot that marks the place, and the first view of a
// route to draw.
//
// The position is asked for by a press alone ("Show my position", or "Create a new route"), once for each and never watched, and
// it is kept nowhere: it places the dot and moves the camera. The live map of `/kart` follows a walker and has its own
// (`live-map.ts`); the two share the dot's look (`css/trip-map.css`).
//
// The button stands in kart3d's own column of buttons (`rail.ts`), after "Show the whole route".
import { inNorway } from './coverage';
import { addRailButton } from './rail';
import type { HereWords } from './strings';

/** A place on the map, in degrees. */
export interface Place {
    lon: number;
    lat: number;
}

/** Asks the device where it is, once: null when it may not say, or cannot. `exact` is worth a wait for the GPS. */
export type AskPosition = (exact: boolean) => Promise<Place | null>;

/** The part of MapLibre's map used here: a test gives it a fake. */
export interface HereMap {
    getZoom(): number;
    jumpTo(view: { center: [number, number]; zoom: number }): unknown;
    easeTo(view: { center: [number, number]; zoom: number }, eventData: { originalEvent: Event }): unknown;
    on(event: 'movestart', listener: (event: { originalEvent?: unknown }) => void): unknown;
    off(event: 'movestart', listener: (event: { originalEvent?: unknown }) => void): unknown;
}

/** The part of MapLibre's marker used here. */
export interface HereMarker {
    setLngLat(place: [number, number]): HereMarker;
    addTo(map: HereMap): unknown;
    remove(): unknown;
}

/** What the button and the dot are made from. */
export interface HereOptions {
    /** The map's element, with kart3d's controls in it. */
    host: HTMLElement;
    words: HereWords;
    position: AskPosition;
    /** A marker drawn with `element`, not on a map yet. */
    marker: (element: HTMLElement) => HereMarker;
    /** The map as it is now, or null while there is none. */
    map: () => HereMap | null;
    /** A press found no position (true), or that is no longer news (false). */
    onMissing: (missing: boolean) => void;
}

/** The button and the dot on a map; `destroy` ends what is still being asked. */
export interface Here {
    /** The first view of a route to draw: goes to the visitor, unless they have moved the map or drawn (`empty`) meanwhile. */
    start(empty: () => boolean): Promise<void>;
    /** There is no map to move (no WebGL, or a lost graphics context): the button is off, like kart3d's own. */
    disable(off: boolean): void;
    destroy(): void;
}

/** A press comes in to this zoom, and stays where it is from a closer one: the live map's own rule. */
const PRESS_ZOOM = 15;
/** A route is drawn from a little further out, a few kilometres across: the live map's first view of a walker. */
const DRAWING_ZOOM = 14;
/** How long the page says that no position was found. */
const MISSING_MS = 8000;

/** Lucide's `locate`, as `map-icons.ts` has it for `/kart`: that file is the live map's and is not fetched here. */
const LOCATE = '<path d="M2 12h3M19 12h3M12 2v3M12 19v3"/><circle cx="12" cy="12" r="7"/>';

/** Puts the button among kart3d's in `options.host`. */
export function installHere({ host, words, position, marker, map, onMissing }: HereOptions): Here {
    /** Counts what was asked: only the answer to the last question moves the map. */
    let turn = 0;
    let dot: HereMarker | null = null;
    let missing: ReturnType<typeof setTimeout> | undefined;

    const button = addRailButton(host, {
        className: 'map-here',
        name: words.go,
        icon: LOCATE,
        after: '.kart3d-fit',
    });

    function mark(on: HereMap, { lon, lat }: Place) {
        if (!dot) {
            const element = document.createElement('div');
            element.className = 'position-dot';
            element.dataset.map = 'position';
            element.setAttribute('role', 'img');
            element.setAttribute('aria-label', words.dot);
            element.innerHTML = '<span class="position-centre"></span>';
            dot = marker(element);
        }
        dot.setLngLat([lon, lat]).addTo(on);
    }

    function tell(isMissing: boolean) {
        clearTimeout(missing);
        onMissing(isMissing);
        if (isMissing) missing = setTimeout(() => onMissing(false), MISSING_MS);
    }

    async function press(event: Event) {
        const mine = ++turn;
        tell(false);
        button.setAttribute('aria-busy', 'true');
        const place = await position(true);
        if (mine !== turn) return;
        button.removeAttribute('aria-busy');
        const on = map();
        if (!place || !on) return tell(!place);
        mark(on, place);
        // With the press as its event it is the visitor's own move, as kart3d's buttons send theirs: a
        // flyover lets go of the camera.
        on.easeTo(
            { center: [place.lon, place.lat], zoom: Math.max(on.getZoom(), PRESS_ZOOM) },
            { originalEvent: event },
        );
    }
    button.addEventListener('click', press);

    return {
        async start(empty) {
            const on = map();
            if (!on) return;
            const mine = ++turn;
            const zoom = on.getZoom();
            let moved = false;
            // The page's own moves, a resize among them, carry no event of the visitor's.
            const onMove = (event: { originalEvent?: unknown }) => {
                if (event.originalEvent) moved = true;
            };
            on.on('movestart', onMove);
            const place = await position(false);
            on.off('movestart', onMove);
            if (mine !== turn || map() !== on) return;
            // Outside Norway the map has too little to draw on so close: the whole country stays in view, as without a position.
            if (!place || !inNorway(place.lon, place.lat)) return;
            mark(on, place);
            if (!moved && on.getZoom() === zoom && empty()) {
                on.jumpTo({ center: [place.lon, place.lat], zoom: DRAWING_ZOOM });
            }
        },
        disable(off) {
            button.disabled = off;
        },
        destroy() {
            turn++;
            clearTimeout(missing);
            dot?.remove();
            button.remove();
        },
    };
}
