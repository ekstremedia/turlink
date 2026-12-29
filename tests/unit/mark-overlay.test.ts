// Synthetic source failures exercise worker errors, style replacement, rejected updates and a render deadline.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import type { Map as LiveMap } from 'maplibre-gl';
import { overlay } from '../../resources/js/mark/overlay';
import type { Frame } from '../../resources/js/mark/replay';

vi.mock('maplibre-gl', () => ({
    Marker: class {
        setLngLat() {
            return this;
        }
        addTo() {
            return this;
        }
        remove() {}
    },
}));
afterEach(() => vi.useRealTimers());
const frame: Frame = {
    pick: [1, 0],
    trail: [
        [
            [0, 0],
            [1, 0],
        ],
    ],
    head: [],
    tail: [
        [
            [0, 0],
            [1, 0],
        ],
    ],
};
function setup(authorized?: () => boolean) {
    vi.useFakeTimers();
    const host = document.createElement('div');
    const sources = new Map<string, { setData: ReturnType<typeof vi.fn> }>();
    const layers = new Set(['record-line-casing']);
    const listeners = new Map<string, (e?: unknown) => void>();
    const map = {
        getContainer: () => host,
        isMoving: () => false,
        queryRenderedFeatures: () => ['mark-path', 'mark-recent'].map((id) => ({ layer: { id } })),
        on: (event: string, handler: () => void) => listeners.set(event, handler),
        off: (event: string) => listeners.delete(event),
        addSource: (id: string) => sources.set(id, { setData: vi.fn(async () => {}) }),
        getSource: (id: string) => sources.get(id),
        addLayer: ({ id }: { id: string }) => layers.add(id),
        getLayer: (id: string) => layers.has(id),
        removeLayer: (id: string) => layers.delete(id),
        removeSource: (id: string) => sources.delete(id),
        isSourceLoaded: () => true,
    };
    const fail = vi.fn(() => graphics.clear());
    const graphics = overlay(map as unknown as LiveMap, 'Simulator', 'MK', fail, authorized);
    const painted = vi.fn();
    graphics.draw(frame, painted);
    return {
        map,
        graphics,
        fail,
        sources,
        painted,
        fire: (event: string, data?: unknown) => listeners.get(event)?.(data),
    };
}
for (const failure of ['initial', 'replacement', 'update', 'stalled']) {
    it('clears a failed replay on ' + failure + ' without responding to base layer errors', async () => {
        const { graphics, fail, sources, painted, fire } = setup();
        fire('error', { sourceId: 'basemap' });
        expect(fail).not.toHaveBeenCalled();
        if (failure === 'replacement' || failure === 'update') {
            fire('render');
            expect(painted).toHaveBeenCalledOnce();
        }
        if (failure === 'replacement') {
            fire('styledataloading');
            sources.clear();
            fire('style.load');
        }
        if (failure === 'update') {
            sources.get('mark-motion')!.setData.mockRejectedValueOnce(new Error('failed'));
            graphics.draw(frame);
        } else if (failure === 'stalled') await vi.advanceTimersByTimeAsync(5000);
        else fire('error', { sourceId: 'mark-motion' });
        await vi.advanceTimersByTimeAsync(0);
        expect(fail).toHaveBeenCalledOnce();
        expect(sources.size).toBe(0);
        fire('render');
        if (failure === 'initial' || failure === 'stalled') expect(painted).not.toHaveBeenCalled();
        graphics.dispose();
    });
}

it('starts on the first rendered frame even if continuous GPS updates keep the camera moving', async () => {
    const { map, graphics, fail, painted, fire } = setup();
    map.isMoving = () => true;
    fire('render');
    expect(painted).toHaveBeenCalledOnce();
    for (let i = 0; i < 7; i++) {
        fire('render');
        await vi.advanceTimersByTimeAsync(1000);
    }
    expect(fail).not.toHaveBeenCalled();
    expect(painted).toHaveBeenCalledOnce();
    map.isMoving = () => false;
    fire('render');
    expect(painted).toHaveBeenCalledOnce();
    graphics.dispose();
});

it('waits for both strokes during the review fit but allows Find if the camera keeps moving off-screen', async () => {
    const { map, graphics, painted, fire } = setup();
    map.isMoving = () => true;
    map.queryRenderedFeatures = () => [];
    fire('render');
    expect(painted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(650);
    fire('render');
    expect(painted).toHaveBeenCalledOnce();
    graphics.dispose();
});

it.each(['render', 'style.load'])('checks a paused replay deadline before %s can paint', (event) => {
    let valid = true;
    const { fire, sources, fail, painted, graphics } = setup(() => valid);
    valid = false;
    fire(event);
    expect(fail).toHaveBeenCalledOnce();
    expect(painted).not.toHaveBeenCalled();
    expect(sources.size).toBe(0);
    graphics.dispose();
});

// The live map takes a camera call as a look only when it says so (`live-map.ts`): without it the weather stays behind.
it('says that "Find" looks somewhere new', () => {
    const { map, graphics } = setup();
    const easeTo = vi.fn();
    Object.assign(map, { easeTo, getZoom: () => 9 });
    // The panes it keeps clear of are looked for beside the map.
    document.createElement('div').append(map.getContainer());
    graphics.find();
    expect(easeTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ center: [1, 0], zoom: 15 }), {
        looks: true,
    });
    graphics.dispose();
});
