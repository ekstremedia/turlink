// A recording shares the map tools, but only its owner's correction handlers can change the trip.
import { expect, it, vi } from 'vite-plus/test';
import EditDock from '../../resources/js/components/EditDock.vue';
import '../../resources/js/edit-icons';
import nb from '../../lang/nb.json';
import { fixtureText, openForEditing } from '../unit/support';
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
        'focus',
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

it('names the button for the panels after what it does, and does not say that it is pressed too', async () => {
    const { editing, track } = await openForEditing(fixtureText('loop'));
    editing.setOn(true);
    const host = mountVapor(EditDock, { track: track(), editing });
    const button = host.querySelector<HTMLButtonElement>('[data-edit="focus"]')!;
    for (const name of ['focus', 'panels', 'focus'] as const) {
        expect(button.getAttribute('aria-label')).toBe(nb[`gpx.edit.${name}`]);
        expect(button.hasAttribute('aria-pressed')).toBe(false);
        button.click();
        await nextTick();
    }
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
