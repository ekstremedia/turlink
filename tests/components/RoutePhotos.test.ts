// Synthetic devices, photos and routes. Exercise both public visitors and a signed-in gallery with real request handling.
import { defineComponent, h, ref, type Component, type Ref } from 'vue';
import { dismissDialog } from './dialog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import { createAccountApi } from '../../resources/js/record/api';
import type { Photo, PhotoMarker } from '../../resources/js/route-photos/client';
import PhotoButton from '../../resources/js/route-photos/PhotoButton.vue';
import RoutePhotos from '../../resources/js/route-photos/RoutePhotos.vue';
import { PhotoError, positioner } from '../../resources/js/route-photos/prepare';
import { mountPage, nextTick, unmountPages } from './mount';

const account = vi.hoisted(() => vi.fn());
const check = vi.hoisted(() => vi.fn());
const prepare = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));
vi.mock('../../resources/js/route-library/account', () => ({ libraryAccount: account }));
vi.mock('../../resources/js/route-photos/PhotoMap.vue', () => ({
    default: defineComponent({
        emits: ['pick'],
        setup(_, { emit }) {
            const pick = (lon: number) => emit('pick', { lon, lat: 60.0001 });
            return () => [
                h('button', { class: 'hit', onClick: () => pick(10.002) }),
                h('button', { class: 'miss', onClick: () => pick(11) }),
            ];
        },
    }),
}));
vi.mock('../../resources/js/route-photos/prepare', async (original) => ({
    ...(await original<typeof import('../../resources/js/route-photos/prepare')>()),
    prepare,
    positioner: vi.fn(async () => ({
        lengthM: 500,
        nearest: ({ lon }: { lon: number }) =>
            lon > 10.01 ? null : { lon, lat: 60, alongM: Math.round((lon - 10) * 50_000), method: 'gps' },
        at: (alongM: number) => ({ lat: 60, lon: 10 + alongM / 50_000, alongM, method: 'manual' }),
        check,
    })),
}));

const id = 'b08b2282-f4a7-456f-93fb-ae60e15922bc';
const photo = { id: '11223344-1234-5678-9012-123456789abc', method: 'gps', lon: 10.005, lat: 60 };
const other = { id: 'fabc8888-5000-1111-bbbb-000000000000', method: null, lon: null, lat: null };
const spring = { place_kind: 'water', lon: 10.004, lat: 60.002, name: 'Testkilden' };
const fixed = { ...photo, method: 'manual', lon: spring.lon, lat: spring.lat, place_kind: spring.place_kind };
const publicList = `/api/routes/${id}/photos?revision=3`;
const privateList = `/account/route-photos/for/plan/${id}`;
const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });
const send = vi.fn<typeof fetch>();
const current = vi.fn(() => true);
const locate = vi.fn(),
    changed = vi.fn(),
    close = vi.fn();

const revoke = vi.fn();
beforeEach(() => {
    revoke.mockClear();
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
    vi.stubGlobal('fetch', send);
    vi.stubGlobal(
        'URL',
        class extends URL {
            static createObjectURL() {
                return 'blob:preview';
            }
            static revokeObjectURL = revoke;
        },
    );
    send.mockReset();
    close.mockReset();
    locate.mockReset();
    changed.mockReset();
    current.mockReturnValue(true);
    const viewer = { id: 123, current, mismatch: vi.fn(), refused: vi.fn() };
    account.mockResolvedValue({ ...viewer, api: createAccountApi({ fetch: send, viewer, token: () => null }) });
    check.mockReset().mockResolvedValue(undefined);
    prepare.mockReset().mockResolvedValue({
        blob: new Blob(['upright pixels'], { type: 'image/jpeg' }),
        gps: { lat: 60.0001, lon: 10.005, altitude: 33 },
        place: { ...photo, alongM: 250 },
        nearest: () => null,
        check,
    });
});
afterEach(() => vi.unstubAllGlobals());

async function mount(
    kind: 'route' | 'plan' | 'trip' = 'route',
    initialIds?: string[],
    { place, reviews, decided = ref(0) }: { place?: PhotoMarker; reviews?: Photo[]; decided?: Ref<number> } = {},
) {
    const props = {
        route: {
            lines: [
                [
                    [10, 60],
                    [10.01, 60],
                ],
            ],
        },
        target: { id, kind, revision: 3, place },
        initialIds,
        reviews,
        onClose: close,
        onLocate: locate,
        onChanged: changed,
        canLocate: !place,
    };
    const panel = mountPage({ render: () => h(RoutePhotos as Component, { ...props, decided: decided.value }) });
    await vi.waitFor(() => expect(panel.querySelector('[aria-busy="false"]')).toBeTruthy());
    return panel;
}
async function click(panel: HTMLElement, selector: string) {
    const button = panel.querySelector<HTMLButtonElement>(selector);
    expect(button).toBeTruthy();
    button!.click();
    await nextTick();
}
/** The button under the photo with the text `community.photos.{key}`. */
const action = (panel: HTMLElement, key: string) =>
    [...panel.querySelectorAll<HTMLButtonElement>('.photo-actions button')].find(
        (button) => button.textContent?.trim() === (nb as Record<string, string>)['community.photos.' + key],
    );
