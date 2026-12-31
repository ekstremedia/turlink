// The approved places of one synthetic route share the map with reports and the draft report pin.
import { expect, it, vi } from 'vite-plus/test';
import { nextTick, shallowRef } from 'vue';
import { drawRoutePins, type PinState } from '../../resources/js/map/route-pins';
import { fakeMap } from './fake-map';

vi.mock('../../resources/js/place-icons', async (original) => ({
    ...(await original<typeof import('../../resources/js/place-icons')>()),
    placeBadge: (kind: string) => {
        const canvas = document.createElement('canvas');
        canvas.dataset.kind = kind;
        return { canvas };
    },
}));

const places = [
    { lat: 60, lon: 10, kind: 'parking', name: 'West <gate>', note: 'Synthetic' },
    { lat: 60.1, lon: 10.1, kind: 'toilet', name: null, note: null },
];
const report = {
    category: 'danger' as const,
    message: 'Closed',
    observed_on: '2026-01-01',
    expires_on: null,
    lat: 60.06,
    lon: 10.02,
};
const fallback = (kind: string) => (kind === 'toilet' ? 'Toalett' : 'Sted');

function setup() {
    const fake = fakeMap();
    const canvas = document.createElement('div');
    fake.container.append(canvas);
    const map = Object.assign(fake.map, { getCanvasContainer: () => canvas });
    return { ...fake, map, canvas };
}

const enter = (button: HTMLElement, pointerType = 'mouse', buttons = 0) =>
    button.dispatchEvent(Object.assign(new MouseEvent('pointerenter', { buttons }), { pointerType }));

it('shows the badge, localised kind and plain-text description until the pin or tooltip is left', () => {
    const { map, canvas, container, fire } = setup();
    const open = vi.fn();
    const remove = drawRoutePins(
        map,
        [{ ...places[0]!, note: '<i>Near the gate</i>' }, places[1]!],
        [],
        null,
        open,
        fallback,
    );
    const [one, two] = canvas.querySelectorAll('button');
    const tip = () => container.querySelector<HTMLElement>('[role="tooltip"]');
    enter(one!, 'touch');
    enter(one!, 'mouse', 1);
    expect(tip()).toBeNull();
    enter(one!);
    expect(one!.title).toBe('');
    expect(one!.getAttribute('aria-describedby')).toBe(tip()!.id);
    expect(tip()!.querySelector('canvas')!.dataset.kind).toBe('parking');
    expect(tip()!.textContent).toContain('West <gate>');
    expect(tip()!.textContent).toContain('Sted');
    expect(tip()!.textContent).toContain('<i>Near the gate</i>');
    expect(tip()!.querySelector('gate, i')).toBeNull();
    one!.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: tip() }));
    expect(tip()).not.toBeNull();
    tip()!.dispatchEvent(new MouseEvent('pointerleave'));
    expect(tip()).toBeNull();
    enter(one!);
    fire('move');
    expect(tip()).toBeNull();
    expect(one!.hasAttribute('aria-describedby')).toBe(false);
    enter(two!);
    expect(tip()!.textContent).toBe('Toalett');
    two!.click();
    expect(tip()).toBeNull();
    expect(open.mock.calls).toEqual([[1]]);
    enter(one!);
    remove();
    expect(tip()).toBeNull();
});

it('keeps the tooltip inside the upper left and lower right corners of the map', () => {
    const { map, canvas, container } = setup();
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(90);
    const remove = drawRoutePins(map, places, [], null, vi.fn(), fallback);
    const [first, second] = canvas.querySelectorAll('button');
    const project = vi.spyOn(map, 'project');
    try {
        project.mockReturnValueOnce({ x: 5, y: 5 });
        enter(first!);
        const tip = container.querySelector<HTMLElement>('[role="tooltip"]')!;
        expect(tip.classList.contains('below')).toBe(true);
        expect(tip.style.left).toBe('8px');
        expect(parseInt(tip.style.top)).toBeGreaterThan(5);
        project.mockReturnValueOnce({ x: 795, y: 595 });
        enter(second!);
        expect(first!.hasAttribute('aria-describedby')).toBe(false);
        expect(tip.classList.contains('below')).toBe(false);
        expect(parseInt(tip.style.left) + 200).toBeLessThan(800);
        expect(parseInt(tip.style.top) + 90).toBeLessThan(595);
    } finally {
        remove();
        width.mockRestore();
        height.mockRestore();
    }
});

it('describes the focused pin once and consumes only the Escape dismissing the tooltip', () => {
    const { map, canvas, container } = setup();
    document.body.append(container);
    const remove = drawRoutePins(map, [{ ...places[0]!, name: 'Sted', note: '  ' }], [], null, vi.fn(), fallback);
    const button = canvas.querySelector('button')!;
    const escape = () =>
        button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    try {
        button.focus();
        expect(container.querySelector('[role="tooltip"]')?.textContent).toBe('Sted');
        expect(escape()).toBe(false);
        expect(container.querySelector('[role="tooltip"]')).toBeNull();
        expect(document.activeElement).toBe(button);
        expect(escape()).toBe(true);
        button.blur();
        button.focus();
        expect(button.hasAttribute('aria-describedby')).toBe(true);
        button.blur();
        expect(button.hasAttribute('aria-describedby')).toBe(false);
    } finally {
        remove();
        container.remove();
    }
});

