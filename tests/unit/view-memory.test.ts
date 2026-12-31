// Returning to a map in this tab uses only a view that could have come from the address writer.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { rememberAccount } from '../../resources/js/account';
import { forgetMapView, VIEW_KEY } from '../../resources/js/map/forget-view';
import { readView, writeView } from '../../resources/js/map/view-link';
import { rememberedView, rememberView } from '../../resources/js/map/view-memory';

const bare = { search: '', hash: '' };
const view = readView('#14.2/61.5/8.8/25/42&-huts&-peaks&r=0000000000000000000001').view!;

beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

it('keeps the last camera, layers and public route, without any other words from the link', () => {
    expect(rememberedView(bare)).toBeNull();
    rememberView({ zoom: 8, lat: 60, lon: 10 }, {});
    const code = 'AbCdEfGhIjKlMnOpQrStUv';
    rememberView(readView(writeView(view) + '&find&walk=' + code).view!, { huts: false });
    expect(rememberedView(bare)).toEqual({ view, overlay: { huts: false } });
    expect(sessionStorage.getItem(VIEW_KEY)).not.toContain(code);
    expect(localStorage.length).toBe(0);
});

it('leaves every explicit fragment and query alone', () => {
    rememberView(view, {});
    for (const hash of ['#find', '#walk=AbCdEfGhIjKlMnOpQrStUv', '#13/61.5/8.8', '#broken'])
        expect(rememberedView({ ...bare, hash })).toBeNull();
    expect(rememberedView({ ...bare, search: '?r=' + view.route })).toBeNull();
    expect(rememberedView(bare)).toEqual({ view, overlay: {} });
});

const stored = (hash: string, overrides: string[] = []) => JSON.stringify({ generation: 0, hash, overrides });
it.each([
    'bad',
    stored('#99/61/8'),
    stored('#13/61/8&find'),
    stored('#13/61/8&walk=AbCdEfGhIjKlMnOpQrStUv'),
    stored('#13/61/8&old'),
    stored('#13/61/8', ['unknown']),
])('drops damaged or obsolete storage (%s)', (bad) => {
    sessionStorage.setItem(VIEW_KEY, bad);
    expect(rememberedView(bare)).toBeNull();
    expect(sessionStorage.getItem(VIEW_KEY)).toBeNull();
});

it('forgets on sign-out here or in another tab, but keeps a guest view across guest pages', () => {
    rememberView(view, {});
    rememberAccount(false);
    expect(rememberedView(bare)?.view).toEqual(view);
    rememberAccount(true);
    rememberView(view, {});
    const otherTab = sessionStorage.getItem(VIEW_KEY)!;
    rememberAccount(false);
    expect(sessionStorage.getItem(VIEW_KEY)).toBeNull();
    sessionStorage.setItem(VIEW_KEY, otherTab);
    expect(rememberedView(bare)).toBeNull();
    expect(sessionStorage.getItem(VIEW_KEY)).toBeNull();
});

it('works without storage when the browser refuses access', () => {
    const denied = () => {
        throw new DOMException('Denied', 'SecurityError');
    };
    vi.stubGlobal('sessionStorage', { getItem: denied, setItem: denied, removeItem: denied });
    rememberView(view, {});
    expect(rememberedView(bare)).toBeNull();
    forgetMapView();
});
