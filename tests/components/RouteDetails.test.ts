// A map lookup does not move a marker or commit the place editor's pending changes.
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { reactive, ref, shallowRef } from 'vue';
import nb from '../../lang/nb.json';
import RouteDetails from '../../resources/js/components/trip-editor/RouteDetails.vue';
import { easing, mountPage, nextTick } from './mount';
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
function setup(walk?: object) {
    const map = { focusPlace: vi.fn(() => true), place: vi.fn() };
    const editing = {
        map: shallowRef(map),
        mapOnly: ref(false),
        addPlace: shallowRef<((event: MouseEvent) => void) | null>(null),
        selected: ref(null),
        say: vi.fn(),
        editPlace: shallowRef(null),
        placing: ref(false),
        docked: ref(true),
        busy: ref(0),
        waypoint: vi.fn().mockResolvedValue(true),
        details: vi.fn().mockResolvedValue(true),
    };
    const track = reactive({
        title: 'Trail',
        description: 'Old',
        waypoints: [{ ...marker }],
        pointCount: 2,
        highestPoint: null,
        lat: [61, 61.1],
        lon: [8.8, 8.8],
        distance: [0, 11_000],
    });
    const host = mountPage(RouteDetails, { track, editing, walk });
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
    expect(by('show-bench').getAttribute('aria-label')).toBe(nb['gpx.places.show'] + ' · Benk: Bench');
    // The row is called by all it shows, after what it does.
    expect(by('manage-bench').hasAttribute('aria-label')).toBe(false);
    expect(by('manage-bench').textContent!.trim()).toBe(nb['trip.page.place'] + ' · Benk: Bench' + marker.desc);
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

it('closes a place that was opened and not changed, without an edit and without a fault', async () => {
    const { host, press, editing, field, type } = setup();
    const done = async () => {
        await press('update-place');
        await vi.waitFor(() => expect(host.querySelector('dialog[open]')).toBeNull());
        expect(editing.waypoint).not.toHaveBeenCalled();
        expect(host.querySelector('[role="alert"]')).toBeNull();
    };
    await press('manage-bench');
    await done();
    // Written and taken away again.
    await press('manage-bench');
    type('textarea', marker.desc + ' ');
    expect(field('textarea').value).toBe(marker.desc + ' ');
    await done();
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

it('reads how a place is put down with the map, puts it down with Enter there, and says what was done', async () => {
    const { host, by, press, map, editing, track } = setup();
    // The map the bar belongs to, which the editor turns into the place's own while one is put down.
    const own = document.createElement('div');
    own.className = 'map-host';
    own.innerHTML = '<canvas tabindex="0"></canvas>';
    document.body.append(own);
    const canvas = own.querySelector('canvas')!;
    canvas.scrollIntoView = vi.fn();
    Object.assign(map, {
        centre: () => ({ lat: 61.05, lon: 8.81 }),
        place: (at: unknown) => own.toggleAttribute('data-placing', !!at) || true,
    });
    editing.waypoint.mockImplementation(async (i: number, place: typeof marker | null) => {
        track.waypoints.splice(i, 1, ...(place ? [place] : []));
        return true;
    });
    /** The bar's words are read with the map, for the focus goes there. */
    const described = () =>
        (canvas.getAttribute('aria-describedby') ?? '')
            .split(' ')
            .map((id) => document.getElementById(id)?.textContent)
            .join('. ');
    const settle = async () => {
        for (let i = 0; i < 6; i++) await nextTick();
    };

    await press('manage-bench');
    await press('move-place');
    await settle();
    expect(document.activeElement).toBe(canvas);
    expect(described()).toBe(`${nb['trip.story.bench']}. ${nb['trip.page.placing']}`);
    const bar = by('placing-place');
    expect(bar.getAttribute('role')).toBe('group');
    expect(document.getElementById(bar.getAttribute('aria-labelledby')!)!.textContent).toBe(nb['trip.story.bench']);
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(editing.waypoint).toHaveBeenLastCalledWith(0, { ...marker, lat: 61.05, lon: 8.81, ele: null });
    expect(editing.say).toHaveBeenLastCalledWith(nb['trip.page.place_moved']);
    expect(canvas.hasAttribute('aria-describedby')).toBe(false);

    // With the bar's own button the keyboard goes on from the place in the list.
    await press('manage-bench');
    await press('move-place');
    await settle();
    Object.assign(map, { centre: () => ({ lat: 61.06, lon: 8.81 }) });
    by('place-done').focus();
    await press('place-done');
    await settle();
    expect(document.activeElement).toBe(by('manage-bench'));

    await press('manage-bench');
    by('remove-place').focus();
    await press('remove-place');
    await settle();
    expect(track.waypoints).toHaveLength(0);
    expect(editing.say).toHaveBeenLastCalledWith(nb['trip.page.removed']);
    own.remove();
    expect(host.querySelector('[data-row]')).toBeNull();
});

it('says the same refusal and the same failure again each time, also before the last words have gone', async () => {
    const { host, press, editing, field, type } = setup({
        stale: ref(false),
        pendingCut: ref(false),
        places: ref([]),
    });
    await press('write-walk');
    const motion = easing();
    const again = async (words: string) => {
        const lines = new Set<Element>();
        for (let time = 1; time <= 3; time++) {
            host.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
            await vi.waitFor(() => {
                const line = host.querySelector('form [role=alert]');
                expect(line?.textContent!.trim()).toBe(words);
                lines.add(line!);
                expect(lines.size).toBe(time);
            });
        }
    };
    try {
        type('input', '');
        await nextTick();
        field('input').focus();
        await again(nb['trip.page.name_missing']);
        type('input', 'Updated');
        await nextTick();
        await nextTick();
        await motion.end();
        editing.details.mockResolvedValue(false);
        await again(nb['trip.page.failed_edit']);
        expect(editing.details).toHaveBeenCalledTimes(3);
    } finally {
        motion.stop();
    }
});