it('keeps the tooltip until both the pointer and keyboard focus leave the place', () => {
    const { map, canvas, container } = setup();
    document.body.append(container);
    const remove = drawRoutePins(map, places, [], null, vi.fn(), fallback);
    const button = canvas.querySelector('button')!;
    const leave = () => button.dispatchEvent(new MouseEvent('pointerleave'));
    try {
        button.focus();
        enter(button);
        leave();
        expect(button.hasAttribute('aria-describedby')).toBe(true);
        enter(button);
        button.blur();
        expect(button.hasAttribute('aria-describedby')).toBe(true);
        leave();
        expect(button.hasAttribute('aria-describedby')).toBe(false);
    } finally {
        remove();
        container.remove();
    }
});

it('opens the indexed place only, ahead of map clicks, with a fallback name and no submitted markup', () => {
    const { map, canvas } = setup();
    const open = vi.fn();
    const below = vi.fn();
    canvas.addEventListener('click', below);
    canvas.addEventListener('dblclick', below);
    const remove = drawRoutePins(map, places, [report, { ...report, lat: null }], { lat: 60, lon: 10 }, open, fallback);
    const buttons = canvas.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    expect(canvas.querySelectorAll('.walker-pin')).toHaveLength(4);
    const first = buttons[0]!;
    expect(first.getAttribute('aria-label')).toBe('West <gate>');
    expect(first.getAttribute('aria-haspopup')).toBe('dialog');
    expect(first.querySelector('gate')).toBeNull();
    expect(first.querySelector('canvas')!.dataset.kind).toBe('parking');
    expect(buttons[1]!.getAttribute('aria-label')).toBe('Toalett');
    first.click();
    buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    first.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(open.mock.calls).toEqual([[0], [1]]);
    expect(below).not.toHaveBeenCalled();
    remove();
    expect(canvas.childElementCount).toBe(0);
    first.click();
    expect(open).toHaveBeenCalledTimes(2);
    canvas.click();
    expect(below).toHaveBeenCalledOnce();
});

it('preserves pan and touch gestures, and follows the camera only until the preview goes away', () => {
    const { map, canvas, camera, fire } = setup();
    const open = vi.fn();
    const gestures = vi.fn();
    for (const event of ['mousedown', 'mousemove', 'touchstart', 'touchmove', 'touchend', 'wheel'])
        canvas.addEventListener(event, gestures);
    const remove = drawRoutePins(map, places, [], null, open, fallback);
    const button = canvas.querySelector('button')!;
    button.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(gestures).not.toHaveBeenCalled();
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, buttons: 1 }));
    button.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1 }));
    for (const event of ['touchstart', 'touchmove', 'touchend', 'wheel'])
        button.dispatchEvent(new Event(event, { bubbles: true }));
    expect(gestures).toHaveBeenCalledTimes(6);
    expect(open).not.toHaveBeenCalled();
    expect(button.style.translate).toBe('378px 278px');
    camera.lng = 11;
    fire('move');
    expect(button.style.translate).toBe('-622px 278px');
    expect(button.inert).toBe(true);
    camera.lng = 10;
    fire('move');
    expect(button.inert).toBe(false);
    remove();
    camera.lng = 12;
    fire('move');
    expect(button.style.translate).toBe('378px 278px');
});

it('leaves public places visible but lets the report picker take the next map click', () => {
    const { map, canvas } = setup();
    const remove = drawRoutePins(map, places, [report], null, undefined, fallback);
    expect(canvas.querySelector('button')).toBeNull();
    expect(canvas.querySelectorAll('canvas.walker-pin[aria-hidden="true"]')).toHaveLength(3);
    remove();
    expect(canvas.childElementCount).toBe(0);
    const none = drawRoutePins(map, [], [], null, vi.fn(), fallback);
    expect(canvas.childElementCount).toBe(0);
    none();
});

it('changes the colour of a pin in place, and lets only what is new arrive', async () => {
    const { map, canvas } = setup();
    const states = shallowRef<(PinState | undefined)[]>([undefined, 'pending']);
    const draw = (some = places) =>
        drawRoutePins(map, some, [], null, vi.fn(), fallback, undefined, (index) => states.value[index]);
    const looks = () =>
        [...canvas.querySelectorAll('button')].map((pin) => pin.className.replace('route-place-pin', '').trim());
    Object.assign(HTMLElement.prototype, { getAnimations: () => [] });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    try {
        const first = draw(places.slice(0, 1));
        expect(looks()).toEqual(['arrives']);
        // The next version is drawn in the same turn. The place it has too was never away.
        first();
        const second = draw();
        expect(looks()).toEqual(['', 'arrives awaiting-review']);
        const pin = canvas.querySelectorAll('button')[1];
        states.value = [undefined, 'approved'];
        await nextTick();
        expect(looks()).toEqual(['', 'arrives just-approved']);
        states.value = [undefined, 'fading'];
        await nextTick();
        states.value = [];
        await nextTick();
        expect(looks()).toEqual(['', 'arrives']);
        expect(canvas.querySelectorAll('button')[1]).toBe(pin);
        second();
        await Promise.resolve();
        expect(pin!.classList.contains('departs')).toBe(true);
        await vi.waitFor(() => expect(canvas.childElementCount).toBe(0));
    } finally {
        delete (HTMLElement.prototype as Partial<HTMLElement>).getAnimations;
        vi.unstubAllGlobals();
    }
});

it('opens the dated observation from its button and skips observations without a place', () => {
    const { map, canvas } = setup();
    const open = vi.fn();
    const remove = drawRoutePins(
        map,
        [],
        [report, { ...report, lat: null, lon: null }],
        null,
        vi.fn(),
        fallback,
        undefined,
        undefined,
        {
            label: (row) => row.observed_on,
            open,
        },
    );
    const pins = canvas.querySelectorAll('button');
    expect(pins).toHaveLength(1);
    expect(pins[0]!.getAttribute('aria-label')).toBe(report.observed_on);
    pins[0]!.click();
    expect(open).toHaveBeenCalledWith(report);
    remove();
});
