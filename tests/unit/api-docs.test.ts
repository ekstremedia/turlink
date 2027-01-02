import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mapInstance = {
    once: vi.fn(),
    addSource: vi.fn(),
    addLayer: vi.fn(),
    resize: vi.fn(),
    remove: vi.fn(),
};

const MapCtor = vi.fn(function () {
    return mapInstance;
});
const addProtocol = vi.fn();
const ProtocolCtor = vi.fn(function () {
    return { tile: vi.fn() };
});

vi.mock('maplibre-gl', () => ({
    Map: MapCtor,
    addProtocol,
}));

vi.mock('pmtiles', () => ({
    Protocol: ProtocolCtor,
}));

describe('api-intro-map', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('mounts a MapLibre mini-map on self-hosted /map/outdoor.json and cleans up cleanly', async () => {
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal('fetch', fetchMock);
        mapInstance.once.mockImplementation((event: string, cb: () => void) => {
            if (event === 'load') queueMicrotask(cb);
        });

        const { mountMiniMap } = await import('../../resources/js/api-intro-map');
        const host = document.createElement('div');
        const teardown = await mountMiniMap(
            host,
            {
                type: 'Feature',
                bbox: [10.6, 59.9, 10.7, 59.95],
                geometry: {
                    type: 'LineString',
                    coordinates: [
                        [10.61, 59.91],
                        [10.68, 59.94],
                    ],
                },
            },
            new AbortController().signal,
        );

        expect(fetchMock).toHaveBeenCalledWith('/map/outdoor.json', expect.any(Object));
        expect(addProtocol).toHaveBeenCalledWith('pmtiles', expect.any(Function));
        expect(mapInstance.addSource).toHaveBeenCalledWith('demo-route', expect.objectContaining({ type: 'geojson' }));
        expect(mapInstance.addLayer).toHaveBeenCalledTimes(2);
        expect(mapInstance.resize).toHaveBeenCalled();
        expect(typeof teardown).toBe('function');
        teardown?.();
        expect(mapInstance.remove).toHaveBeenCalled();
    });

    it('returns undefined when /map/outdoor.json is unavailable or MapLibre fires error', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
        const { mountMiniMap } = await import('../../resources/js/api-intro-map');
        const host = document.createElement('div');
        const missing = await mountMiniMap(
            host,
            { type: 'Feature', bbox: [10.6, 59.9, 10.7, 59.95], geometry: { type: 'LineString', coordinates: [] } },
            new AbortController().signal,
        );
        expect(missing).toBeUndefined();

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
        mapInstance.once.mockImplementation((event: string, cb: () => void) => {
            if (event === 'error') queueMicrotask(cb);
        });
        const errored = await mountMiniMap(
            host,
            { type: 'Feature', bbox: [10.6, 59.9, 10.7, 59.95], geometry: { type: 'LineString', coordinates: [] } },
            new AbortController().signal,
        );
        expect(errored).toBeUndefined();
        expect(mapInstance.remove).toHaveBeenCalled();

        // Aborted signal after load cleans up without mounting.
        const controller = new AbortController();
        mapInstance.once.mockImplementation((event: string, cb: () => void) => {
            if (event === 'load') {
                controller.abort();
                queueMicrotask(cb);
            }
        });
        const aborted = await mountMiniMap(
            host,
            { type: 'Feature', bbox: [10.6, 59.9, 10.7, 59.95], geometry: { type: 'LineString', coordinates: [] } },
            controller.signal,
        );
        expect(aborted).toBeUndefined();

        // Constructor failure falls back gracefully.
        MapCtor.mockImplementationOnce(() => {
            throw new Error('no webgl');
        });
        const failedCtor = await mountMiniMap(
            host,
            { type: 'Feature', bbox: [10.6, 59.9, 10.7, 59.95], geometry: { type: 'LineString', coordinates: [] } },
            new AbortController().signal,
        );
        expect(failedCtor).toBeUndefined();
    });
});

