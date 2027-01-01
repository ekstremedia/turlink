// Exercise the editor and guest preview with the real gallery, carousel and pins on a synthetic map.
import { readFileSync } from 'node:fs';
import { h, ref, type Component } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import type { Photo, PhotoTarget } from '../../resources/js/route-photos/client';
import type { PhotoRoute } from '../../resources/js/route-photos/prepare';
import PhotoButton from '../../resources/js/route-photos/PhotoButton.vue';
import { fakeMap } from '../unit/fake-map';
import { mountPage, nextTick, unmountPages } from './mount';

vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));
vi.mock('../../resources/js/route-library/account', () => ({ libraryAccount: async () => null }));

const target: PhotoTarget = { kind: 'route', id: '00000000-0000-4000-8000-000000000001', revision: 1 };
const first = { id: '00000000-0000-4000-8000-000000000002', lon: 10, lat: 60, method: 'manual' } satisfies Photo;
const second = { ...first, id: '00000000-0000-4000-8000-000000000003', lon: 10.005 };
const route = (): PhotoRoute => ({
    lines: [
        [
            [10, 60],
            [10.01, 60],
        ],
    ],
});
const image = (id: string) => `/api/routes/photos/${id}/image`;
const thumbnail = (id: string) => `/api/routes/photos/${id}/thumbnail`;

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
        this.open = false;
    };
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        },
    );
});
afterEach(() => vi.unstubAllGlobals());

function album(photos: Photo[]) {
    const read = vi.fn(async (url: string) => {
        if (url.endsWith('.wasm')) return new Response(readFileSync('resources/wasm/turlink_core.wasm'));
        if (url === `/api/routes/${target.id}/photos?revision=1`) return Response.json({ photos });
        throw new Error('Unexpected photo request');
    });
    vi.stubGlobal('fetch', read);
    return read;
}

async function preview(photos: Photo[]) {
    const read = album(photos);
    const scene = fakeMap();
    document.body.append(scene.container);
    const reveal = vi.fn();
    const setCamera = vi.fn();
    const host = mountPage(PhotoButton, {
        target,
        route,
        preview: async () => true,
        onReveal: reveal,
        view: { live: () => ({ map: scene.map }), camera: () => ({ zoom: 12, bearing: 20 }), setCamera },
    });
    await vi.dynamicImportSettled();
    expect(read.mock.calls.map(([url]) => url)).toEqual([`/api/routes/${target.id}/photos?revision=1`]);
    const large = () => host.querySelector('.photo-large')?.getAttribute('src');
    return { host, scene, reveal, setCamera, large };
}

it('attaches existing pins when the editor map becomes ready and removes them on exit', async () => {
    const read = album([first]);
    const stop = vi.fn();
    const { map, container, listening } = fakeMap();
    document.body.append(container);
    let ready: (event: { map: typeof map }) => void = () => {};
    const viewer = {
        getMap: () => null,
        onStyleLoad: (callback: typeof ready) => {
            ready = callback;
            return stop;
        },
    };
    mountPage(PhotoButton, { editor: { viewer }, editing: true, target, route });
    await vi.dynamicImportSettled();
    expect(read).toHaveBeenCalledOnce();
    expect(container.querySelector('.photo-anchor')).toBeNull();
    ready({ map });
    await nextTick();
    await vi.dynamicImportSettled();
    expect(container.querySelector('.route-photo-marker img')?.getAttribute('src')).toBe(thumbnail(first.id));
    unmountPages();
    expect(container.querySelector('.photo-anchor')).toBeNull();
    expect(listening()).toBe(0);
    expect(stop).toHaveBeenCalledOnce();
});

it('leaves the map and controls clear for an empty preview', async () => {
    const { host, scene } = await preview([]);
    expect(host.querySelector('button, .photo-carousel')).toBeNull();
    expect(scene.container.querySelector('.photo-anchor')).toBeNull();
    expect(scene.listening()).toBe(0);
});

it('asks to save before opening an unsaved route', () => {
    const save = vi.fn();
    const editor = mountPage(PhotoButton, { editing: true, route, onSave: save });
    editor.querySelector('button')!.click();
    expect(save).toHaveBeenCalledOnce();
    expect(editor.querySelector('dialog')).toBeNull();
});

