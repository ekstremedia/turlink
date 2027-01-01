// The buttons that move a trip's map, on a synthetic kart3d rail: off until asked for, kept on the device, and each press given
// to the map (WCAG 2.5.1 and 2.5.7).
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import TripPad from '../../resources/js/components/TripPad.vue';
import { loadSettings, saveSettings } from '../../resources/js/record/settings';
import { mountPage, nextTick, unmountPages } from './mount';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

function setup() {
    const host = document.createElement('div');
    host.innerHTML =
        '<div class="kart3d-rail"><button class="kart3d-zoom-out"></button><button class="kart3d-fullscreen"></button><button class="kart3d-help-button"></button></div>';
    document.body.append(host);
    const unwatch = vi.fn();
    let tell = (_view: { bearing: number; atMinZoom: boolean; atMaxZoom: boolean }) => {};
    const trip = { pan: vi.fn(), turn: vi.fn(), zoomBy: vi.fn(), watchView: vi.fn((to) => ((tell = to), unwatch)) };
    mountPage(TripPad, { host, trip });
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="trip-pad-switch"]')!;
    const pad = () => host.querySelector<HTMLElement>('[data-testid="map-pad"]');
    const press = async (name: string) => {
        host.querySelector<HTMLButtonElement>(`[data-testid="map-pad"] [aria-label="${name}"]`)!.click();
        await nextTick();
    };
    return { host, toggle, pad, press, trip, unwatch, tell: (view: Parameters<typeof tell>[0]) => tell(view) };
}

it('has no buttons until the switch in the rail is pressed, and remembers it on this device', async () => {
    saveSettings({ ...loadSettings(), heat: !loadSettings().heat });
    const before = loadSettings();
    const { host, toggle, pad } = setup();
    expect(pad()).toBeNull();
    expect(toggle.getAttribute('aria-label')).toBe(nb['map.pad.switch']);
    expect(toggle.title).toBe(nb['map.pad.switch']);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    // Among the map's own buttons, after the zoom and before what is the page's.
    expect(toggle.previousElementSibling?.className).toBe('kart3d-zoom-out');

    toggle.click();
    await nextTick();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(pad()).not.toBeNull();
    // The next Tab after the rail comes to them.
    expect(host.querySelector('.kart3d-rail')!.nextElementSibling!.contains(pad())).toBe(true);
    expect(loadSettings()).toEqual({ ...before, pad: true });

    toggle.click();
    await nextTick();
    expect(pad()).toBeNull();
    expect(loadSettings()).toEqual(before);
});

it('gives each press to the map, and shows how the map stands', async () => {
    saveSettings({ ...loadSettings(), pad: true });
    const { pad, press, trip, tell } = setup();
    await press(nb['map.pad.up']);
    await press(nb['map.pad.right']);
    expect(trip.pan.mock.calls).toEqual([
        [0, -1],
        [1, 0],
    ]);
    await press(nb['map.pad.turn_left']);
    await press(nb['map.pad.north']);
    expect(trip.turn.mock.calls).toEqual([[1], [0]]);
    await press(nb['map.tools.zoom_in']);
    expect(trip.zoomBy.mock.calls).toEqual([[1]]);

    tell({ bearing: 45, atMinZoom: false, atMaxZoom: true });
    await nextTick();
    expect(pad()!.querySelector<HTMLElement>('.map-needle')!.style.rotate).toBe('-45deg');
    await press(nb['map.tools.zoom_in']);
    expect(trip.zoomBy).toHaveBeenCalledTimes(1);
});

it('leaves the rail as it was when the map goes', () => {
    saveSettings({ ...loadSettings(), pad: true });
    const { host, unwatch } = setup();
    unmountPages();
    expect(unwatch).toHaveBeenCalled();
    expect(host.querySelectorAll('button')).toHaveLength(3);
    expect(host.children).toHaveLength(1);
});
