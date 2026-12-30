// The editor's own layer menu on a synthetic kart3d rail. No real imagery or map is needed.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import GpxSatellite from '../../resources/js/components/GpxSatellite.vue';
import { SATELLITE_KEY } from '../../resources/js/record/satellite';
import { mountPage, nextTick, unmountPages } from './mount';

const style = { sources: { imagery: { type: 'raster', attribution: 'Esri – test' } } };

beforeEach(() => localStorage.clear());
afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

function setup() {
    const host = document.createElement('div');
    const rail = document.createElement('div');
    rail.className = 'kart3d-rail';
    const other = document.createElement('button');
    rail.append(other);
    host.append(rail);
    document.body.append(host);
    const setSatellite = vi.fn();
    const fetch = vi.fn(async () => Response.json(style));
    vi.stubGlobal('fetch', fetch);
    const panel = mountPage(GpxSatellite, { host, trip: { setSatellite } });
    const get = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="gpx-${id}"]`);
    const press = async (id: string) => {
        get(id)!.click();
        await nextTick();
    };
    return { rail, other, get, press, panel, setSatellite, fetch };
}

it('puts Layers first and dismisses the choices without requesting imagery or permission', async () => {
    const { rail, other, get, press, fetch } = setup();
    const layers = get('layers')!;
    expect(rail.querySelector('button')).toBe(layers);
    expect(layers.title).toBe(nb['map.layers.open']);
    expect(layers.getAttribute('aria-label')).toBe(layers.title);
    expect(layers.querySelector('svg path')).not.toBeNull();
    expect(layers.getAttribute('aria-expanded')).toBe('false');
    await press('layers');
    const menu = get('layers-menu')!;
    expect(layers.getAttribute('aria-controls')).toBe(menu.id);
    expect(layers.getAttribute('aria-expanded')).toBe('true');
    expect(get('outdoor')?.getAttribute('aria-pressed')).toBe('true');
    expect(get('satellite')?.getAttribute('aria-pressed')).toBe('false');
    expect(menu.textContent).toContain(nb['map.layers.satellite_notice']);
    expect(menu.querySelector('a')?.getAttribute('href')).toBe('/personvern#satellite');
    get('satellite')!.focus();
    get('satellite')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    expect(get('layers-menu')).toBeNull();
    expect(document.activeElement).toBe(layers);
    await press('layers');
    other.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await nextTick();
    expect(get('layers-menu')).toBeNull();
    await press('layers');
    get('outdoor')!.focus();
    other.focus();
    await nextTick();
    expect(get('layers-menu')).toBeNull();
    expect(document.activeElement).toBe(other);
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(SATELLITE_KEY)).toBeNull();
    unmountPages();
    expect([...rail.children]).toEqual([other]);
});

it('selects Satellite with one informed press and restores Outdoor and withdraws permission with one more', async () => {
    const { get, press, panel, setSatellite, fetch } = setup();
    await press('layers');
    await press('satellite');
    expect(document.querySelector('dialog')).toBeNull();
    expect(get('layers-menu')).toBeNull();
    expect(localStorage.getItem(SATELLITE_KEY)).toBe('yes');
    await vi.waitFor(() => expect(setSatellite).toHaveBeenCalledWith(style));
    expect(fetch.mock.calls).toEqual([['/map/satellite.json', { credentials: 'omit' }]]);
    expect(panel.textContent).toContain('Esri – test');
    await press('layers');
    expect(get('outdoor')?.getAttribute('aria-pressed')).toBe('false');
    expect(get('satellite')?.getAttribute('aria-pressed')).toBe('true');
    await press('satellite');
    expect(get('layers-menu')).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    await press('layers');
    await press('outdoor');
    expect(setSatellite).toHaveBeenLastCalledWith(null);
    expect(localStorage.getItem(SATELLITE_KEY)).toBeNull();
    expect(get('layers-menu')).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
});

it('starts on Outdoor even with permission, and a failed style can be retried from Layers', async () => {
    localStorage.setItem(SATELLITE_KEY, 'yes');
    const { get, press, panel, setSatellite, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await press('layers');
    expect(get('outdoor')?.getAttribute('aria-pressed')).toBe('true');
    expect(fetch).not.toHaveBeenCalled();
    await press('satellite');
    await vi.waitFor(() => expect(panel.textContent).toContain(nb['gpx.satellite.failed']));
    await press('layers');
    await press('satellite');
    await vi.waitFor(() => expect(setSatellite).toHaveBeenCalledWith(style));
    expect(fetch).toHaveBeenCalledTimes(2);
});
