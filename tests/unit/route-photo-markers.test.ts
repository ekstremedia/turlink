// Map thumbnails use only the position on the route. These synthetic points never leave the fake map.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import { createI18n } from '../../resources/js/i18n';
import { groupsInView, publicPins, showPins, type PhotoPin } from '../../resources/js/route-photos/markers';
import { fakeMap } from './fake-map';

const words = createI18n(() => ({ locale: 'nb', messages: nb }));
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async () => words }));
afterEach(() => {
    document.body.replaceChildren();
});

const localPin = (id: string, offset: number): PhotoPin => ({
    id,
    lon: 10 + offset,
    lat: 60,
    thumbnail: '/thumbnail/' + id,
});

function mapPins(photos: PhotoPin[], selected = false) {
    const scene = fakeMap();
    document.body.append(scene.container);
    const open = vi.fn();
    const remove = showPins(scene.map as never, photos, selected, words, open);
    const markers = () => scene.container.querySelectorAll<HTMLButtonElement>('.route-photo-marker');
    return { scene, open, remove, markers };
}

describe('a selected route’s photo markers', () => {
    it('keeps pending thumbnails on the owner endpoint', () => {
        expect(publicPins([{ id: 'p', review: 'pending', method: 'manual', lat: 60, lon: 10 }])).toEqual([
            {
                id: 'p',
                lat: 60,
                lon: 10,
                thumbnail: '/account/route-photos/p/thumbnail',
                number: 1,
                total: 1,
                pending: true,
            },
        ]);
    });
    it('maps the placed point, keeps unplaced photos off the line and never uses the original GPS', () => {
        const gps = { lon: 10.5, lat: 61 };
        expect(
            publicPins([
                { id: 'a', method: 'manual', lon: 10, lat: 60, gps },
                { id: 'b', method: null, lon: null, lat: null, gps },
            ]),
        ).toEqual([{ id: 'a', lon: 10, lat: 60, thumbnail: '/api/routes/photos/a/thumbnail', number: 1, total: 2 }]);
    });

    it('leaves room around groups and accounts for every visible photo even on a busy phone map', () => {
        const grid = Array.from({ length: 24 }, (_, i) => ({
            id: String(i),
            x: 20 + (i % 4) * 90,
            y: 30 + Math.floor(i / 4) * 95,
        }));
        const groups = groupsInView([...grid, { id: 'outside', x: -1, y: 20 }], 375, 610);
        expect(groups.length).toBeLessThanOrEqual(4);
        expect(groups.flat().sort()).toEqual(grid.map((p) => p.id).sort());
        expect(groupsInView(grid, 900, 700).length).toBeLessThanOrEqual(7);
        expect(groupsInView([], 0, 0)).toEqual([]);
    });

    it('separates nearby photos on zoom, keeps the selection clickable and removes all listeners', () => {
        const { scene, open, remove, markers } = mapPins([localPin('a', 0), localPin('b', 0.05)]);
        expect(markers()).toHaveLength(1);
        const cover = markers()[0]!;
        expect(cover.dataset.count).toBe('2');
        cover.click();
        expect(scene.container.querySelectorAll('.photo-choice')).toHaveLength(2);
        expect(scene.container.querySelector('.photo-step')).toBeNull();
        expect(open).not.toHaveBeenCalled();
        scene.fire('movestart');
        expect(scene.container.querySelector('.route-photo-strip')).toBeNull();
        scene.state.perDegree = 2000;
        scene.fire('moveend');
        expect(markers()).toHaveLength(2);
        markers()[1]!.click();
        expect(open).toHaveBeenCalledWith(['b']);
        remove();
        expect(scene.listening()).toBe(0);
        expect(markers()).toHaveLength(0);
    });

    it('keeps the chosen photo as a cover without hiding the others after zooming', () => {
        const { scene, remove, markers } = mapPins([localPin('a', 0), localPin('b', 0.05)], true);
        const cover = markers()[0]!.querySelector('img');
        expect(markers()[0]!.dataset.count).toBe('2');
        scene.state.perDegree = 2000;
        scene.fire('moveend');
        expect(markers()).toHaveLength(2);
        expect(markers()[0]!.querySelector('img')).toBe(cover);
        expect(markers()[0]!.classList.contains('is-selected')).toBe(true);
        expect(markers()[1]!.classList.contains('is-selected')).toBe(false);
        remove();
    });

    it('turns an approved photo green and then white on the same marker, also in a group and on a new zoom', () => {
        const waiting = { ...localPin('a', 0), thumbnail: '/private/a', pending: true };
        const { scene, remove, markers } = mapPins([waiting, localPin('b', 5)]);
        const [marker] = markers();
        const cover = marker!.querySelector('img')!;
        const looks = () =>
            ['awaiting-review', 'just-approved', 'approval-fades'].filter((name) =>
                markers()[0]!.classList.contains(name),
            );
        expect([looks(), marker!.title]).toEqual([['awaiting-review'], nb['photos.pending']]);
        const show = (mark?: 'approved' | 'fading') =>
            remove.update([{ ...localPin('a', 0), ...(mark && { mark }) }, localPin('b', 5)]);
        show('approved');
        expect(markers()[0]).toBe(marker);
        expect(marker!.querySelector('img')).toBe(cover);
        expect(cover.getAttribute('src')).toBe('/thumbnail/a');
        expect([looks(), marker!.title]).toEqual([['just-approved'], nb['photos.approved']]);
        expect(marker!.ariaLabel).toBe(`${nb['photos.button']} · ${nb['photos.approved']}`);
        scene.fire('moveend');
        expect(looks()).toEqual(['just-approved']);
        show('fading');
        expect([looks(), marker!.title]).toEqual([['approval-fades'], '']);
        show();
        expect([looks(), marker!.ariaLabel]).toEqual([[], nb['photos.button']]);

        // One that is approved in a group shows, and the group then waits for the other.
        remove.update([
            { ...localPin('a', 0), mark: 'approved' },
            { ...localPin('c', 0.05), pending: true },
        ]);
        expect([markers().length, looks()]).toEqual([1, ['just-approved']]);
        remove.update([localPin('a', 0), { ...localPin('c', 0.05), pending: true }]);
        expect(looks()).toEqual(['awaiting-review']);
        remove();
        expect(scene.listening()).toBe(0);
    });

    it('changes the photos of an open group without closing it', () => {
        const waiting = (id: string) => ({ ...localPin(id, 0), pending: true });
        const { scene, remove, markers } = mapPins([waiting('a'), waiting('b')]);
        markers()[0]!.click();
        const choices = [...scene.container.querySelectorAll('.photo-choice')];
        remove.update([{ ...localPin('a', 0), mark: 'approved' }, waiting('b')]);
        expect([...scene.container.querySelectorAll('.photo-choice')]).toEqual(choices);
        expect(choices.map((choice) => choice.className)).toEqual([
            'photo-choice just-approved',
            'photo-choice awaiting-review',
        ]);
        remove();
    });

    it('retries a failed cover once and clears the placeholder on load', () => {
        vi.useFakeTimers();
        const { markers, remove } = mapPins([localPin('a', 0)]);
        try {
            const img = markers()[0]!.querySelector('img')!;
            const retry = vi.spyOn(img, 'src', 'set');
            img.dispatchEvent(new Event('error'));
            vi.advanceTimersByTime(500);
            expect(retry).toHaveBeenCalledWith('/thumbnail/a');
            img.dispatchEvent(new Event('error'));
            vi.advanceTimersByTime(500);
            expect(retry).toHaveBeenCalledTimes(1);
            expect(img.classList.contains('missing')).toBe(true);
            img.dispatchEvent(new Event('load'));
            expect(img.classList.contains('missing')).toBe(false);
        } finally {
            remove();
            vi.useRealTimers();
        }
    });

    it('adds the first photo directly and removes the open group when the album empties', () => {
        const { scene, open, remove, markers } = mapPins([]);
        expect(markers()).toHaveLength(0);
        const a = localPin('a', 0);
        remove.update([a]);
        const single = markers()[0]!;
        expect(single.getAttribute('aria-haspopup')).toBe('dialog');
        single.click();
        expect(open).toHaveBeenCalledExactlyOnceWith(['a']);
        remove.update([a, localPin('b', 0)]);
        markers()[0]!.click();
        expect(scene.container.querySelectorAll('.photo-choice')).toHaveLength(2);
        remove.update([]);
        expect(scene.container.querySelector('.route-photo-strip, .photo-anchor')).toBeNull();
        expect(open).toHaveBeenCalledOnce();
        remove();
    });

    it('opens a group on mouse hover without stealing focus or interrupting a drag', () => {
        const { remove, markers } = mapPins([localPin('a', 0), localPin('b', 0)]);
        const cover = markers()[0]!;
        const pointer = (type: string, pointerType: string, buttons = 0) =>
            cover.parentElement!.dispatchEvent(new PointerEvent(type, { pointerType, buttons }));
        pointer('pointerenter', 'touch');
        pointer('pointerenter', 'mouse', 1);
        expect(cover.ariaExpanded).toBe('false');
        const before = document.activeElement;
        pointer('pointerenter', 'mouse');
        expect(cover.ariaExpanded).toBe('true');
        expect(document.activeElement).toBe(before);
        pointer('pointerleave', 'mouse');
        expect(cover.ariaExpanded).toBe('false');
        remove();
    });

    const press = (key: string) =>
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, cancelable: true }));

    it('pages both ways by keyboard and opens the focused photo first without passing keys to the map', async () => {
        const { scene, open, remove, markers } = mapPins(['a', 'b', 'c', 'd'].map((id) => localPin(id, 0)));
        const cover = markers()[0]!;
        const pan = vi.fn();
        scene.container.addEventListener('keydown', pan);
        cover.click();
        await vi.waitFor(() =>
            expect(document.activeElement?.ariaLabel).toBe(words.t('community.photos.photo', { number: 1, total: 4 })),
        );
        const focused = () => document.activeElement?.querySelector('img')?.getAttribute('src');
        for (let i = 0; i < 4; i++) press('ArrowRight');
        expect(focused()).toBe('/thumbnail/d');
        expect(document.activeElement?.ariaLabel).toBe(words.t('community.photos.photo', { number: 4, total: 4 }));
        for (let i = 0; i < 4; i++) press('ArrowLeft');
        expect(focused()).toBe('/thumbnail/a');
        press('ArrowRight');
        expect(pan).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        (document.activeElement as HTMLButtonElement).click();
        expect(open).toHaveBeenCalledExactlyOnceWith(['b', 'a', 'c', 'd']);
        expect(document.activeElement).toBe(cover);
        expect(cover.ariaExpanded).toBe('false');
        remove();
    });

    it('keeps the focus on an arrow at its end, and on the photo when the map groups it anew', async () => {
        const photos = ['a', 'b', 'c', 'd'].map((id, i) => localPin(id, i * 0.01));
        const { scene, remove, markers } = mapPins([{ ...photos[0]!, description: 'En bro' }, ...photos.slice(1)]);
        markers()[0]!.click();
        const choice = () => scene.container.querySelector('.photo-choice')!;
        await vi.waitFor(() => expect(choice().ariaLabel).toBe('En bro'));
        const [previous, next] = scene.container.querySelectorAll<HTMLButtonElement>('.photo-step');
        expect([previous!.ariaDisabled, next!.ariaDisabled]).toEqual(['true', 'false']);
        next!.focus();
        next!.click();
        next!.click();
        expect([previous!.ariaDisabled, next!.ariaDisabled]).toEqual(['false', 'true']);
        expect(document.activeElement).toBe(next);
        expect(choice().ariaLabel).toBe(words.t('community.photos.photo', { number: 2, total: 4 }));
        scene.fire('movestart');
        expect(document.activeElement).toBe(markers()[0]);
        scene.state.perDegree = 20_000;
        scene.fire('moveend');
        expect(markers().length).toBeGreaterThan(1);
        expect(document.activeElement).toBe(markers()[0]);
        expect(markers()[0]!.ariaLabel).toBe('En bro');
        remove();
    });

    it('dismisses the strip without closing the underlying route', () => {
        const { scene, remove, markers } = mapPins(['a', 'b', 'c', 'd'].map((id) => localPin(id, 0)));
        const cover = markers()[0]!;
        cover.click();
        expect(document.activeElement).toBe(scene.container.querySelector('.photo-choice'));
        press('Escape');
        expect(document.activeElement).toBe(cover);
        expect(cover.ariaExpanded).toBe('false');
        cover.click();
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        expect(cover.ariaExpanded).toBe('false');
        remove();
    });

    it('puts away with Escape a strip the pointer opened, wherever the focus is, and leaves the next Escape to the route', () => {
        const { remove, markers } = mapPins([localPin('a', 0), localPin('b', 0)]);
        const follow = document.body.appendChild(document.createElement('button'));
        const closeRoute = vi.fn();
        document.addEventListener('keydown', closeRoute);
        try {
            for (const held of [follow, document.body]) {
                follow.focus();
                if (held !== follow) follow.blur();
                markers()[0]!.parentElement!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
                expect(markers()[0]!.ariaExpanded).toBe('true');
                press('Escape');
                expect(markers()[0]!.ariaExpanded).toBe('false');
                expect(document.activeElement).toBe(held);
                expect(closeRoute).not.toHaveBeenCalled();
            }
            press('Escape');
            expect(closeRoute).toHaveBeenCalledOnce();
        } finally {
            document.removeEventListener('keydown', closeRoute);
            remove();
        }
    });

    it('names a photo by its words, or by its number in the card and how far along the route it is', async () => {
        const counted = (id: string, offset: number, number: number, more = {}) => ({
            ...localPin(id, offset),
            number,
            total: 4,
            ...more,
        });
        const { remove, markers, scene } = mapPins([
            counted('a', 0, 1, { description: 'En bro' }),
            counted('b', -0.3, 2, { alongM: 430 }),
            counted('c', 0.2, 3, { pending: true }),
            counted('d', 0.2, 4, { alongM: 1234 }),
        ]);
        const names = () => [...markers()].map((marker) => marker.ariaLabel?.replace(/\s+/g, ' '));
        await vi.waitFor(() =>
            expect(names()).toEqual([
                'En bro',
                'Bilde 2 av 4: 430 m fra start',
                `Bilder (2) · ${nb['photos.pending']}`,
            ]),
        );
        markers()[2]!.click();
        const choices = [...scene.container.querySelectorAll('.photo-choice')];
        expect(choices.map((choice) => choice.ariaLabel?.replace(/\s+/g, ' '))).toEqual([
            `Bilde 3 av 4 · ${nb['photos.pending']}`,
            'Bilde 4 av 4: 1,23 km fra start',
        ]);
        remove();
    });
});
