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
