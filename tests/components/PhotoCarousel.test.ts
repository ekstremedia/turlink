// The preview links keyboard focus and mouse hover to the matching map pin.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import PhotoCarousel from '../../resources/js/route-photos/PhotoCarousel.vue';
import { mountPage, nextTick, unmountPages } from './mount';

vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));

const photos = [{ id: 'first' }, { id: 'second', review: 'pending' }];
let measure: () => void;
const disconnect = vi.fn();
beforeEach(() => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(callback: () => void) {
                measure = callback;
            }
            observe() {}
            disconnect = disconnect;
        },
    );
});
afterEach(() => vi.unstubAllGlobals());

it('highlights only for mouse and focus, clears on exit and opens the selected pending photo', async () => {
    const onOpen = vi.fn(),
        onHighlight = vi.fn();
    const host = mountPage(PhotoCarousel, { photos, busy: false, onOpen, onHighlight });
    await nextTick();
    const button = host.querySelectorAll<HTMLButtonElement>('.photo-row button')[1]!;
    expect(button.querySelector('img')?.getAttribute('src')).toBe('/account/route-photos/second/thumbnail');
    expect(button.querySelector('.photo-status')?.textContent).toBe('Til vurdering');
    button.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' }));
    expect(onHighlight).not.toHaveBeenCalled();
    button.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
    button.dispatchEvent(new PointerEvent('pointerleave'));
    button.focus();
    button.click();
    button.blur();
    expect(onHighlight.mock.calls).toEqual([['second'], [], ['second'], []]);
    expect(onOpen).toHaveBeenCalledWith('second');
});

it('prevents a second open while the viewer loads', () => {
    const onOpen = vi.fn();
    const host = mountPage(PhotoCarousel, { photos: photos.slice(0, 1), busy: true, onOpen });
    host.querySelector('button')!.click();
    expect(onOpen).not.toHaveBeenCalled();
    expect(host.querySelector('.square')).toBeNull();
});

it('steps by one thumbnail including spacing and removes the arrows when the panel grows', async () => {
    const host = mountPage(PhotoCarousel, { photos, busy: false });
    const frame = host.querySelector<HTMLElement>('.photo-carousel-frame')!;
    const row = host.querySelector<HTMLElement>('.photo-row')!;
    const track = host.querySelector<HTMLElement>('.photo-track')!;
    Object.defineProperty(frame, 'clientWidth', { value: 140, configurable: true });
    Object.defineProperty(row, 'offsetWidth', { value: 184 });
    Object.defineProperties(track, { clientWidth: { value: 88 }, scrollWidth: { value: 184 } });
    const scrollBy = vi.fn();
    track.scrollBy = scrollBy;
    Array.from(row.children).forEach((element, i) =>
        vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(96 * i, 0, 88, 72)),
    );
    measure();
    await nextTick();
    const [previous, next] = host.querySelectorAll<HTMLButtonElement>('.square');
    const rests = (arrow?: Element) => arrow?.getAttribute('aria-disabled');
    expect(rests(previous)).toBe('true');
    previous!.click();
    expect(scrollBy).not.toHaveBeenCalled();
    next!.focus();
    next!.click();
    expect(scrollBy).toHaveBeenCalledWith({ left: 96 });
    track.scrollLeft = 96;
    track.dispatchEvent(new Event('scroll'));
    await nextTick();
    // The arrow that was pressed to the end rests, and keeps the focus.
    expect([rests(next), rests(previous)]).toEqual(['true', null]);
    expect(next!.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    previous!.click();
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -96 });
    Object.defineProperty(frame, 'clientWidth', { value: 200 });
    measure();
    await nextTick();
    expect(host.querySelector('.square')).toBeNull();
    unmountPages();
    expect(disconnect).toHaveBeenCalled();
});

it('calls a photo by its words, its number or its place, and reads the state that is seen', async () => {
    const host = mountPage(PhotoCarousel, {
        photos: [{ id: 'a', description: 'En bro over elva' }, { id: 'b' }, { id: 'c', review: 'pending' }],
        along: new Map([['c', 430]]),
        busy: true,
        place: ({ id }: { id: string }) => (id === 'b' ? 'Testkilden' : undefined),
    });
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.photo-row button')];
    await vi.waitFor(() =>
        expect(buttons.map((button) => button.querySelector('img')!.alt.replace(/\s+/g, ' '))).toEqual([
            'En bro over elva',
            'Bilde 2 av 3: Testkilden',
            'Bilde 3 av 3: 430 m fra start',
        ]),
    );
    expect(buttons.some((button) => button.hasAttribute('aria-label'))).toBe(false);
    // While a photo is being opened its button has to keep the focus, which the dialog gives back to it.
    expect(buttons.map((button) => [button.disabled, button.getAttribute('aria-disabled')])).toEqual(
        buttons.map(() => [false, 'true']),
    );
});
