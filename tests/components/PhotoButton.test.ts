// The editor can finish loading its map after the album has already arrived.
import { expect, it, vi } from 'vite-plus/test';
import PhotoButton from '../../resources/js/route-photos/PhotoButton.vue';
import { mountPage, nextTick, unmountPages } from './mount';

const showPins = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/route-photos/markers', () => ({
    PhotoCarousel: {},
    publicPhotos: async () => [{ id: 'first' }],
    pendingAlbum: async () => ({ photos: [] }),
    publicPins: () => [{ id: 'first', lon: 1, lat: 2 }],
    showPins,
}));

it('attaches existing pins when the editor map becomes ready and removes them on exit', async () => {
    const remove = vi.fn(),
        stop = vi.fn();
    const map = { project: vi.fn(), getContainer: () => document.body };
    let ready: (event: { map: typeof map }) => void = () => {};
    const viewer = {
        getMap: () => null,
        onStyleLoad: (callback: typeof ready) => {
            ready = callback;
            return stop;
        },
    };
    showPins.mockReturnValue(remove);
    mountPage(PhotoButton, {
        editor: { viewer },
        editing: true,
        target: { kind: 'route', id: 'route', revision: 1 },
        route: () => ({ lines: [] }),
    });
    await vi.dynamicImportSettled();
    expect(showPins).not.toHaveBeenCalled();
    ready({ map });
    await nextTick();
    await vi.dynamicImportSettled();
    expect(showPins).toHaveBeenCalledOnce();
    expect(showPins.mock.calls[0]!.slice(0, 3)).toEqual([map, [{ id: 'first', lon: 1, lat: 2 }], false]);
    unmountPages();
    expect(remove).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
});