describe('api-reference', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        delete (window as { Scalar?: unknown }).Scalar;
        vi.resetModules();
    });

    it('mounts Scalar with privacy flags disabled, demotes fallback h1 and syncs theme changes', async () => {
        document.documentElement.dataset.theme = 'dark';
        document.body.innerHTML =
            '<main><div class="api-ref-head"><h1>API reference</h1></div><div id="scalar-root" data-spec="/v1/openapi.json"></div></main>';
        const updateConfiguration = vi.fn();
        const destroy = vi.fn();
        const createApiReference = vi.fn(() => ({ updateConfiguration, destroy }));
        (window as { Scalar?: unknown }).Scalar = { createApiReference };

        await import('../../resources/js/api-reference');

        expect(document.querySelector('.api-ref-head h1')).toBeNull();
        expect(document.querySelector('.api-ref-head .api-ref-kicker')?.textContent).toBe('API reference');
        expect(createApiReference).toHaveBeenCalledWith(
            expect.any(HTMLElement),
            expect.objectContaining({
                url: '/v1/openapi.json',
                proxyUrl: '',
                hideClientButton: true,
                showDeveloperTools: 'never',
                telemetry: false,
                withDefaultFonts: false,
                hideDarkModeToggle: true,
                forceDarkModeState: 'dark',
                agent: { disabled: true },
                mcp: { disabled: true },
            }),
        );

        document.documentElement.dataset.theme = 'light';
        await new Promise((r) => setTimeout(r, 10));
        expect(updateConfiguration).toHaveBeenCalledWith({ forceDarkModeState: 'light' });
    });
});

