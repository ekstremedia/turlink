// As much of the live map as `map/route-layer.ts` asks for, with no WebGL: sources, layers, listeners and a camera. A degree of
// longitude is `perDegree` px wide, so a test can zoom by changing it. Markers are elements in `container`, as MapLibre's are.
// The style is a base map with its names, the end of the base map and one layer of the page; `features` is what a hit test
// finds, whatever its box.
type Listener = (event: Record<string, unknown>) => void;

export interface Move {
    how: 'fit' | 'ease' | 'jump';
    to: unknown;
    options: Record<string, unknown>;
}

export function fakeMap({ width = 800, height = 600, installed = true } = {}) {
    const container = document.createElement('div');
    Object.defineProperties(container, { clientWidth: { value: width }, clientHeight: { value: height } });
    const listeners = new Map<string, Set<Listener>>();
    const sources = new Map<string, { data: unknown; setData(data: unknown): void }>();
    const layers = new Map<string, Record<string, unknown>>();
    /** The base map's layers and the page's, then ours, in the order they are drawn. */
    const specs = new Map<string, Record<string, unknown>>(
        [
            { id: 'ground', type: 'background' },
            { id: 'roads', type: 'line' },
            { id: 'place-names', type: 'symbol' },
            { id: 'peak-names', type: 'symbol' },
            { id: 'kart3d-basemap-host', type: 'raster' },
            { id: 'tracks', type: 'line' },
        ].map((layer) => [layer.id, layer]),
    );
    const order = [...specs.keys()];
    const canvas = {
        style: { cursor: '' },
        /** How often it was given the focus. */
        focused: 0,
        focus() {
            canvas.focused++;
        },
    };
    const features: unknown[] = [];
    const tests: unknown[] = [];
    /** The tiles asked for again, each call's own. */
    const refreshed: Array<[string, unknown]> = [];
    const asks: { transform: ((url: string) => Record<string, unknown>) | null } = { transform: null };
    /** The state of each source's features, by `source` and id. It goes with its source, as MapLibre's does. */
    const states = new Map<string, Map<string | number, Record<string, unknown>>>();
    const camera = { lng: 10, lat: 60, zoom: 14, bearing: 0, pitch: 0 };
    /**
     * `slow`: a camera move stays under way, until `arrive`. `loading`: tiles are on their way. `lost`: the graphics
     * context is away, so there is no style to read or change; what stood when it went comes back with it. `slowLayout`:
     * a new filter is not laid out until `layOut`, and the lines are drawn as their last layout had them.
     */
    const state = {
        perDegree: 1000,
        moving: false,
        framedZoom: 13,
        slow: false,
        trackUnder: false,
        loading: false,
        lost: false,
        slowLayout: false,
    };
    /** A layer's filter as its tiles are laid out by it: with `slowLayout` not the one it was last given. */
    const lay = (spec: Record<string, unknown>) => {
        if (state.slowLayout) state.loading = true;
        else spec.laid = spec.filter;
    };
    let arriving: (() => void) | null = null;
    const moves: Move[] = [];

    function fire(type: string, event: Record<string, unknown> = {}) {
        for (const listener of listeners.get(type) ?? []) listener(event);
    }
    /** Ends a move that is under way, as MapLibre does when another begins. */
    function arrive() {
        const end = arriving;
        arriving = null;
        end?.();
    }
    function move(how: Move['how'], to: unknown, options: Record<string, unknown>, data: Record<string, unknown> = {}) {
        arrive();
        moves.push({ how, to, options });
        fire('movestart', data);
        const end = () => {
            state.moving = false;
            const next = to as { center?: [number, number]; zoom?: number; bearing?: number; pitch?: number };
            if (next.center) [camera.lng, camera.lat] = next.center;
            if (next.zoom !== undefined) camera.zoom = next.zoom;
            if (how === 'fit') camera.zoom = state.framedZoom;
            if (how === 'fit' || next.zoom !== undefined) fire('zoom', data);
            fire('moveend', data);
            // A move ends in a frame.
            fire('render');
        };
        if (!state.slow) return end();
        state.moving = true;
        arriving = end;
    }
    /** MapLibre throws at these while the graphics context is away. */
    function styled() {
        if (state.lost) throw new Error('no style');
    }
    const ring = () => sources.set('position-ring', { data: null, setData: () => {} });
    if (installed) ring();

    const map = {
        fire,
        once(type: string, listener: Listener) {
            const run: Listener = (event) => {
                map.off(type, run);
                listener(event);
            };
            map.on(type, run);
        },
        on: (type: string, listener: Listener) =>
            void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
        off: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
        getContainer: () => container,
        getStyle: () => (state.lost ? undefined : {}),
        isSourceLoaded: () => !state.loading,
        project: ([lon, lat]: [number, number]) => ({
            x: width / 2 + (lon - camera.lng) * state.perDegree,
            y: height / 2 - (lat - camera.lat) * state.perDegree,
        }),
        unproject: ([x, y]: [number, number]) => ({
            lng: camera.lng + (x - width / 2) / state.perDegree,
            lat: camera.lat - (y - height / 2) / state.perDegree,
        }),
        getCenter: () => ({ lng: camera.lng, lat: camera.lat }),
        getZoom: () => camera.zoom,
        getBearing: () => camera.bearing,
        getPitch: () => camera.pitch,
        isMoving: () => state.moving,
        cameraForBounds: () => ({ center: [camera.lng, camera.lat], bearing: 0, zoom: state.framedZoom }),
        fitBounds: (to: unknown, options: Record<string, unknown>, data?: Record<string, unknown>) =>
            move('fit', to, options, data),
        easeTo: (to: Record<string, unknown>, data?: Record<string, unknown>) => move('ease', to, to, data),
        jumpTo: (to: Record<string, unknown>, data?: Record<string, unknown>) => move('jump', to, to, data),
        addSource: (id: string, source: { data?: unknown }) => {
            const held = {
                ...source,
                data: source.data,
                tiles: (source as { tiles?: string[] }).tiles,
                setData: (data: unknown) => void (held.data = data),
                setTiles: (tiles: string[]) => void (held.tiles = tiles),
                serialize: () => ({ ...source, tiles: held.tiles }),
                /** Each image an image source was given, with its corners. */
                shown: [] as unknown[],
                updateImage: (next: unknown) => void held.shown.push(next),
            };
            sources.set(id, held);
        },
        getSource: (id: string) => (state.lost ? undefined : sources.get(id)),
        removeSource: (id: string) => {
            styled();
            sources.delete(id);
            states.delete(id);
        },
        setFeatureState: ({ source, id }: { source: string; id: string | number }, next: Record<string, unknown>) => {
            if (!sources.has(source)) throw new Error(`no source ${source}`);
            const held = states.get(source) ?? states.set(source, new Map()).get(source)!;
            held.set(id, { ...held.get(id), ...next });
        },
        getFeatureState: ({ source, id }: { source: string; id: string | number }) => ({
            ...states.get(source)?.get(id),
        }),
        addLayer: (layer: { id: string; paint: Record<string, unknown> }, before?: string) => {
            layers.set(layer.id, { ...layer.paint });
            specs.set(layer.id, { ...layer });
            lay(specs.get(layer.id)!);
            order.splice(before ? order.indexOf(before) : order.length, 0, layer.id);
        },
        getLayer: (id: string) => (state.lost ? undefined : specs.get(id)),
        getPaintProperty: (id: string, name: string) => layers.get(id)?.[name],
        getLayoutProperty: (id: string, name: string) =>
            (specs.get(id)?.layout as Record<string, unknown> | undefined)?.[name],
        removeLayer: (id: string) => {
            styled();
            layers.delete(id);
            specs.delete(id);
            order.splice(order.indexOf(id), 1);
        },
        moveLayer: (id: string, before?: string) => {
            styled();
            order.splice(order.indexOf(id), 1);
            order.splice(before ? order.indexOf(before) : order.length, 0, id);
        },
        getLayersOrder: () => [...order],
        setFilter: (id: string, filter: unknown) => {
            const spec = specs.get(id)!;
            spec.filter = filter;
            lay(spec);
        },
        getFilter: (id: string) => specs.get(id)?.filter,
        setPaintProperty: (id: string, name: string, value: unknown) => void (layers.get(id)![name] = value),
        setLayoutProperty: (id: string, name: string, value: unknown) => {
            const spec = specs.get(id)!;
            spec.layout = { ...(spec.layout as object), [name]: value };
        },
        queryRenderedFeatures: (box: unknown, options: unknown) => {
            tests.push([box, options]);
            return features;
        },
        getCanvas: () => canvas,
        refreshTiles: (source: string, tiles: unknown) => void refreshed.push([source, tiles]),
        setTransformRequest: (transform: typeof asks.transform) => void (asks.transform = transform),
        hasImage: (id: string) => images.has(id),
        addImage: (id: string, image: unknown, options: unknown) => void images.set(id, { image, options }),
    };
    const images = new Map<string, unknown>();
    /** What the live map was given to show of the way a line is walked: which of its two, and what. */
    const courses: Array<[string, unknown]> = [];
    const setCourse = (of: string, course: unknown) => void courses.push([of, course]);

    function dotFeatures() {
        const data = sources.get('found-dots')?.data as
            | { features: Array<{ id: number; properties: { ids: string } }> }
            | undefined;
        return data?.features ?? [];
    }
    const dots = () => dotFeatures().map((feature) => feature.properties.ids);

    class Marker {
        at: [number, number] = [0, 0];
        element: HTMLElement;
        constructor({ element }: { element: HTMLElement }) {
            this.element = element;
        }
        setLngLat(at: [number, number]) {
            this.at = at;
            return this;
        }
        addTo() {
            container.append(this.element);
            return this;
        }
        remove() {
            this.element.remove();
        }
    }

    return {
        /** One of the person's own tracks has the pointer (`state.trackUnder`): the finder's paths under it yield. */
        live: {
            map,
            Marker,
            setCourse,
            scaleWidth: 92,
            trackUnder: () => state.trackUnder,
            walksAt: () => [],
        } as never,
        map,
        images,
        courses,
        camera,
        state,
        moves,
        container,
        sources,
        layers,
        specs,
        order,
        canvas,
        features,
        /** Each hit test made: its box and options. */
        tests,
        asks,
        states,
        arrive,
        /** The map has laid its tiles out by the filters as they are now, and draws a frame. */
        layOut() {
            for (const spec of specs.values()) spec.laid = spec.filter;
            state.loading = false;
            fire('render');
        },
        refreshed,
        fire,
        ring,
        listening: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
        /** The person moves the map. */
        gesture(to: { center?: [number, number]; zoom?: number }) {
            fire('movestart', { originalEvent: {} });
            if (to.center) [camera.lng, camera.lat] = to.center;
            if (to.zoom !== undefined) camera.zoom = to.zoom;
            if (to.zoom !== undefined) fire('zoom', { originalEvent: {} });
            fire('moveend', { originalEvent: {} });
            fire('render');
        },
        /** The route finder's dots, each as the routes it stands for. */
        dots,
        /** The dots that are drawn stronger now, as their routes. */
        dotsInFront: () => {
            // Many found by name have a layer of their own, for the dots whose data says so.
            const many = [0, 1].find((set) => layers.get(`found-named-${set}-dot`)?.['circle-opacity'] === 1);
            if (many !== undefined)
                return dotFeatures()
                    .filter((feature) => (feature.properties as unknown as Record<string, boolean>)[`many${many}`])
                    .map((feature) => feature.properties.ids);
            const at = [0, 1].find((set) => layers.get(`found-front-${set}-dot`)?.['circle-opacity'] === 1);
            if (at === undefined) return [];
            return dotFeatures()
                .filter((feature) => states.get('found-dots')?.get(feature.id)?.[`front${at}`])
                .map((feature) => feature.properties.ids);
        },
        /** The pieces of the line as the map has them now. */
        line: () => (sources.get('found-route')?.data as { coordinates: number[][][] } | undefined)?.coordinates,
    };
}