function write(panel: HTMLElement, text: string) {
    const field = panel.querySelector<HTMLInputElement>('[data-testid=photo-description]')!;
    field.value = text;
    field.dispatchEvent(new Event('input'));
}
async function pick(panel: HTMLElement, count = 1) {
    const input = panel.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', {
        configurable: true,
        value: Array.from(
            { length: count },
            (_, i) => new File(['unclean input'], `camera-${i}.jpg`, { type: 'image/jpeg' }),
        ),
    });
    input.dispatchEvent(new Event('change'));
    await nextTick();
}

describe('route photo gallery', () => {
    it('shows guests public thumbnails only, with one pin and one full photo on demand', async () => {
        account.mockResolvedValue(null);
        send.mockResolvedValueOnce(answer({ photos: [photo, other] }));
        const panel = await mount();
        expect(send).toHaveBeenCalledExactlyOnceWith(
            publicList,
            expect.objectContaining({ credentials: 'omit', cache: 'no-store' }),
        );
        expect(panel.querySelectorAll('img[loading=lazy]')).toHaveLength(2);
        expect(panel.querySelector('img')?.getAttribute('src')).toBe(`/api/routes/photos/${photo.id}/thumbnail`);
        expect(panel.querySelector('input[type=file]')).toBeNull();
        await click(panel, '.photo-grid button');
        expect(panel.querySelector('.photo-large')?.getAttribute('src')).toBe(`/api/routes/photos/${photo.id}/image`);
        expect(panel.querySelector('.photo-actions .square')).toBeNull();
        await vi.waitFor(() => expect(panel.querySelectorAll('.photo-spot > svg circle')).toHaveLength(1));
        expect(document.activeElement).toBe(panel.querySelector('.photo-nav strong'));
        const original = panel.querySelector('.photo-large');
        await click(panel, '.photo-zoom');
        expect(panel.querySelector('.photo-spot')).toBeNull();
        expect(panel.querySelector('.photo-large')).toBe(original);
        panel
            .querySelector('.photo-zoom')!
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await nextTick();
        expect(panel.querySelector('.photo-spot')).toBeTruthy();
        expect(close).not.toHaveBeenCalled();
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await nextTick();
        expect(panel.querySelector('.photo-large')?.getAttribute('src')).toBe(`/api/routes/photos/${other.id}/image`);
        expect(panel.querySelector('.photo-spot > svg circle')).toBeNull();
        await click(panel, '.photo-actions button');
        await nextTick();
        expect(document.activeElement).toBe(panel.querySelector('.photo-grid button:nth-child(2)'));
        await click(panel, '.photo-grid button');
        await click(panel, '.photo-spot button');
        expect(locate).toHaveBeenCalledWith({
            lon: 10.005,
            lat: 60,
            id: photo.id,
            thumbnail: `/api/routes/photos/${photo.id}/thumbnail`,
        });
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    });

    it('opens a map group in order and keeps owner controls and image addresses with the right photo', async () => {
        const extra = { ...photo, id: '85280000-1234-5678-9012-123456789abc' };
        send.mockResolvedValueOnce(answer({ photos: [extra, photo, other] })).mockResolvedValueOnce(
            answer({ photos: [photo] }),
        );
        const panel = await mount('route', ['missing', other.id, other.id, photo.id]);
        const large = () => panel.querySelector('.photo-large')?.getAttribute('src');
        expect(large()).toBe(`/api/routes/photos/${other.id}/image`);
        expect(panel.querySelector('.photo-actions .square')).toBeNull();
        expect(document.activeElement).toBe(panel.querySelector('.photo-nav strong'));
        expect(panel.querySelectorAll('.photo-grid button')).toHaveLength(3);
        await click(panel, '.photo-nav button:last-child');
        expect(large()).toBe(`/account/route-photos/${photo.id}/image`);
        expect(panel.querySelector('.photo-actions .square')).toBeTruthy();
        await click(panel, '.photo-nav button:last-child');
        expect(large()).toBe(`/api/routes/photos/${extra.id}/image`);
        expect(panel.querySelector('.photo-actions .square')).toBeNull();
        await click(panel, '.photo-nav button:first-child');
        await click(panel, '.photo-spot button');
        expect(locate).toHaveBeenCalledExactlyOnceWith({
            lon: photo.lon,
            lat: photo.lat,
            id: photo.id,
            thumbnail: `/account/route-photos/${photo.id}/thumbnail`,
        });
        expect(changed).not.toHaveBeenCalled();
    });

    it('leaves the grid open when the selected map photos are no longer available', async () => {
        account.mockResolvedValue(null);
        send.mockResolvedValueOnce(answer({ photos: [photo] }));
        const panel = await mount('route', [other.id]);
        expect(panel.querySelector('.photo-large')).toBeNull();
        expect(panel.querySelector('.photo-grid img')?.getAttribute('src')).toBe(
            `/api/routes/photos/${photo.id}/thumbnail`,
        );
    });

    it('requires explicit publication and sends the camera GPS separately from the chosen pin and JPEG', async () => {
        send.mockResolvedValueOnce(answer({ photos: [other] }))
            .mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer(photo, 201));
        const panel = await mount('route', [other.id]);
        await click(panel, '.photo-actions button');
        expect(panel.textContent).toContain(nb['community.photos.details']);
        await pick(panel);
        expect(changed).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => expect(panel.querySelector('.photo-large')?.getAttribute('src')).toBe('blob:preview'));
        expect(prepare).toHaveBeenCalledOnce();
        expect(panel.textContent).toContain(nb['community.photos.confirm_note']);
        expect(document.activeElement).toBe(panel.querySelector('.photo-nav strong'));
        expect(panel.querySelector('.photo-actions .primary')?.textContent).toContain(nb['community.photos.publish']);
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(changed).toHaveBeenCalledExactlyOnceWith([photo]);
        const [url, request] = send.mock.calls[2]!;
        expect(url).toBe(`/account/route-photos/for/route/${id}`);
        expect(request).toMatchObject({ method: 'POST', cache: 'no-store', headers: { 'X-Expected-Account': '123' } });
        expect(JSON.parse(request!.body as string)).toEqual({
            revision: '3',
            public: true,
            locale: 'nb',
            image: btoa('upright pixels'),
            gps: { lat: 60.0001, lon: 10.005, altitude: 33 },
            lon: photo.lon,
            lat: photo.lat,
            method: 'gps',
        });
        expect(check).toHaveBeenCalledOnce();
    });

    it('shows only photos at the same place and keeps its pin fixed even for the owner', async () => {
        send.mockResolvedValueOnce(
            answer({ photos: [{ ...fixed, id: other.id, place_kind: 'view' }, { ...fixed, id, lon: 10.006 }, fixed] }),
        ).mockResolvedValueOnce(answer({ photos: [fixed] }));
        const panel = await mount('route', [fixed.id], { place: spring });
        expect(panel.querySelectorAll('.photo-grid button')).toHaveLength(1);
        expect(panel.querySelector('.photo-place-name')?.textContent).toContain(spring.name);
        expect(panel.querySelector('.photo-large')?.getAttribute('src')).toBe(
            `/account/route-photos/${fixed.id}/image`,
        );
        expect(panel.querySelector('.photo-actions .square')).toBeTruthy();
        expect(panel.querySelector('.photo-spot button')).toBeNull();
        // Its words can be changed, and only they are sent: the pin is the place's own.
        await vi.waitFor(() => expect(action(panel, 'change')).toBeTruthy());
        action(panel, 'change')!.click();
        await nextTick();
        expect(panel.querySelector('input[type=range], .photo-expand')).toBeNull();
        write(panel, 'En kilde under en bjørk');
        send.mockResolvedValueOnce(answer({ ...fixed, review: 'pending', description: 'En kilde under en bjørk' }));
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
        expect(check).not.toHaveBeenCalled();
        expect(JSON.parse(send.mock.calls[2]![1]!.body as string)).toEqual({ description: 'En kilde under en bjørk' });
    });

    it('checks and publishes the exact place even when it is off the line and the camera suggests another pin', async () => {
        send.mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer(fixed, 201));
        const panel = await mount('route', [], { place: spring });
        await pick(panel);
        await vi.waitFor(() => expect(panel.querySelector('.photo-place-name')?.textContent).toContain(spring.name));
        const pin = { lon: spring.lon, lat: spring.lat, method: 'manual' };
        expect(check).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(pin));
        expect(panel.querySelector('.photo-spot p')?.textContent).toBe('');
        expect(panel.querySelector('input[type=range], .photo-expand, .photo-clear')).toBeNull();
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith([fixed]));
        expect(check).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenLastCalledWith(expect.objectContaining(pin));
        expect(JSON.parse(send.mock.calls[2]![1]!.body as string)).toMatchObject({
            ...pin,
            place_kind: spring.place_kind,
            gps: { lat: 60.0001, lon: 10.005 },
        });
    });

    it('discards the preview if the fixed place is in a hidden zone', async () => {
        send.mockResolvedValueOnce(answer({ photos: [] })).mockResolvedValueOnce(answer({ photos: [] }));
        check.mockRejectedValueOnce(new PhotoError('zone'));
        const panel = await mount('route', [], { place: spring });
        await pick(panel);
        await vi.waitFor(() =>
            expect(panel.querySelector('[role=alert]')?.textContent).toBe(nb['community.photos.zone']),
        );
        expect(panel.querySelector('.photo-large')).toBeNull();
        expect(send).toHaveBeenCalledTimes(2);
        expect(changed).not.toHaveBeenCalled();
    });

    it('keeps a snapped pin on a miss, restores the original on Escape and saves only a confirmed move', async () => {
        send.mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer({ ...photo, lon: 10.002, method: 'manual' }, 201));
        const panel = await mount();
        await pick(panel);
        await vi.waitFor(() => expect(panel.querySelector('.photo-expand')).toBeTruthy());
        const slider = () => panel.querySelector<HTMLInputElement>('input[type=range]')!;
        await click(panel, '.photo-expand');
        expect(slider().value).toBe('250');
        await click(panel, '.hit');
        expect(slider().value).toBe('100');
        slider().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await nextTick();
        expect(document.activeElement).toBe(panel.querySelector('.photo-expand'));
        expect(close).not.toHaveBeenCalled();
        await click(panel, '.photo-expand');
        expect(slider().value).toBe('250');
        await click(panel, '.hit');
        await click(panel, '.miss');
        expect(slider().value).toBe('100');
        await click(panel, '.photo-actions .primary');
        expect(send).toHaveBeenCalledTimes(2);
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(JSON.parse(send.mock.calls[2]![1]!.body as string)).toMatchObject({
            lon: 10.002,
            lat: 60,
            method: 'manual',
        });
    });

    it('requires the full review image and refreshes a stale decision without reporting an approval', async () => {
        const words = 'En bro over elva';
        const pending: Photo = {
            ...photo,
            method: 'manual',
            review: 'pending',
            forReview: true,
            description: words,
        };
        send.mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer({}, 409));
        const panel = await mount('route', [pending.id], { reviews: [pending] });
        // Whoever approves the photo has read what it is said to show, and sends back just that.
        expect(panel.textContent).toContain(words);
        const approve = panel.querySelector<HTMLButtonElement>('.photo-approval .primary')!;
        const image = () => panel.querySelector<HTMLImageElement>('.photo-large')!;
        expect(image().getAttribute('src')).toBe(`/admin/reviews/photos/${pending.id}`);
        expect(approve.disabled).toBe(true);
        image().dispatchEvent(new Event('error'));
        await nextTick();
        expect(approve.disabled).toBe(true);
        await click(panel, '.photo-error button');
        image().dispatchEvent(new Event('load'));
        await nextTick();
        expect(approve.disabled).toBe(false);
        approve.click();
        await vi.dynamicImportSettled();
        await vi.waitFor(() =>
            expect(panel.querySelector('[role=alert]')?.textContent).toBe(nb['community.photos.stale']),
        );
        expect(send.mock.calls[2]![0]).toBe('/admin/reviews/photos');
        expect(JSON.parse(send.mock.calls[2]![1]!.body as string)).toEqual({
            id: pending.id,
            action: 'approve',
            description: words,
        });
        expect(changed).toHaveBeenCalledExactlyOnceWith();
        expect(close).not.toHaveBeenCalled();
    });

    it('lets only the uploader reposition a photo and delete it once, without duplicating the public copy', async () => {
        send.mockResolvedValueOnce(answer({ photos: [other, photo] }))
            .mockResolvedValueOnce(answer({ photos: [photo] }))
            .mockResolvedValueOnce(answer({ ...photo, method: 'manual', lon: 10.002 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const panel = await mount();
        expect(panel.querySelectorAll('.photo-grid button')).toHaveLength(2);
        await click(panel, '.photo-grid button');
        await vi.waitFor(() => expect(panel.querySelectorAll('.photo-actions .outline')).toHaveLength(2));
        await click(panel, '.photo-actions button:nth-child(2)');
        const slider = panel.querySelector<HTMLInputElement>('[type=range]')!;
        expect(document.activeElement?.textContent?.trim()).toBe(nb['community.photos.change']);
        slider.value = '100';
        slider.dispatchEvent(new Event('input'));
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(panel.querySelector('.photo-actions .square')).toBeTruthy());
        const [url, update] = send.mock.calls[2]!;
        expect(url).toBe(`/account/route-photos/${photo.id}`);
        expect(update!.method).toBe('PUT');
        expect(JSON.parse(update!.body as string)).toEqual({ lon: 10.002, lat: 60, method: 'manual' });
        expect(changed).toHaveBeenCalledOnce();
        await click(panel, '.photo-actions .square');
        expect(send).toHaveBeenCalledTimes(3);
        await click(panel, '.photo-actions .danger');
        await vi.waitFor(() => expect(panel.querySelectorAll('.photo-grid button')).toHaveLength(1));
        // The question and its button are gone with the photo.
        expect(document.activeElement).toBe(panel.querySelector('.photo-grid button'));
        expect(send.mock.calls[3]?.[1]?.method).toBe('DELETE');
        expect(changed).toHaveBeenCalledTimes(2);
        await click(panel, '.photo-grid button');
        expect(panel.querySelector('.photo-actions .square')).toBeNull();
    });

    it('keeps private albums private, continues after a bad file, and closes after a change of account', async () => {
        send.mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer(photo, 201))
            .mockResolvedValueOnce(answer(other, 201));
        prepare.mockRejectedValueOnce(new PhotoError('invalid'));
        const panel = await mount('plan');
        await pick(panel, 3);
        await vi.waitFor(() => expect(panel.querySelectorAll('.photo-grid img')).toHaveLength(2));
        expect(document.activeElement).toBe(panel.querySelector('.photo-grid button'));
        const said = [...panel.querySelectorAll('[role=status]')].map((region) => region.textContent!.trim());
        expect(said).toContain('Bilder lagt til: 2. Hoppet over 1.');
        expect(changed).toHaveBeenCalledOnce();
        expect(send.mock.calls.map(([url]) => url)).toEqual([privateList, privateList, privateList]);
        expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).not.toHaveProperty('public');
        expect(panel.querySelector('img')?.getAttribute('src')).toBe(`/account/route-photos/${other.id}/thumbnail`);
        expect(panel.querySelector('[role=alert]')).toBeTruthy();
        current.mockReturnValue(false);
        window.dispatchEvent(new Event('storage'));
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(panel.querySelector('img')).toBeNull();
    });

    it('rechecks zones before a CSRF retry and never resends a newly hidden photo', async () => {
        send.mockResolvedValueOnce(answer({ photos: [] }))
            .mockResolvedValueOnce(answer({}, 403, { 'X-CSRF-Error': 'token-mismatch' }))
            .mockResolvedValueOnce(answer({ user: { id: 123 } }));
        check.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new PhotoError('zone'));
        const panel = await mount('plan');
        await pick(panel);
        await vi.waitFor(() => expect(panel.querySelector('[role=alert]')).toBeTruthy());
        expect(send.mock.calls.map(([url]) => url)).toEqual([privateList, privateList, '/account/me']);
        expect(check).toHaveBeenCalledTimes(2);
        expect(panel.querySelector('img')).toBeNull();
        expect(panel.querySelector('[role=alert]')?.textContent).toBe(nb['community.photos.zone']);
        expect(changed).not.toHaveBeenCalled();
    });

    it('rejects unsafe image references and refuses an oversized selection before decoding', async () => {
        send.mockResolvedValueOnce(answer({ photos: [{ ...photo, id: '../../other' }] })).mockResolvedValueOnce(
            answer({ photos: [] }),
        );
        const panel = await mount('trip');
        expect(panel.querySelector('[role=alert]')).toBeTruthy();
        expect(panel.querySelector('img')).toBeNull();
        await click(panel, '.photo-actions button');
        await vi.waitFor(() => expect(panel.querySelector('[type=file]')).toBeTruthy());
        await pick(panel, 31);
        expect(panel.querySelector('[role=alert]')).toBeTruthy();
        expect(prepare).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(2);
    });
});

