// Synthetic devices, photos and routes. Exercise both public visitors and a signed-in gallery with real request handling.
import { h, ref, type Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import { createAccountApi } from '../../resources/js/record/api';
import RoutePhotos from '../../resources/js/route-photos/RoutePhotos.vue';
import { PhotoError } from '../../resources/js/route-photos/prepare';
import { mountPage, nextTick } from './mount';

const account = vi.hoisted(() => vi.fn());
const check = vi.hoisted(() => vi.fn());
const prepare = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));
vi.mock('../../resources/js/route-library/account', () => ({ libraryAccount: account }));
vi.mock('../../resources/js/route-photos/prepare', async (original) => ({
    ...(await original<typeof import('../../resources/js/route-photos/prepare')>()),
    prepare,
    positioner: async () => ({
        lengthM: 500,
        nearest: ({ lon, lat }: { lon: number; lat: number }) => ({ lon, lat, alongM: 250, method: 'gps' }),
        at: (alongM: number) => ({ lat: 60, lon: 10 + alongM / 50_000, alongM, method: 'manual' }),
        check,
    }),
}));

const id = 'b08b2282-f4a7-456f-93fb-ae60e15922bc';
const photo = { id: '11223344-1234-5678-9012-123456789abc', method: 'gps', lon: 10.005, lat: 60 };
const other = { id: 'fabc8888-5000-1111-bbbb-000000000000', method: null, lon: null, lat: null };
const publicList = `/api/routes/${id}/photos?revision=3`;
const privateList = `/account/route-photos/for/plan/${id}`;
const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });
const send = vi.fn<typeof fetch>();
const current = vi.fn(() => true);
const locate = vi.fn(),
    changed = vi.fn(),
    close = vi.fn();

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
    };
    vi.stubGlobal('fetch', send);
    vi.stubGlobal(
        'URL',
        class extends URL {
            static createObjectURL() {
                return 'blob:preview';
            }
            static revokeObjectURL() {}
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
        check,
    });
});
afterEach(() => vi.unstubAllGlobals());

async function mount(kind: 'route' | 'plan' | 'trip' = 'route', initialIds?: string[], decided = ref(0)) {
    const props = {
        route: {
            lines: [
                [
                    [10, 60],
                    [10.01, 60],
                ],
            ],
        },
        target: { id, kind, revision: 3 },
        initialIds,
        onClose: close,
        onLocate: locate,
        onChanged: changed,
        canLocate: true,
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
        await click(panel, '.photo-frame');
        expect(panel.querySelector('.photo-spot')).toBeNull();
        expect(panel.querySelector('.photo-large')).toBe(original);
        panel
            .querySelector('.photo-frame')!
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
        expect(document.activeElement).toBe(slider);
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
    const panel = await mount('route', [photo.id], decided);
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
