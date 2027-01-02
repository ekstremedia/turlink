// A recording shares the map tools, but only its owner's correction handlers can change the trip.
import { expect, it, vi } from 'vite-plus/test';
import EditDock from '../../resources/js/components/EditDock.vue';
import '../../resources/js/edit-icons';
import nb from '../../lang/nb.json';
import { fixtureText, openDrawn, openForEditing } from '../unit/support';
import { mountVapor, nextTick } from './mount';

it('keeps the recorded walk dock and command search limited to correcting actual fixes', async () => {
    const { editing, track } = await openForEditing(fixtureText('loop'));
    editing.recorded = true;
    editing.setOn(true);
    editing.select(7);
    const host = mountVapor(EditDock, { track: track(), editing });
    const button = (id: string) => host.querySelector<HTMLButtonElement>(`button[data-edit="${id}"]`)!;
    expect([...host.querySelectorAll('button[data-edit]')].map((b) => b.getAttribute('data-edit'))).toEqual([
        'tool-pan',
        'tool-select',
        'add-place',
        'whole',
        'more',
        'map-undo',
        'map-redo',
        'search',
        'group',
        'trim-start',
        'trim-end',
        'delete',
    ]);
    const pick = vi.fn();
    expect(button('add-place').disabled).toBe(true);
    editing.addPlace.value = pick;
    await nextTick();
    expect(button('add-place').getAttribute('aria-label')).toBe(nb['trip.page.add']);
    button('add-place').click();
    expect(pick).toHaveBeenCalledOnce();
    editing.addPlace.value = null;
    await nextTick();
    button('add-place').click();
    expect(pick).toHaveBeenCalledOnce();
    const trimStartHere = vi.spyOn(editing, 'trimStartHere').mockResolvedValue(true);
    const trimEndHere = vi.spyOn(editing, 'trimEndHere').mockResolvedValue(true);
    const removeSelected = vi.spyOn(editing, 'removeSelected').mockResolvedValue(true);
    button('trim-start').click();
    button('trim-end').click();
    button('delete').click();
    expect(trimStartHere).toHaveBeenCalledOnce();
    expect(trimEndHere).toHaveBeenCalledOnce();
    expect(removeSelected).toHaveBeenCalledOnce();
    editing.select(0);
    await nextTick();
    expect(button('trim-end').disabled).toBe(true);
    editing.select(track().pointCount - 1);
    await nextTick();
    expect(button('trim-start').disabled).toBe(true);
    editing.selectPoints(Array.from({ length: track().pointCount - 1 }, (_, i) => i));
    await nextTick();
    expect(button('delete-selected').disabled).toBe(true);

    const dialog = host.querySelector('dialog')!;
    dialog.showModal = () => (dialog.open = true);
    button('search').click();
    await nextTick();
    const field = dialog.querySelector('input')!;
    for (const key of [
        'tool.draw',
        'tool.freehand',
        'snap',
        'smooth',
        'insert',
        'clear',
        'finish',
        'trim_start',
    ] as const) {
        field.value = nb[`gpx.edit.${key}`];
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        expect(dialog.querySelector('.tool-results')!.textContent!.trim()).toBe(
            key === 'trim_start' ? field.value : '',
        );
    }
});

it('opens Trim by its name with no point selected, and finds it under its other names', async () => {
    const { editing, track } = await openForEditing(fixtureText('loop'));
    editing.setOn(true);
    const host = mountVapor(EditDock, { track: track(), editing });
    const button = host.querySelector<HTMLButtonElement>('[data-edit="trim"]')!;
    expect(button.textContent!.trim()).toBe('Kutt');
    expect(button.disabled).toBe(false);
    button.click();
    expect(editing.trimming.value).toBe(true);
    editing.endTrim();

    const dialog = host.querySelector('dialog')!;
    dialog.showModal = () => (dialog.open = true);
    dialog.close = () => (dialog.open = false);
    for (const term of ['trim', 'Beskjær', 'kutt']) {
        host.querySelector<HTMLButtonElement>('button[data-edit="search"]')!.click();
        await nextTick();
        const field = dialog.querySelector('input')!;
        field.value = term;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        expect(dialog.querySelector('.tool-results button')!.textContent!.trim()).toBe('Kutt');
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(editing.trimming.value, term).toBe(true);
        editing.endTrim();
        await nextTick();
    }
});

/** The dock over an open file, with its point 7 selected. */
async function dock() {
    const stack = await openForEditing(fixtureText('loop'));
    stack.editing.setOn(true);
    stack.editing.select(7);
    const host = mountVapor(EditDock, { track: stack.track(), editing: stack.editing });
    return { ...stack, host };
}

it('says what was done while the panels are away, and leaves it to them when they are there', async () => {
    const { host, editing } = await dock();
    const said = host.querySelector('[data-edit="map-announcement"]')!;
    expect(said.getAttribute('role')).toBe('status');
    await editing.nudge('north');
    await nextTick();
    await nextTick();
    expect(said.textContent).toBe('');

    editing.mapOnly.value = true;
    await editing.nudge('east');
    await nextTick();
    await nextTick();
    expect(said.textContent).toBe('Punkt 8 flyttet 1 m øst.');

    // Full screen shows the map alone as well.
    editing.mapOnly.value = false;
    Object.defineProperty(document, 'fullscreenElement', { value: host, configurable: true });
    document.dispatchEvent(new Event('fullscreenchange'));
    await nextTick();
    expect(said.textContent).toBe('Punkt 8 flyttet 1 m øst.');
    Reflect.deleteProperty(document, 'fullscreenElement');
});

