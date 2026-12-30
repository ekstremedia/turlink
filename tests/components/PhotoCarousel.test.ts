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
    expect(previous!.disabled).toBe(true);
    next!.click();
    expect(scrollBy).toHaveBeenCalledWith({ left: 96 });
    track.scrollLeft = 96;
    track.dispatchEvent(new Event('scroll'));
    await nextTick();
    expect(next!.disabled).toBe(true);
    previous!.click();
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -96 });
    Object.defineProperty(frame, 'clientWidth', { value: 200 });
    measure();
    await nextTick();
    expect(host.querySelector('.square')).toBeNull();
    unmountPages();
    expect(disconnect).toHaveBeenCalled();
});
