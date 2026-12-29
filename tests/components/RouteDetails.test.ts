// A map lookup does not move a marker or commit the place editor's pending changes.
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { ref, shallowRef } from 'vue';
import nb from '../../lang/nb.json';
import RouteDetails from '../../resources/js/components/trip-editor/RouteDetails.vue';
import { mountPage, nextTick } from './mount';

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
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
    };
    const host = mountPage(RouteDetails, { track: { waypoints: [marker] }, editing });
    const by = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
    const press = async (id: string) => {
        by(id).click();
        await nextTick();
    };
    return { host, by, press, editing, map };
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