it('keeps "map only" in the search, and shows the way back only while it is on', async () => {
    const { editing, track } = await openForEditing(fixtureText('loop'));
    editing.setOn(true);
    const host = mountVapor(EditDock, { track: track(), editing });
    const back = () => host.querySelector<HTMLButtonElement>('button[data-edit="panels"]');
    expect(host.querySelector('[data-edit="focus"]')).toBeNull();
    expect(back()).toBeNull();

    const dialog = host.querySelector('dialog')!;
    dialog.showModal = () => (dialog.open = true);
    dialog.close = () => (dialog.open = false);
    host.querySelector<HTMLButtonElement>('button[data-edit="search"]')!.click();
    await nextTick();
    const field = dialog.querySelector('input')!;
    field.value = nb['gpx.edit.focus'];
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    dialog.querySelector<HTMLButtonElement>('.tool-results button')!.click();
    await nextTick();
    expect(editing.mapOnly.value).toBe(true);
    expect(back()!.textContent!.trim()).toBe(nb['gpx.edit.panels']);
    expect(back()!.hasAttribute('aria-pressed')).toBe(false);

    back()!.focus();
    back()!.click();
    await nextTick();
    await nextTick();
    expect(editing.mapOnly.value).toBe(false);
    expect(back()).toBeNull();
    // The keyboard does not fall to the top of the page with the button that went.
    expect(document.activeElement).toBe(host.querySelector('[data-edit="tool-select"]'));
});

/** The map as far as the dock asks it for anything. */
const aMap = () => ({ showWhole: vi.fn() });

it('shows the whole route from the dock, from the search, and with places alone', async () => {
    const { editing, track } = await openForEditing(fixtureText('loop'));
    const map = aMap();
    editing.map.value = map as never;
    editing.setOn(true);
    const host = mountVapor(EditDock, { track: track(), editing });
    const button = host.querySelector<HTMLButtonElement>('.drawing-dock [data-edit="whole"]')!;
    expect(button.getAttribute('aria-label')).toBe(nb['gpx.edit.whole']);
    expect(button.hasAttribute('aria-disabled')).toBe(false);
    button.click();
    expect(map.showWhole).toHaveBeenCalledOnce();
    // Only one of them: the bar over the map has it on a narrow phone alone.
    expect(host.querySelectorAll('[data-edit="whole"]')).toHaveLength(1);

    const dialog = host.querySelector('dialog')!;
    dialog.showModal = () => (dialog.open = true);
    dialog.close = () => (dialog.open = false);
    host.querySelector<HTMLButtonElement>('button[data-edit="search"]')!.click();
    await nextTick();
    const field = dialog.querySelector('input')!;
    field.value = nb['gpx.edit.whole'];
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(map.showWhole).toHaveBeenCalledTimes(2);
});

it('rests the whole route with nothing drawn, and keeps the focus there', async () => {
    const { editing, track } = await openDrawn();
    const map = aMap();
    editing.map.value = map as never;
    editing.setOn(true);
    const host = mountVapor(EditDock, { track: track(), editing });
    const button = host.querySelector<HTMLButtonElement>('[data-edit="whole"]')!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    button.focus();
    expect(document.activeElement).toBe(button);
    button.click();
    expect(map.showWhole).not.toHaveBeenCalled();
});

it.each([
    ['a file', false, '.map-history'],
    ['a walk, whose dock is short', true, '.drawing-dock'],
])('puts the whole route for %s where a narrow phone has room for it', async (_what, recorded, where) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: /max-width: (417|461|579|719|720)px/.test(query),
        addEventListener() {},
        removeEventListener() {},
    }));
    const { editing, track } = await openForEditing(fixtureText('loop'));
    editing.recorded = recorded;
    editing.setOn(true);
    const host = mountVapor(EditDock, { track: track(), editing });
    const buttons = host.querySelectorAll('[data-edit="whole"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.closest('.drawing-dock, .map-history')!.matches(where)).toBe(true);
    vi.unstubAllGlobals();
});

it('tells how many tools a search found, and when there are none', async () => {
    const { host } = await dock();
    const dialog = host.querySelector('dialog')!;
    dialog.showModal = () => (dialog.open = true);
    host.querySelector<HTMLButtonElement>('button[data-edit="search"]')!.click();
    await nextTick();
    const said = dialog.querySelector('.tool-found')!;
    expect(said.textContent).toBe('');
    const field = dialog.querySelector('input')!;
    for (const [words, answer] of [
        [nb['gpx.edit.clear'], 'Antall treff: 1'],
        ['xyzzy', nb['gpx.edit.no_hits']],
    ] as const) {
        field.value = words;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        expect(said.textContent).toBe(answer);
        expect(said.classList.contains('sr-only')).toBe(answer !== nb['gpx.edit.no_hits']);
    }
});

it('names no key for a tool that does not answer to it there', async () => {
    const { host } = await dock();
    for (const tool of host.querySelectorAll('.point-dock button:not([data-edit="search"])'))
        expect(tool.hasAttribute('aria-keyshortcuts')).toBe(false);
});