it('shows a decision in an open gallery, on the photo that is looked at', async () => {
    let rows: object[] = [{ ...photo, review: 'pending' }];
    send.mockImplementation(async (url) => answer({ photos: url === publicList ? [] : rows }));
    const decided = ref(0);
    const panel = await mount('route', [photo.id], { decided });
    const status = () => panel.querySelector('strong.photo-status')?.textContent?.trim();
    await vi.waitFor(() => expect(status()).toBe(nb['photos.pending']));
    rows = [{ ...photo, review: 'rejected' }];
    decided.value++;
    await vi.waitFor(() => expect(status()).toBe(nb['photos.rejected']));
    // A photo that is about to be deleted keeps its question.
    rows = [];
    await click(panel, '.photo-actions .square');
    const asked = send.mock.calls.length;
    decided.value++;
    await nextTick();
    expect(send).toHaveBeenCalledTimes(asked);
});

async function gallery(kind: 'route' | 'plan' = 'route', carousel = false) {
    if (carousel)
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe() {}
                disconnect() {}
            },
        );
    const panel = mountPage(PhotoButton, {
        target: { id, kind, revision: 3 },
        editing: carousel,
        preview: carousel ? async () => true : undefined,
        route: () => ({
            lines: [
                [
                    [10, 60],
                    [10.01, 60],
                ],
            ],
        }),
    });
    async function open(index = 1) {
        const button = carousel ? `.photo-row button:nth-child(${index})` : '[data-testid=open-route-photos]';
        await vi.waitFor(() => expect(panel.querySelector(button)).toBeTruthy());
        await click(panel, button);
        await vi.waitFor(() => expect(panel.querySelector('[aria-busy="false"]')).toBeTruthy());
    }
    async function reopen(way: 'close' | 'escape' | 'backdrop' = 'close', index = 1) {
        dismissDialog(panel.querySelector('dialog')!, way);
        await vi.waitFor(() => expect(panel.querySelector('dialog')).toBeNull());
        await open(index);
    }
    await open();
    return { panel, open, reopen };
}

