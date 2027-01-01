// A map lookup does not move a marker or commit the place editor's pending changes.
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { reactive, ref, shallowRef } from 'vue';
import nb from '../../lang/nb.json';
import RouteDetails from '../../resources/js/components/trip-editor/RouteDetails.vue';
import { mountPage, nextTick } from './mount';
import { dismissDialog } from './dialog';

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});

const marker = { lat: 61.013, lon: 8.803, name: 'Bench', sym: 'bench', desc: 'In the shade', ele: 53 };
function setup() {
    const map = { focusPlace: vi.fn(() => true), place: vi.fn() };
    const editing = {
        map: shallowRef(map),
        mapOnly: ref(false),
        addPlace: shallowRef(null),
        editPlace: shallowRef(null),
        placing: ref(false),
        docked: ref(true),
        busy: ref(0),
        waypoint: vi.fn().mockResolvedValue(true),
        details: vi.fn().mockResolvedValue(true),
    };
    const track = reactive({ title: 'Trail', description: 'Old', waypoints: [{ ...marker }] });
    const host = mountPage(RouteDetails, { track, editing });
    const by = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
    const press = async (id: string) => {
        by(id).click();
        await nextTick();
    };
    const close = async (way: 'close' | 'escape' | 'backdrop' = 'close') => {
        dismissDialog(host.querySelector<HTMLDialogElement>('dialog[open]')!, way);
        await nextTick();
        expect(host.querySelector('dialog[open]')).toBeNull();
    };
    const field = (selector: string) => host.querySelector<HTMLInputElement>('dialog[open] ' + selector)!;
    const type = (selector: string, value: string) => {
        field(selector).value = value;
        field(selector).dispatchEvent(new Event('input', { bubbles: true }));
    };
    return { host, by, press, editing, map, track, close, field, type };
}

it('centres the marker from the row or the dialog without starting a move or making an edit', async () => {
    const { host, by, press, map, editing } = setup();
    expect(by('show-bench').getAttribute('aria-label')).toBe(nb['gpx.places.show'] + ' · Bench');
    await press('show-bench');
    expect(host.querySelector('dialog[open]')).toBeNull();
    await press('manage-bench');
    expect(by('show-place').textContent).toContain(nb['gpx.places.show']);
    await press('show-place');
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(by('resume-place')).toBeNull();
    expect(map.focusPlace).toHaveBeenCalledTimes(2);
    for (const call of map.focusPlace.mock.calls)
        expect(call).toEqual([expect.objectContaining({ lat: marker.lat, lon: marker.lon }), expect.any(MouseEvent)]);
    expect(editing.waypoint).not.toHaveBeenCalled();
    expect(map.place).not.toHaveBeenCalled();
    expect(editing.placing.value).toBe(false);
});

it('keeps draft text while inspecting the map and waits for Done before saving it once', async () => {
    const { host, by, press, map, editing } = setup();
    await press('manage-bench');
    const note = () => host.querySelector<HTMLTextAreaElement>('dialog[open] textarea')!;
    note().value = 'Keep for later';
    note().dispatchEvent(new Event('input', { bubbles: true }));
    await press('show-place');
    expect(note()).toBeNull();
    expect(map.place).not.toHaveBeenCalled();
    expect(editing.waypoint).not.toHaveBeenCalled();
    expect(editing.placing.value).toBe(true);
    expect(by('show-bench').disabled).toBe(true);
    await press('resume-place');
    expect(editing.placing.value).toBe(false);
    expect(note().value).toBe('Keep for later');
    await press('show-place');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(note().value).toBe('Keep for later');
    await press('update-place');
    expect(editing.waypoint).toHaveBeenCalledExactlyOnceWith(0, { ...marker, desc: 'Keep for later' });
});

it('keeps the form open if the map becomes unavailable', async () => {
    const { host, press, map } = setup();
    await press('manage-bench');
    map.focusPlace.mockReturnValue(false);
    await press('show-place');
    expect(host.querySelector('dialog[open] textarea')).not.toBeNull();
});

