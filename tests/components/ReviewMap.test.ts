// A moderator may already be comparing a place on a submitted route when the base map finally comes.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import ReviewMap from '../../resources/js/components/admin/ReviewMap.vue';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import { mountPage, unmountPages } from './mount';

const viewer = vi.hoisted(() => ({
    webgl: true,
    create: vi.fn(),
    jump: vi.fn(),
    destroy: vi.fn(),
}));
vi.mock('../../resources/js/record/core', () => ({ recordCore: async () => ({ distance: () => 100 }) }));
vi.mock('../../resources/js/map', () => {
    const map = {
        on() {},
        resize() {},
        getLayer() {},
        getSource() {},
        getZoom: () => 10,
        jumpTo: viewer.jump,
    };
    return {
        createEngine: () => ({
            createViewer() {
                viewer.create();
                return {
                    getState: () => (viewer.webgl ? { mode: '2d' } : { error: { code: 'webgl_missing' } }),
                    setNorthUp() {},
                    getMap: () => map,
                    getBounds: () => null,
                    on() {},
                    onStyleLoad: (draw: (event: unknown) => void) => draw({ map }),
                    pause() {},
                    destroy: viewer.destroy,
                };
            },
            contours() {},
            attribution() {},
        }),
        Marker: class {
            setLngLat = () => this;
            addTo = () => this;
            remove() {}
        },
        kartStrings: () => ({ zoomIn: 'Zoom in' }),
        nameMap() {},
        resolveStyle: () => ({}),
        linkPhone() {},
        addCompactCredits() {},
        firstLabelLayer() {},
        installContours() {},
        installStyle() {},
        listenForPlace() {},
        routeViewerOptions() {},
        setHillshade() {},
    };
});

const outdoor = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as object;
let online = false;
const mount = () =>
    mountPage(ReviewMap, {
        route: {
            segments: [
                [
                    [10, 60, null],
                    [10.01, 60.01, null],
                ],
            ],
            places: [{ name: 'North', lon: 10.01, lat: 60.01, kind: 'parking' }],
            distance_m: 100,
        },
        tilesUrl: '/tiles',
        place: 0,
        previous: false,
        moves: [],
    });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    forgetStyle();
    online = false;
    viewer.webgl = true;
    vi.clearAllMocks();
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
            if (!online) throw new TypeError('Failed to fetch');
            return Response.json(outdoor);
        }),
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});
afterEach(() => {
    unmountPages();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

it('replaces the outline with one review map at the selected place when the signal returns', async () => {
    const host = mount();
    await vi.waitFor(() => expect(host.querySelector('.review-fallback path')).not.toBeNull());
    expect(host.querySelector('[data-testid="review-inspection"]')?.textContent).toContain('North');
    online = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(host.querySelector('[data-testid="review-zoom-in"]')).not.toBeNull());
    expect(viewer.jump).toHaveBeenCalledWith({ center: [10.01, 60.01], zoom: 16 });
    expect(host.querySelector('.review-fallback')).toBeNull();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(viewer.create).toHaveBeenCalledTimes(1);
    unmountPages();
    expect(viewer.destroy).toHaveBeenCalledTimes(1);
});

it('tries as soon as the network returns and stops after a WebGL refusal', async () => {
    const host = mount();
    await vi.waitFor(() => expect(host.querySelector('.review-fallback path')).not.toBeNull());
    online = true;
    viewer.webgl = false;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(viewer.create).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(viewer.create).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.review-fallback path')).not.toBeNull();
});

it('does not load an old proposal after the review has moved on', async () => {
    const host = mount();
    await vi.waitFor(() => expect(host.querySelector('.review-fallback path')).not.toBeNull());
    unmountPages();
    online = true;
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(viewer.create).not.toHaveBeenCalled();
});