it.each(['close', 'escape', 'backdrop'] as const)(
    'keeps the picture and its position after %s and drops it on Back or successful publication',
    async (way) => {
        send.mockImplementation(async () => answer({ photos: [] }));
        const { panel, open, reopen } = await gallery();
        const image = () => panel.querySelector('.photo-large');
        await pick(panel);
        await vi.waitFor(() => expect(panel.querySelector('.photo-expand')).toBeTruthy());
        await click(panel, '.photo-expand');
        await click(panel, '.hit');
        await click(panel, '.photo-actions .primary');
        await reopen(way);
        expect(image()?.getAttribute('src')).toBe('blob:preview');
        expect(panel.querySelector<HTMLInputElement>('input[type=range]')?.value).toBe('100');
        await click(panel, '.photo-actions .outline');
        expect(image()).toBeNull();
        expect(revoke).toHaveBeenCalledWith('blob:preview');
        await reopen();
        expect(image()).toBeNull();
        await pick(panel);
        await vi.waitFor(() => expect(image()).toBeTruthy());
        send.mockResolvedValueOnce(answer(photo, 201));
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(panel.querySelector('dialog')).toBeNull());
        await open();
        expect(image()).toBeNull();
    },
);

it('retries only the pictures the server has not yet accepted, releasing their addresses on page exit', async () => {
    send.mockImplementation(async () => answer({ photos: [] }));
    const { panel, reopen } = await gallery();
    await pick(panel, 2);
    await vi.waitFor(() => expect(panel.querySelector('.photo-expand')).toBeTruthy());
    await click(panel, '.photo-nav button:last-child');
    write(panel, 'Et vann');
    send.mockResolvedValueOnce(answer(photo, 201)).mockResolvedValueOnce(answer({}, 503));
    await click(panel, '.photo-actions .primary');
    await vi.waitFor(() => expect(panel.querySelector('[role=alert]')).toBeTruthy());
    expect(panel.querySelector('.photo-large')?.getAttribute('alt')).toBe('Et vann');
    await reopen();
    expect(panel.querySelector('.photo-large')?.getAttribute('alt')).toBe('Et vann');
    expect(panel.querySelector('.photo-nav button')).toBeNull();
    const released = revoke.mock.calls.length;
    unmountPages();
    expect(revoke).toHaveBeenCalledTimes(released + 1);
});

