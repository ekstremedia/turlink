// A photo that a reviewer approves while its route is open. The map is a fake, and so are the answers.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { markRaw, nextTick, reactive } from 'vue';
import nb from '../../lang/nb.json';
import PhotoCarousel from '../../resources/js/route-photos/PhotoCarousel.vue';
import PhotoButton from '../../resources/js/route-photos/PhotoButton.vue';
import PlacePhotos from '../../resources/js/route-photos/PlacePhotos.vue';
import type { RouteHint } from '../../resources/js/routes/decided';
import { fakeMap } from '../unit/fake-map';
import { mountPage, unmountPages } from './mount';

const id = '00000000-0000-4000-8000-000000000001';
const place = (n: number) => ({ method: 'manual', lon: 10 + n, lat: 60 });
const world = vi.hoisted(() => ({
    open: [] as object[],
    waiting: [] as object[],
    places: [] as object[],
    lost: false,
    known: true,
    reads: 0,
}));
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));
vi.mock('../../resources/js/account', async (original) => ({
    ...(await original<object>()),
    hasAccountHint: () => true,
}));
vi.mock('../../resources/js/route-photos/client', async (original) => ({
    ...(await original<object>()),
    publicPhotos: async () => {
        world.reads++;
        if (world.lost) throw new Error('offline');
        return world.open;
    },
    ownAlbum: async () => ({ photos: world.waiting, places: world.places }),
}));
vi.mock('../../resources/js/route-library/account', () => ({
    libraryAccount: async () => ({ current: () => world.known }),
}));

const a = { id: 'a', ...place(0) };
const b = { id: 'b', ...place(0.2) };
const review = 'pending';
const routeDecided = (detail: RouteHint) => window.dispatchEvent(new CustomEvent('turlink:route', { detail }));

beforeEach(() => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        },
    );
    Object.assign(world, { open: [b], waiting: [{ ...a, review }], places: [], lost: false, known: true, reads: 0 });
});
afterEach(() => {
    unmountPages();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function opened() {
    const scene = fakeMap();
    document.body.append(scene.container);
    const host = mountPage(PhotoButton, {
        target: { kind: 'route', id, revision: '1' },
        preview: async () => true,
        route: () => ({ lines: [] }),
        view: { live: () => ({ map: scene.map }) },
    });
    const markers = () => [...scene.container.querySelectorAll<HTMLElement>('.route-photo-marker')];
    const statuses = () => [...host.querySelectorAll('.photo-status')].map((label) => label.textContent?.trim());
    await vi.waitFor(() => expect(markers()).toHaveLength(2));
    await vi.waitFor(() => expect(statuses()).toEqual([nb['photos.pending']]));
    return { host, markers, statuses };
}

it('goes green in its place, and then looks like the others', async () => {
    const { host, markers, statuses } = await opened();
    const [marker] = markers();
    const pictures = [...host.querySelectorAll('.photo-row img')];
    expect(marker!.classList.contains('awaiting-review')).toBe(true);
    vi.useFakeTimers();
    // The public list has the newest last. What is on show does not change places.
    Object.assign(world, { open: [b, a], waiting: [] });
    routeDecided({ id });
    await vi.waitFor(() => expect(marker!.classList.contains('just-approved')).toBe(true));
    expect(markers()[0]).toBe(marker);
    expect(statuses()).toEqual([nb['photos.approved']]);
    expect([...host.querySelectorAll('.photo-row img')]).toEqual(pictures);
    await vi.advanceTimersByTimeAsync(1600);
    expect(marker!.classList.contains('approval-fades')).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(marker!.className).toBe('route-photo-marker');
    expect(statuses()).toEqual([]);
    expect(markers()[0]).toBe(marker);
});

it('goes away without a word of approval when it is declined', async () => {
    const { markers, statuses } = await opened();
    world.waiting = [];
    routeDecided({ id });
    await vi.waitFor(() => expect(markers()).toHaveLength(1));
    expect(markers()[0]!.className).toBe('route-photo-marker');
    expect(statuses()).toEqual([]);
});

it('reads for its own route, and without a socket only while something is in review', async () => {
    const { markers } = await opened();
    expect(world.reads).toBe(1);
    routeDecided({ id: 'another' });
    routeDecided({ id, polled: true });
    await vi.waitFor(() => expect(world.reads).toBe(2));
    Object.assign(world, { open: [a, b], waiting: [] });
    routeDecided({ id, polled: true });
    await vi.waitFor(() => expect(markers()[0]!.classList.contains('just-approved')).toBe(true));
    routeDecided({ id, polled: true });
    await new Promise((done) => setTimeout(done, 20));
    expect(world.reads).toBe(3);
});

it('keeps what waits while the public list of the old version is refused, and turns it green with the new', async () => {
    const { markers, statuses } = await opened();
    // The approval of a new version makes the old one's list a 409, before the page has the new version.
    Object.assign(world, { open: [b, a], waiting: [], lost: true });
    routeDecided({ id });
    await vi.waitFor(() => expect(world.reads).toBe(2));
    await new Promise((done) => setTimeout(done, 20));
    expect(markers()).toHaveLength(2);
    expect(statuses()).toEqual([nb['photos.pending']]);
    world.lost = false;
    routeDecided({ id });
    await vi.waitFor(() => expect(statuses()).toEqual([nb['photos.approved']]));
});

it('keeps the public photos and no private one when nothing can be read and the account is not known', async () => {
    const { markers, statuses } = await opened();
    Object.assign(world, { lost: true, known: false });
    routeDecided({ id });
    await vi.waitFor(() => expect(markers()).toHaveLength(1));
    expect(statuses()).toEqual([]);
});

it('shows the approval in the dialog of a place too', async () => {
    const water = { place_kind: 'water', name: 'Spring', lon: 10, lat: 60 };
    const album = reactive({
        published: [{ ...a, place_kind: 'water', review }] as object[],
        marks: new Map<string, string>(),
        Carousel: markRaw(PhotoCarousel),
        busy: false,
        failed: false,
        openPlace: vi.fn(),
    });
    const host = mountPage(PlacePhotos, { place: water, album, canAdd: true });
    const label = () => host.querySelector('.photo-status');
    expect(label()?.textContent?.trim()).toBe(nb['photos.pending']);
    Object.assign(album, { published: [{ ...a, place_kind: 'water' }], marks: new Map([['a', 'approved']]) });
    await nextTick();
    expect([label()?.textContent?.trim(), label()?.className]).toEqual([
        nb['photos.approved'],
        'photo-status approved',
    ]);
    album.marks = new Map();
    await nextTick();
    expect(label()).toBeNull();
});