it('opens a lone marker directly and locates it without losing the camera bearing', async () => {
    const { host, scene, reveal, setCamera, large } = await preview([first]);
    expect(host.querySelectorAll('.photo-row button')).toHaveLength(1);
    scene.container.querySelector<HTMLButtonElement>('.route-photo-marker')!.click();
    expect(scene.container.querySelector('.route-photo-strip')).toBeNull();
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(host.querySelector('.photo-spot button')).toBeTruthy());
    expect(large()).toBe(image(first.id));
    expect(reveal).toHaveBeenCalledOnce();
    host.querySelector<HTMLButtonElement>('.photo-spot button')!.click();
    await vi.waitFor(() => expect(host.querySelector('dialog')).toBeNull());
    expect(setCamera).toHaveBeenCalledExactlyOnceWith({ lon: first.lon, lat: first.lat, zoom: 16, bearing: 20 });
    expect(scene.container.querySelector('[data-testid=route-photo-pin] img')?.getAttribute('src')).toBe(
        thumbnail(first.id),
    );
});

it('highlights a covered photo on focus and opens it in carousel order', async () => {
    const { host, scene, large } = await preview([first, second]);
    const cover = scene.container.querySelector('.route-photo-marker img');
    expect(cover?.getAttribute('src')).toBe(thumbnail(first.id));
    const choice = host.querySelectorAll<HTMLButtonElement>('.photo-row button')[1]!;
    choice.focus();
    await nextTick();
    await vi.dynamicImportSettled();
    expect(scene.container.querySelector('.photo-highlight img')?.getAttribute('src')).toBe(thumbnail(second.id));
    expect(scene.moves).toHaveLength(0);
    choice.click();
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(large()).toBe(image(second.id)));
    expect(scene.container.querySelector('.photo-highlight')).toBeNull();
    expect(scene.container.querySelector('.route-photo-marker img')).toBe(cover);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await nextTick();
    expect(large()).toBe(image(first.id));
});

it('allows another try after a failed open and ignores a late route after changing revision', async () => {
    const read = album([]);
    const revision = ref(1);
    const slow = Promise.withResolvers<PhotoRoute>();
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(slow.promise);
    const host = mountPage({
        render: () => h(PhotoButton as Component, { target: { ...target, revision: revision.value }, route: load }),
    });
    const button = host.querySelector('button')!;
    button.click();
    await vi.dynamicImportSettled();
    expect(host.querySelector('[role=alert]')?.textContent).toBe(nb['photos.failed']);
    const waits = () => button.getAttribute('aria-disabled') === 'true';
    expect(waits()).toBe(false);
    button.focus();
    button.click();
    await nextTick();
    // It keeps the focus while the gallery is fetched: the dialog gives the focus back to what had it.
    expect([waits(), button.disabled, document.activeElement]).toEqual([true, false, button]);
    expect(host.querySelector('[role=alert]')).toBeNull();
    revision.value++;
    await nextTick();
    slow.resolve(route());
    await vi.dynamicImportSettled();
    expect(waits()).toBe(false);
    expect(host.querySelector('dialog')).toBeNull();
    expect(read).not.toHaveBeenCalled();
});

it('gives the focus to the next photo when the one it was opened from is gone', async () => {
    let photos: Photo[] = [first, second];
    const { host, scene } = await preview(photos);
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
            url.endsWith('.wasm')
                ? new Response(readFileSync('resources/wasm/turlink_core.wasm'))
                : Response.json({ photos }),
        ),
    );
    const thumbs = () => host.querySelectorAll<HTMLButtonElement>('.photo-row button');
    const [opener] = thumbs();
    opener!.focus();
    opener!.click();
    await vi.waitFor(() => expect(host.querySelector('.photo-large')).toBeTruthy());
    opener!.focus();
    // A reviewer takes the photo away while it is looked at.
    photos = [second];
    window.dispatchEvent(new CustomEvent('turlink:route', { detail: { id: target.id } }));
    await vi.waitFor(() => expect(thumbs()).toHaveLength(1));
    await vi.waitFor(() => expect(document.activeElement).toBe(thumbs()[0]));
    expect(scene.container.querySelectorAll('.route-photo-marker')).toHaveLength(1);
});

it('says in the card and on the map which photo it is and how far along the route, where nobody described it', async () => {
    const { host, scene } = await preview([
        { ...first, description: 'En bro' },
        { ...first, id: target.id, lon: 10.2 },
        second,
    ]);
    const plain = (text?: string | null) => text?.replace(/\s+/g, ' ');
    const row = () => [...host.querySelectorAll<HTMLImageElement>('.photo-row img')].map(({ alt }) => plain(alt));
    // The second is far off the line, so nothing is said of where it is.
    await vi.waitFor(() => expect(row()).toEqual(['En bro', 'Bilde 2 av 3', 'Bilde 3 av 3: 278 m fra start']));
    scene.state.perDegree = 50_000;
    scene.fire('moveend');
    const names = [...scene.container.querySelectorAll('.route-photo-marker')].map((marker) => plain(marker.ariaLabel));
    expect(names).toEqual(['En bro', 'Bilde 3 av 3: 278 m fra start']);
});