it('does not transfer a closed selection to another signed-in session', async () => {
    send.mockImplementation(async () => answer({ photos: [] }));
    const { panel, open } = await gallery();
    await pick(panel);
    await vi.waitFor(() => expect(panel.querySelector('.photo-large')).toBeTruthy());
    dismissDialog(panel.querySelector('dialog')!, 'escape');
    await vi.waitFor(() => expect(panel.querySelector('dialog')).toBeNull());
    window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account' }));
    await open();
    expect(panel.querySelector('.photo-large')).toBeNull();
    expect(panel.querySelector('input[type=file]')).toBeTruthy();
});

it('keeps a refused private upload for an explicit retry through reopening', async () => {
    send.mockImplementation(async () => answer({ photos: [] }));
    const { panel, reopen } = await gallery('plan');
    send.mockResolvedValueOnce(answer({}, 503));
    await pick(panel);
    await vi.waitFor(() => expect(panel.querySelector('[role=alert]')).toBeTruthy());
    await reopen();
    expect(panel.querySelector('.photo-actions .primary')?.textContent).toBe(nb['community.photos.retry']);
    send.mockResolvedValueOnce(answer(photo, 201));
    await click(panel, '.photo-actions .primary');
    await vi.waitFor(() => expect(panel.querySelector('.photo-large')).toBeTruthy());
    await reopen();
    expect(panel.querySelector('input[type=file]')).toBeTruthy();
    expect(send.mock.calls.filter(([, request]) => request?.method === 'POST')).toHaveLength(2);
});