describe('api-intro', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        vi.resetModules();
        vi.restoreAllMocks();
    });

    it('fetches live routes, renders SVG, cycles routes and handles copy buttons', async () => {
        document.body.innerHTML = `
            <main>
                <div hidden data-demo-controls><button type="button" data-demo-next>Next</button></div>
                <p role="status" data-demo-status></p>
                <p role="status" data-copy-status></p>
                <div data-api-demo
                     data-loading="Loading"
                     data-empty="Empty"
                     data-failed="Failed"
                     data-loaded="Loaded {name}"
                     data-copied="Copied"
                     data-copy-failed="Copy failed">
                    <div data-demo-map></div>
                    <strong data-demo-name></strong>
                    <span data-demo-credit></span>
                    <code data-demo-url></code>
                    <pre><code data-demo-json></code></pre>
                    <button type="button" data-copy-target="[data-demo-url]">Copy</button>
                </div>
            </main>
        `;

        const feature1 = {
            type: 'Feature',
            id: '00000000-0000-4000-8000-000000000001',
            bbox: [10.6, 59.9, 10.7, 59.95],
            geometry: {
                type: 'LineString',
                coordinates: [
                    [10.61, 59.91],
                    [10.63, 59.92],
                    [10.65, 59.93],
                    [10.67, 59.94],
                    [10.69, 59.95],
                ],
            },
            properties: {
                name: 'Example Loop',
                credit: { attribution: 'example-user', licence: 'CC-BY-4.0', licence_url: 'https://example.org' },
            },
        };
        const feature2 = {
            type: 'Feature',
            id: '00000000-0000-4000-8000-000000000002',
            bbox: [10.6, 59.9, 10.7, 59.95],
            geometry: {
                type: 'MultiLineString',
                coordinates: [
                    [
                        [10.61, 59.91],
                        [10.62, 59.92],
                        [10.63, 59.93],
                        [10.64, 59.94],
                    ],
                ],
            },
            properties: {
                name: 'Second Route',
                credit: { attribution: '© Kartverket', licence: 'CC-BY-4.0', licence_url: 'https://example.org' },
            },
        };

        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.startsWith('/v1/routes?')) {
                    return {
                        ok: true,
                        json: async () => ({
                            routes: [
                                {
                                    id: feature1.id,
                                    name: 'Example Loop',
                                    source: 'walkers',
                                    activity: 'walking',
                                    credit: feature1.properties.credit,
                                },
                                {
                                    id: feature2.id,
                                    name: 'Second Route',
                                    source: 'catalogue',
                                    activity: 'walking',
                                    credit: feature2.properties.credit,
                                },
                            ],
                        }),
                    };
                }
                if (url.includes(feature1.id)) return { ok: true, json: async () => feature1 };
                if (url.includes(feature2.id)) return { ok: true, json: async () => feature2 };
                return { ok: false };
            }),
        );

        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

        await import('../../resources/js/api-intro');
        await new Promise((r) => setTimeout(r, 30));

        expect(document.querySelector('[data-demo-name]')?.textContent).toBe('Example Loop');
        expect(document.querySelector('[data-demo-credit]')?.textContent).toBe('example-user · CC-BY-4.0');
        expect(document.querySelector('[data-demo-map] svg polyline')).not.toBeNull();
        expect(document.querySelector<HTMLElement>('[data-demo-controls]')?.hidden).toBe(false);

        // Copy button updates live status region.
        document.querySelector<HTMLButtonElement>('[data-copy-target]')?.click();
        await new Promise((r) => setTimeout(r, 10));
        expect(writeText).toHaveBeenCalled();
        expect(document.querySelector('[data-copy-status]')?.textContent).toBe('Copied');

        // Next route button loads the MultiLineString route.
        document.querySelector<HTMLButtonElement>('[data-demo-next]')?.click();
        await new Promise((r) => setTimeout(r, 30));
        expect(document.querySelector('[data-demo-name]')?.textContent).toBe('Second Route');
    });

    it('reports empty catalogue, failed geometry fetch and clipboard errors', async () => {
        document.body.innerHTML = `
            <main>
                <p role="status" data-demo-status></p>
                <p role="status" data-copy-status></p>
                <div data-api-demo
                     data-loading="Loading"
                     data-empty="Empty"
                     data-failed="Failed"
                     data-loaded="Loaded {name}"
                     data-copied="Copied"
                     data-copy-failed="Copy failed">
                    <div data-demo-map></div>
                    <strong data-demo-name></strong>
                    <span data-demo-credit></span>
                    <code data-demo-url>https://api.turlink.no/v1/routes</code>
                    <pre><code data-demo-json></code></pre>
                    <button type="button" data-copy-target="[data-demo-url]">Copy</button>
                </div>
            </main>
        `;

        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({ ok: true, json: async () => ({ routes: [] }) })),
        );
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
            configurable: true,
        });

        await import('../../resources/js/api-intro');
        await new Promise((r) => setTimeout(r, 20));
        expect(document.querySelector('[data-demo-status]')?.textContent).toBe('Empty');

        document.querySelector<HTMLButtonElement>('[data-copy-target]')?.click();
        await new Promise((r) => setTimeout(r, 10));
        expect(document.querySelector('[data-copy-status]')?.textContent).toBe('Copy failed');

        // Re-mount with a failing geometry fetch.
        vi.resetModules();
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.startsWith('/v1/routes?')) {
                    return {
                        ok: true,
                        json: async () => ({
                            routes: [
                                {
                                    id: '00000000-0000-4000-8000-000000000003',
                                    source: 'walkers',
                                    activity: 'walking',
                                    credit: {
                                        attribution: 'a',
                                        licence: 'CC-BY-4.0',
                                        licence_url: 'https://example.org',
                                    },
                                },
                            ],
                        }),
                    };
                }
                return { ok: false, status: 503 };
            }),
        );

        await import('../../resources/js/api-intro');
        await new Promise((r) => setTimeout(r, 20));
        expect(document.querySelector('[data-demo-status]')?.textContent).toBe('Failed');
    });
});