it('restores route text after closing or a refused edit, and forgets it after saving or cancelling', async () => {
    const { press, editing, close, field, type } = setup();
    await press('write-walk');
    type('input', 'Updated');
    type('textarea', 'A new description');
    for (const way of ['close', 'escape', 'backdrop'] as const) {
        await close(way);
        await press('write-walk');
        expect(field('input').value).toBe('Updated');
        expect(field('textarea').value).toBe('A new description');
    }
    editing.details.mockResolvedValueOnce(false);
    await press('apply-text');
    await close();
    await press('write-walk');
    expect(field('textarea').value).toBe('A new description');
    await press('apply-text');
    expect(editing.details).toHaveBeenLastCalledWith('Updated', 'A new description');
    await press('write-walk');
    expect(field('input').value).toBe('Trail');
    type('input', 'Discard this');
    field('.walk-buttons .outline').click();
    await nextTick();
    await press('write-walk');
    expect(field('input').value).toBe('Trail');
});

it('shows newer saved text in untouched fields and warns about conflicting draft edits', async () => {
    const { press, track, close, field, type } = setup();
    await press('write-walk');
    await close();
    track.title = 'Latest';
    await press('write-walk');
    expect(field('input').value).toBe('Latest');
    type('textarea', 'Unsent');
    await close();
    track.title = 'Newer';
    track.description = 'Revised elsewhere';
    await press('write-walk');
    expect(field('input').value).toBe('Newer');
    expect(field('textarea').value).toBe('Unsent');
    expect(field('[role=alert]').textContent).toContain(nb['trip.page.draft_changed']);
});

it('keeps place edits separate through dismissal and failure, then clears only the accepted edit', async () => {
    const { press, track, close, field, type, editing } = setup();
    track.waypoints.push({ ...marker, name: 'Well', sym: 'water' });
    await press('manage-bench');
    type('input', 'Seat');
    type('textarea', 'Try here');
    await close();
    await press('manage-water');
    expect(field('input').value).toBe('Well');
    type('input', 'Spring');
    for (const way of ['close', 'escape', 'backdrop'] as const) {
        await close(way);
        await press('manage-bench');
        expect(field('input').value).toBe('Seat');
        expect(field('textarea').value).toBe('Try here');
    }
    editing.waypoint.mockResolvedValueOnce(false);
    await press('update-place');
    await close();
    await press('manage-bench');
    expect(field('input').value).toBe('Seat');
    await press('update-place');
    await vi.waitFor(() => expect(field('input')).toBeNull());
    await press('manage-bench');
    expect(field('input').value).toBe('Bench');
    await close();
    await press('manage-water');
    expect(field('input').value).toBe('Spring');
});

it('never restores a draft against a different GPX point which took its index', async () => {
    const { press, track, close, field, type } = setup();
    await press('manage-bench');
    type('input', 'Only for the bench');
    await close();
    track.waypoints[0] = { ...marker, name: 'Well', sym: 'water' };
    await nextTick();
    await press('manage-water');
    expect(field('input').value).toBe('Well');
});

it('keeps the draft for the same GPX marker after an earlier one was deleted', async () => {
    const { press, track, close, field, type } = setup();
    track.waypoints.push({ ...marker, name: 'Well', sym: 'water' });
    await nextTick();
    await press('manage-water');
    type('textarea', 'This spring only');
    await close();
    track.waypoints.shift();
    await nextTick();
    await press('manage-water');
    expect(field('textarea').value).toBe('This spring only');
});

it('never exchanges drafts between identical GPX rows', async () => {
    const { host, track, close, field, type } = setup();
    track.waypoints.push(track.waypoints[0]!);
    await nextTick();
    const rows = host.querySelectorAll<HTMLButtonElement>('[data-testid="manage-bench"]');
    rows[1]!.click();
    await nextTick();
    type('textarea', 'Only on the second stop');
    await close();
    rows[0]!.click();
    await nextTick();
    expect(field('textarea').value).toBe('In the shade');
    await close();
    rows[1]!.click();
    await nextTick();
    expect(field('textarea').value).toBe('Only on the second stop');
});