async function movePin(panel: HTMLElement, metres: string) {
    await vi.waitFor(() => expect(panel.querySelectorAll('.photo-actions .outline')).toHaveLength(2));
    await click(panel, '.photo-actions button:nth-child(2)');
    const slider = panel.querySelector<HTMLInputElement>('[type=range]')!;
    slider.value = metres;
    slider.dispatchEvent(new Event('input'));
    await nextTick();
}

it('keeps independent edits when the carousel opens a different photo on the same route', async () => {
    send.mockImplementation(async () => answer({ photos: [photo, { ...photo, id: other.id }] }));
    const { panel, reopen } = await gallery('route', true);
    const slider = () => panel.querySelector<HTMLInputElement>('[type=range]');
    await movePin(panel, '100');
    await reopen('escape', 2);
    expect(slider()).toBeNull();
    await movePin(panel, '300');
    await reopen('close', 1);
    expect(slider()?.value).toBe('100');
    await click(panel, '.photo-actions .outline');
    await reopen('backdrop', 2);
    expect(slider()?.value).toBe('300');
    await reopen('close', 1);
    expect(slider()).toBeNull();
});

it('keeps the last edit if the placement calculator fails on reopening', async () => {
    send.mockImplementation(async () => answer({ photos: [photo] }));
    const { panel, reopen } = await gallery('plan');
    await click(panel, '.photo-grid button');
    await movePin(panel, '100');
    vi.mocked(positioner).mockRejectedValueOnce(new Error('Unavailable'));
    await reopen();
    expect(panel.querySelector('[role=alert]')).toBeTruthy();
    await reopen();
    expect(panel.querySelector<HTMLInputElement>('[type=range]')?.value).toBe('100');
});

