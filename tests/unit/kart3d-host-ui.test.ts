// What the installed kart3d can do for the map TurLink draws on /rediger-kart: put a host's own
// vector style under its terrain and route, and drop the route card, the profile and the layer list
// from its built-in controls while the map controls stay. Without WebGL (jsdom has none) a viewer has no
// map but still builds its controls, which is what these tests read. The map itself is checked in a
// browser (`tests/browser/map.spec.ts`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createRouteViewer, en } from 'kart3d/route';
import type { RouteViewer, RouteViewerOptions, SourcesConfig } from 'kart3d/route';

// The `.kart3d-*` class names below are kart3d's own, not its API: they can change in any kart3d release.
// When a test here fails after a kart3d upgrade, check the names against the new build's `dist/ui/*.js`
// before suspecting the options. The controls are found by their accessible names (the `strings` option,
// English here) where there is one, which is what a visitor and a screen reader meet.
let viewers: RouteViewer[] = [];
beforeEach(() => {
    // jsdom has no canvas: say so quietly, so kart3d finds no WebGL and the profile has no 2D context, without a "not implemented" line per call.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
    vi.restoreAllMocks();
    viewers.forEach((viewer) => viewer.destroy());
    viewers = [];
    document.body.innerHTML = '';
});

/** A route viewer in a new element, with the controls the page asks for. */
function open(options: RouteViewerOptions = {}) {
    const element = document.createElement('div');
    document.body.append(element);
    const viewer = createRouteViewer(element, {
        route: {
            version: 1,
            title: 'Example',
            segments: [
                {
                    coords: [
                        [8.78, 61.49, 985],
                        [8.79, 61.5, 990],
                    ],
                },
            ],
        },
        strings: en,
        ...options,
    });
    viewers.push(viewer);
    return {
        viewer,
        has: (selector: string) => element.querySelector(selector) !== null,
        /** A control by the start of its accessible name (a speed button's name goes on with the speed it is at). */
        named: (name: string) => element.querySelector(`button[aria-label^="${name}"]`) !== null,
    };
}

/** One basemap and TurLink's own terrain: what the map on /rediger-kart hands kart3d. The basemap is a placeholder, hidden when the style is put on. */
const ownSources: SourcesConfig = {
    basemaps: {
        outdoor: {
            tiles: 'https://example.invalid/none/{z}/{x}/{y}.png',
            tileSize: 256,
            maxzoom: 14,
            attribution: '© OpenStreetMap contributors',
        },
    },
    terrain: {
        tiles: `pmtiles://${location.origin}/tiles/terrain.pmtiles/{z}/{x}/{y}`,
        tileSize: 512,
        maxzoom: 12,
        encoding: 'terrarium',
        attribution: 'Mapterhorn',
    },
};

/** The options /rediger-kart gives the viewer: its own map, and no card, profile or layer list. */
const gpxOptions: RouteViewerOptions = {
    sources: ownSources,
    basemap: 'outdoor',
    theme: 'light',
    routeCard: false,
    profile: false,
    profileToggle: false,
};

describe('the built-in controls kart3d has by default', () => {
    // These make the tests below mean something: each thing they leave out is there when nobody asks.
    it('has the route card, the profile button, the layer list and the map controls', () => {
        const { has } = open();
        expect(has('.kart3d-card')).toBe(true);
        expect(has('.kart3d-profile-toggle')).toBe(true);
        expect(has('.kart3d-rail')).toBe(true);
    });

    it('has the layer list when there is more than one basemap', () => {
        expect(open().has('.kart3d-layers')).toBe(true);
    });
});

describe('the controls /gpx asks for', () => {
    it('has no route card, no profile button and no layer list', () => {
        const { has } = open(gpxOptions);
        expect(has('.kart3d-card')).toBe(false);
        expect(has('.kart3d-profile-toggle')).toBe(false);
        expect(has('.kart3d-layers')).toBe(false);
    });

    it('keeps play, stop, speed, 2D/3D, show-the-whole-route, full screen and the scrub bar, each by its name', () => {
        const { named, has } = open(gpxOptions);
        expect(named(en.play), 'play').toBe(true);
        expect(named(en.stop), 'stop').toBe(true);
        expect(named(en.speedLabel), 'speed').toBe(true);
        expect(named(en.modeLabel), '2D/3D').toBe(true);
        expect(named(en.fitRoute), 'show the whole route').toBe(true);
        expect(named(en.fullscreenEnter), 'full screen').toBe(true);
        expect(named(en.compassLabel), 'compass').toBe(true);
        // The scrub bar is the playhead's slider, still there with no graph (it has no button name: it is a slider).
        expect(has('[role="slider"]')).toBe(true);
    });

    it('each option does its own part: the card alone, the button alone', () => {
        const noCard = open({ routeCard: false });
        expect(noCard.has('.kart3d-card')).toBe(false);
        expect(noCard.has('.kart3d-profile-toggle')).toBe(true);

        const noButton = open({ profile: false, profileToggle: false });
        expect(noButton.has('.kart3d-card')).toBe(true);
        expect(noButton.has('.kart3d-profile-toggle')).toBe(false);
    });
});

describe('the map access a host style needs', () => {
    // `getMap` and `onStyleLoad` are where the style's sources and layers are put on once the map exists;
    // they cannot be run without WebGL, so this says they are the package's, and that they are safe to call early.
    it('has getMap and onStyleLoad, and neither does anything without a map', () => {
        const { viewer } = open(gpxOptions);
        expect(viewer.getMap()).toBeNull();
        const off = viewer.onStyleLoad(() => {
            throw new Error('there is no map, so there is no style to load');
        });
        expect(off).toBeTypeOf('function');
    });

    it('takes the basemap, the terrain and the theme of the host', () => {
        const { viewer } = open(gpxOptions);
        expect(viewer.getSources()).toEqual(ownSources);
        expect(viewer.getState().basemap).toBe('outdoor');
        expect(viewer.getState().theme).toBe('light');
    });
});