it('does not consume a saved pin if the gallery closes while placement is loading', async () => {
    send.mockImplementation(async () => answer({ photos: [photo] }));
    const { panel, open } = await gallery('plan');
    await click(panel, '.photo-grid button');
    await movePin(panel, '100');
    async function dismiss() {
        dismissDialog(panel.querySelector('dialog')!, 'escape');
        await vi.waitFor(() => expect(panel.querySelector('dialog')).toBeNull());
    }
    await dismiss();
    const loading = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.mocked(positioner).mockImplementationOnce(async (route) => {
        started.resolve();
        await loading.promise;
        return positioner(route);
    });
    await click(panel, '[data-testid=open-route-photos]');
    await started.promise;
    await dismiss();
    loading.resolve();
    await open();
    expect(panel.querySelector<HTMLInputElement>('[type=range]')?.value).toBe('100');
});

it('restores a position edit only while the owner still has that same saved pin', async () => {
    let row = photo;
    send.mockImplementation(async () => answer({ photos: [row] }));
    const { panel, reopen } = await gallery('plan');
    await click(panel, '.photo-grid button');
    await movePin(panel, '100');
    const slider = () => panel.querySelector<HTMLInputElement>('[type=range]');
    await reopen();
    expect(slider()?.value).toBe('100');
    row = { ...row, lon: 10.0005 };
    await reopen();
    expect(slider()).toBeNull();
});

const words = { ...photo, description: 'En bro over elva' };
const named = (button: Element) =>
    [...button.querySelectorAll('img, span')].map((part) => part.getAttribute('alt') ?? part.textContent).join(' ');

it('calls each photo by what it shows, or by what is known of it, and leaves the large one out of the button', async () => {
    account.mockResolvedValue(null);
    send.mockResolvedValueOnce(answer({ photos: [words, { ...fixed, id }, { ...other, review: 'pending' }] }));
    const panel = mountPage({
        render: () =>
            h(RoutePhotos as Component, {
                route: { lines: [] },
                target: { id, kind: 'route', revision: 3, places: [spring] },
                title: 'Gravdalsrunden',
            }),
    });
    await vi.waitFor(() => expect(panel.querySelectorAll('.photo-grid button')).toHaveLength(3));
    const buttons = [...panel.querySelectorAll('.photo-grid button')];
    expect(buttons.map(named)).toEqual([
        'En bro over elva',
        'Bilde 2 av 3: Testkilden',
        // A state that is seen is read as well.
        'Bilde 3 av 3 ' + nb['photos.pending'],
    ]);
    expect(buttons.some((button) => button.hasAttribute('aria-label'))).toBe(false);
    await click(panel, '.photo-grid button:nth-child(2)');
    const large = () => panel.querySelector('.photo-large')!;
    await vi.waitFor(() =>
        expect(large().getAttribute('alt')).toBe('Bilde 2 av 3: Testkilden, 200\u00a0m fra start, Gravdalsrunden'),
    );
    expect(large().closest('button')).toBeNull();
    // Whoever moves on hears which photo came, and not only its number.
    const number = panel.querySelector('.photo-nav strong')!;
    expect([number.ariaLive, number.getAttribute('aria-atomic')]).toEqual(['polite', 'true']);
    expect(number.textContent).toBe('Bilde 2 av 3: Testkilden');
    await click(panel, '.photo-nav button:first-child');
    expect(large().getAttribute('alt')).toBe('En bro over elva');
    expect(panel.querySelector('.photo-nav strong')!.textContent).toBe('Bilde 1 av 3: En bro over elva');
    expect(panel.querySelector('.photo-nav strong .sr-only')!.textContent).toBe(': En bro over elva');
});

it('asks what a new photo shows, one at a time, and sends one line of it', async () => {
    send.mockImplementation(async (_, request) =>
        request?.method === 'POST' ? answer(photo, 201) : answer({ photos: [] }),
    );
    const panel = await mount();
    await pick(panel, 2);
    await vi.waitFor(() => expect(panel.querySelector('.photo-nav button')).toBeTruthy());
    const field = () => panel.querySelector<HTMLInputElement>('[data-testid=photo-description]')!;
    const large = () => panel.querySelector('.photo-large')!.getAttribute('alt');
    expect(large()).toBe('Bilde 1 av 2: 250\u00a0m fra start');
    expect(field().labels![0]!.textContent).toBe(nb['community.photos.describe']);
    expect(document.getElementById(field().getAttribute('aria-describedby')!)!.textContent!.trim()).toBe(
        nb['community.photos.describe_why'],
    );
    const next = panel.querySelector<HTMLButtonElement>('.photo-nav button:last-child')!;
    next.focus();
    next.click();
    await nextTick();
    // The last photo is reached, and the arrow that led there still has the focus.
    expect([next.disabled, next.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    next.click();
    write(panel, '  En bro\tover elva ');
    await nextTick();
    expect(large()).toBe('En bro over elva');
    await click(panel, '.photo-nav button:first-child');
    expect(field().value).toBe('');
    await click(panel, '.photo-actions .primary');
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    const bodies = send.mock.calls.slice(2).map(([, request]) => JSON.parse(request!.body as string));
    expect(bodies.map((body) => body.description)).toEqual([undefined, 'En bro over elva']);
});

describe('the words of a photo that is there', () => {
    async function open(row: object, kind: 'route' | 'plan' = 'route') {
        send.mockImplementation(async (url) => answer({ photos: url === publicList ? [] : [row] }));
        const panel = await mount(kind);
        await click(panel, '.photo-grid button');
        await vi.waitFor(() => expect(action(panel, 'change')).toBeTruthy());
        action(panel, 'change')!.click();
        await nextTick();
        send.mockClear();
        return panel;
    }
    const sent = () => send.mock.calls.map(([, request]) => JSON.parse(request!.body as string));

    it('warns before a new text takes a public photo back to the reviewers, and leaves its pin alone', async () => {
        const panel = await open(words);
        const field = panel.querySelector<HTMLInputElement>('[data-testid=photo-description]')!;
        expect(field.value).toBe('En bro over elva');
        expect(field.maxLength).toBe(300);
        expect(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent).toContain(
            nb['community.photos.describe_review'],
        );
        write(panel, 'En ny bro');
        send.mockResolvedValueOnce(answer({ ...words, description: 'En ny bro', review: 'pending' }));
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(panel.querySelector('.photo-large')!.getAttribute('alt')).toBe('En ny bro'));
        expect(sent()).toEqual([{ description: 'En ny bro' }]);
        expect(panel.querySelector('[role=status] .photo-status')!.textContent!.trim()).toBe(nb['photos.pending']);
        expect(document.activeElement).toBe(panel.querySelector('.photo-nav strong'));
    });

    it('sends nothing when nothing is new, and takes the words away with an empty field', async () => {
        const panel = await open(words, 'plan');
        expect(panel.textContent).not.toContain(nb['community.photos.describe_review']);
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(panel.querySelector('.photo-nav')).toBeTruthy());
        expect(send).not.toHaveBeenCalled();
        expect(changed).not.toHaveBeenCalled();
        await click(panel, '.photo-actions button:nth-child(2)');
        write(panel, ' ');
        send.mockResolvedValueOnce(answer(photo));
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
        expect(sent()).toEqual([{ description: null }]);
    });

    it('does not place a photo that has no pin unless the walker does', async () => {
        const panel = await open(other, 'plan');
        expect(panel.querySelector('.photo-large')!.getAttribute('alt')).toBe('Bilde 1 av 1');
        write(panel, 'Et vann');
        send.mockResolvedValueOnce(answer({ ...other, description: 'Et vann' }));
        await click(panel, '.photo-actions .primary');
        await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
        expect(sent()).toEqual([{ description: 'Et vann' }]);
    });

    it('keeps the words and the focus when the change is refused, and the words through reopening', async () => {
        send.mockImplementation(async (url) => answer({ photos: url === publicList ? [] : [words] }));
        const { panel, reopen } = await gallery('plan');
        await click(panel, '.photo-grid button');
        await vi.waitFor(() => expect(action(panel, 'change')).toBeTruthy());
        action(panel, 'change')!.click();
        await vi.waitFor(() => expect(document.activeElement).toBe(panel.querySelector('.photo-step-title')));
        write(panel, 'En ny bro');
        send.mockResolvedValueOnce(answer({}, 503));
        const save = panel.querySelector<HTMLButtonElement>('.photo-actions .primary')!;
        save.focus();
        save.click();
        await vi.waitFor(() => expect(panel.querySelector('[role=alert]')).toBeTruthy());
        await vi.waitFor(() => expect(document.activeElement).toBe(save));
        await reopen();
        expect(panel.querySelector<HTMLInputElement>('[data-testid=photo-description]')!.value).toBe('En ny bro');
    });
});
