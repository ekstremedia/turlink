// The GPX editor uses the real account binding when another tab reports who is signed in.
// Opening the map writes the current account ID. Unsaved changes must survive that update.
import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import '../../resources/js/components/TripView.vue';
import '../../resources/js/components/WalkImport.vue';
import '../../resources/js/gpx/file-editor';
import '../../resources/js/gpx/parse';
import '../../resources/js/route-library/RouteLibrary.vue';
import { rememberAccount, rememberAccountId, rememberedAccountId } from '../../resources/js/account';
import { idbStore } from '../../resources/js/gpx/storage';
import { coreUrl } from '../../resources/js/gpx/core-url';
import Gpx from '../../resources/js/pages/Gpx.vue';
import { mountPage, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);
// The dialog's own map needs a graphics card.
vi.mock('../../resources/js/route-library/PreviewMap.vue', () => ({
    default: { methods: { fit() {}, showPlace() {} }, render: () => null },
}));
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i18n: unknown) => i18n }));
const map = vi.hoisted(() => ({ cursors: [] as Array<{ fromGraph(metres: number): void }> }));
vi.mock('../../resources/js/map', () => ({
    startTripMap: ({ cursor }: { cursor: { fromGraph(metres: number): void } }) => {
        map.cursors.push(cursor);
        return {
            viewer: { getMap: () => null, onStyleLoad: () => () => {} },
            destroy: () => {},
            setTrack: () => {},
            setSuggestions: () => {},
            watchView: () => () => {},
            heightAt: async () => 1000,
            centre: () => ({ lon: 8.8, lat: 61.5 }),
        };
    },
}));

const reload = vi.fn();
const wasm = readFileSync('resources/wasm/turlink_core.wasm');
const id = '018f0000-0000-7000-8000-000000000001';
const route = {
    title: 'Coast',
    description: '',
    source: 'drawing',
    segments: [
        [
            [10, 60, 0],
            [10.01, 60, 25],
            [10.02, 60, 44],
        ],
    ],
    places: [],
};
const summary = { id, title: 'Coast', revision: 2, distance_m: 1100, updated_at: '2026-11-27T12:00:00Z' };
const walk = {
    uuid: '018f0000-0000-7000-8000-000000000002',
    access: 'owner',
    name: 'Skogstur',
    started_at_ms: 1_700_000_000_000,
    ended_at_ms: 1_700_000_600_000,
    totals: { point_count: 40, distance_m: 900 },
};
const me = () => Response.json({ user: { id: 7, username: 'kari' }, settings: {}, badges: {}, server_time: 1 });
/** What the account answers, by address. A test may put its own in. */
let answers: Record<string, () => Response | Promise<Response>>;

beforeEach(() => {
    answers = {
        '/account/me': me,
        '/account/route-plans': () => Response.json({ plans: [summary] }),
        [`/account/route-plans/${id}`]: () => Response.json({ id, revision: 2, route }),
        '/account/trips?limit=100': () => Response.json({ trips: [walk] }),
    };
    map.cursors.length = 0;
    vi.stubGlobal('indexedDB', new IDBFactory());
    // jsdom cannot reload the page. Check when the editor asks it to, alongside what it clears first.
    reload.mockClear();
    vi.stubGlobal('location', Object.assign(new URL(window.location.href), { reload }));
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
            url === coreUrl ? new Response(wasm) : (answers[url]?.() ?? Response.json({ version: 8 })),
        ),
    );
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
    };
    // Logged in, and the profile has said so: the hint is on, and no page has remembered an id yet.
    rememberAccount(true);
    expect(rememberedAccountId()).toBeNull();
});
afterEach(() => {
    unmountPages();
    localStorage.clear();
    delete document.documentElement.dataset.account;
    vi.unstubAllGlobals();
});

const status = (host: HTMLElement) => host.querySelector('[data-viewer="status"]')!.textContent;
/** How many points the route has now. The status line tells of the opening alone. */
const points = (host: HTMLElement) => host.querySelector('.trip-title .muted-line')?.textContent;
const press = (host: HTMLElement, selector: string) => host.querySelector<HTMLButtonElement>(selector)!.click();
const shows = (host: HTMLElement, selector: string) =>
    vi.waitFor(() => expect(host.querySelector(selector)).toBeTruthy(), { timeout: 3000 });
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

/** What this tab hears when the map in another one has read `/account/me` (`record/account.ts`). */
function mapOpenedBy(account: number) {
    rememberAccountId(account);
    window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id', newValue: String(account) }));
}

/** The page with "Coast" open from the account and its last point removed, which is not saved. */
async function changedRoute() {
    const host = mountPage(Gpx, { languages: [], tilesUrl: '/tiles' });
    press(host, '[data-open="library"]');
    await shows(host, '[data-testid="open-plan"]');
    press(host, '[data-testid="open-plan"]');
    await vi.waitFor(() => expect(status(host)).toContain('Coast'));
    await vi.waitFor(() => expect(map.cursors).toHaveLength(1));
    await shows(host, '[data-edit="toggle"][aria-pressed="true"]');
    map.cursors[0]!.fromGraph(500);
    await vi.waitFor(() =>
        expect(host.querySelector<HTMLButtonElement>('[data-edit="trim-end"]')!.disabled).toBe(false),
    );
    press(host, '[data-edit="trim-end"]');
    await vi.waitFor(() => expect(points(host)).toContain('2 punkter'));
    return host;
}
/** Whether the browser asks before it closes the tab. */
const warns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

describe('a route from the account with changes that are not saved', () => {
    async function refusedSave(message = 'api.error.unauthenticated') {
        const host = await changedRoute();
        answers[`/account/route-plans/${id}`] = () => Response.json({ message }, { status: 401 });
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
        await shows(host, '[data-testid="save-plan"]');
        press(host, '[data-testid="save-plan"]');
        await vi.waitFor(() => expect(host.textContent).not.toContain('Coast'));
        return host;
    }

    it('keeps unsaved edits private through expiry and saves them after the same person signs back in', async () => {
        const host = await refusedSave();
        expect(warns()).toBe(true);
        expect(reload).not.toHaveBeenCalled();
        expect(await idbStore().load()).toBeNull();
        expect(host.querySelector('a[href="/logg-inn"]')?.getAttribute('target')).toBe('_blank');

        rememberAccount(true);
        mapOpenedBy(7);
        await pause();
        expect(host.textContent).not.toContain('Coast');
        press(host, '[data-testid="resume-plan"]');
        await vi.waitFor(() => expect(points(host)).toContain('2 punkter'));
        expect(warns()).toBe(true);
        answers[`/account/route-plans/${id}`] = () => Response.json({ id, revision: 3, route });
        press(host, '[data-testid="save-plan"]');
        await vi.waitFor(() => expect(warns()).toBe(false));
        const sent = vi.mocked(fetch).mock.calls.at(-1)!;
        expect(sent[0]).toBe(`/account/route-plans/${id}`);
        const body = sent[1]?.body;
        if (typeof body !== 'string') throw new Error('Expected a JSON request body');
        expect(JSON.parse(body).route.segments[0]).toHaveLength(2);
    });

    it('keeps changes hidden after expiry in another tab until the account check succeeds', async () => {
        const host = await changedRoute();
        rememberAccount(false, 'expired');
        window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account', newValue: null }));
        await shows(host, '[data-testid="resume-plan"]');
        // The editor and its focus are gone: the question is where to go on.
        await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('.plan-locked h1')));
        answers['/account/me'] = () => Response.error();
        press(host, '[data-testid="resume-plan"]');
        await shows(host, '[role="alert"][tabindex]');
        expect(host.textContent).not.toContain('Coast');
        expect(warns()).toBe(true);
        rememberAccount(true);
        answers['/account/me'] = me;
        host.querySelector<HTMLElement>('[data-testid="resume-plan"]')!.focus();
        press(host, '[data-testid="resume-plan"]');
        await vi.waitFor(() => expect(points(host)).toContain('2 punkter'));
        await vi.waitFor(() => expect(document.activeElement?.closest('main.stage')).toBeTruthy());
        expect(warns()).toBe(true);
    });

    it('does not restore the expired route into another account, even with a stale matching hint', async () => {
        const host = await refusedSave();
        rememberAccount(true);
        mapOpenedBy(7);
        answers['/account/me'] = () => Response.json({ user: { id: 8 } });
        press(host, '[data-testid="resume-plan"]');
        await vi.waitFor(() => expect(warns()).toBe(false));
        expect(host.textContent).not.toContain('Coast');
        expect(host.querySelector('[data-testid="save-plan"]')).toBeNull();
        expect(reload).toHaveBeenCalledOnce();
    });

    it('retires a deleted account without offering to recover its edits', async () => {
        const host = await refusedSave('api.error.account_deleted');
        expect(host.querySelector('[data-testid="resume-plan"]')).toBeNull();
        expect(warns()).toBe(false);
        expect(reload).toHaveBeenCalledOnce();
    });

    it('uses the copy for the next save after a conflict', async () => {
        const host = await changedRoute();
        const save = async () => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
            await shows(host, '[data-testid="save-plan"]');
            press(host, '[data-testid="save-plan"]');
        };
        answers[`/account/route-plans/${id}`] = () => new Response(null, { status: 412 });
        await save();
        await shows(host, 'dialog[open] [role="alert"]');

        const copy = {
            id: '018f0000-0000-7000-8000-000000000009',
            revision: 1,
            route: { ...route, title: 'Copy', segments: [route.segments[0]!.slice(0, 2)] },
        };
        const title = host.querySelector<HTMLInputElement>('[data-testid="plan-title"]')!;
        title.value = 'Copy';
        title.dispatchEvent(new Event('input', { bubbles: true }));
        answers['/account/route-plans'] = () => Response.json(copy);
        press(host, '[data-testid="save-plan"]');
        await vi.waitFor(() => expect(status(host)).toContain('Copy'));
        expect(warns()).toBe(false);

        const target = `/account/route-plans/${copy.id}`;
        answers[target] = () => Response.json({ ...copy, revision: 2 });
        await save();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(target, expect.objectContaining({ method: 'PUT' })));
        const sent = vi.mocked(fetch).mock.calls.find(([url]) => url === target)!;
        const body = sent[1]?.body;
        if (typeof body !== 'string') throw new Error('Expected a JSON request body');
        expect(JSON.parse(body)).toMatchObject({ revision: 1, route: { title: 'Copy' } });
    });

    it('stays open, changes and all, when the map in another tab confirms the same person', async () => {
        const host = await changedRoute();
        expect(warns()).toBe(true);

        mapOpenedBy(7);
        await pause();

        expect(status(host)).toContain('Coast');
        expect(points(host)).toContain('2 punkter');
        expect(warns()).toBe(true);
        expect(reload).not.toHaveBeenCalled();
    });

    it('leaves the page when the other tab says that it is somebody else', async () => {
        const host = await changedRoute();

        mapOpenedBy(8);

        await vi.waitFor(() => expect(status(host)).toBe(''));
        expect(warns()).toBe(false);
        expect(reload).toHaveBeenCalledOnce();
    });

    it('leaves the page when the person signs out in the other tab, also after the map has confirmed them', async () => {
        const host = await changedRoute();
        mapOpenedBy(7);

        rememberAccount(false);
        window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account', newValue: null }));

        await vi.waitFor(() => expect(status(host)).toBe(''));
        expect(reload).toHaveBeenCalledOnce();
    });
});

describe('publishing while an edit is being made', () => {
    it('waits for the edit and takes it along', async () => {
        answers['/account/contributed-routes?for_submission=1'] = () =>
            Response.json({ open: true, terms: 'v1', routes: [] });
        answers[`/account/route-photos/for/plan/${id}`] = () => Response.json({ photos: [] });
        const host = await changedRoute();
        press(host, '[data-edit="undo"]');
        press(host, '[data-tool="submit"]');
        await shows(host, 'dialog[open] [data-testid="optional-trim"]');
        press(host, 'dialog[open] [data-testid="optional-trim"]');
        await shows(host, '[data-testid="publish-end"]');
        expect(host.querySelector<HTMLInputElement>('[data-testid="publish-end"]')!.value).toBe('2');
    });
});

describe('the list of recorded walks', () => {
    const list = 'dialog[open] [data-walk="row"]';

    it('stays open when the map in another tab confirms the same person', async () => {
        const host = mountPage(Gpx, { languages: [], tilesUrl: '/tiles' });
        press(host, '[data-open="walks"]');
        await shows(host, list);

        mapOpenedBy(7);
        await pause();

        expect(host.querySelector(list)!.textContent).toContain('Skogstur');
    });

    it.each(['/account/me', '/account/trips?limit=100'])(
        'opens when the map confirms the same person before %s has answered',
        async (slow) => {
            const { [slow]: reply } = answers;
            let answer = () => {};
            answers[slow] = () => new Promise((resolve) => (answer = () => resolve(reply!())));
            const host = mountPage(Gpx, { languages: [], tilesUrl: '/tiles' });
            press(host, '[data-open="walks"]');
            await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(slow, expect.anything()));

            mapOpenedBy(7);
            answer();

            await shows(host, list);
        },
    );
});

// A walk from the recorder can start at its owner's door. The editor opens all of it, and only the mark on the file says
// that its ends are hidden when it is shared.
describe('publishing a recorded walk by way of the editor', () => {
    const points = Array.from(
        { length: 41 },
        (_, i) => `<trkpt lat="60" lon="${10 + i * 0.002}"><ele>${i}</ele></trkpt>`,
    );
    const gpx = `<gpx version="1.1" creator="TurLink"><trk><name>Skogstur</name><trkseg>${points.join('')}</trkseg></trk></gpx>`;
    const by = (host: HTMLElement, name: string) =>
        host.querySelector<HTMLInputElement>(`dialog[open] [data-testid="${name}"]`);
    const track = { lon: [10, 10.08], lat: [60, 60], starts: [0] };

    beforeEach(() => {
        answers['/account/me'] = () =>
            Response.json({ user: { id: 7, username: 'kari' }, settings: { share_hide_ends_m: 500 } });
        answers[`/account/trips/${walk.uuid}?max_points=500`] = () => Response.json({ trip: walk, track });
        answers[`/account/trips/${walk.uuid}/gpx?plan=1`] = () =>
            new Response(gpx, { headers: { 'content-type': 'application/gpx+xml' } });
        answers['/account/contributed-routes?for_submission=1'] = () =>
            Response.json({ open: true, terms: 'v1', routes: [] });
    });

    /** How far into the line the publication starts and ends, in points. */
    async function publishes(host: HTMLElement) {
        press(host, '[data-tool="submit"]');
        await vi.waitFor(() => expect(by(host, 'route-next')).toBeTruthy(), { timeout: 3000 });
        return [Number(by(host, 'publish-start')?.value), Number(by(host, 'publish-end')?.value)];
    }

    it('hides what the account hides', async () => {
        const host = mountPage(Gpx, { languages: [], tilesUrl: '/tiles' });
        press(host, '[data-open="walks"]');
        await shows(host, 'dialog[open] [data-walk="import"]:not([disabled])');
        press(host, 'dialog[open] [data-walk="import"]');
        await vi.waitFor(() => expect(status(host)).toContain('Skogstur'));
        await shows(host, '[data-edit="toggle"][aria-pressed="true"]');
        // 500 m is a little over four of these legs.
        expect(await publishes(host)).toEqual([5, 35]);
    });

    it('lets a file from elsewhere be published whole', async () => {
        const host = mountPage(Gpx, { languages: [], tilesUrl: '/tiles' });
        const input = host.querySelector<HTMLInputElement>('#gpx-file')!;
        Object.defineProperty(input, 'files', { value: [new File([gpx], 'Skogstur.gpx')] });
        input.dispatchEvent(new Event('change'));
        await shows(host, '[data-tool="submit"]');
        expect(await publishes(host)).toEqual([NaN, NaN]);
        expect(by(host, 'submission-title')!.value).toBe('Skogstur');
    });

    it('remembers a walk that was saved as a plan in the account', async () => {
        const segments = [points.map((_, i) => [10 + i * 0.002, 60, i])];
        answers[`/account/route-plans/${id}`] = () =>
            Response.json({ id, revision: 2, route: { ...route, source: 'walk', segments } });
        answers[`/account/route-photos/for/plan/${id}`] = () => Response.json({ photos: [] });
        const host = mountPage(Gpx, { languages: [], tilesUrl: '/tiles' });
        press(host, '[data-open="library"]');
        await shows(host, '[data-testid="open-plan"]');
        press(host, '[data-testid="open-plan"]');
        await shows(host, '[data-edit="toggle"][aria-pressed="true"]');
        expect(await publishes(host)).toEqual([5, 35]);
    });
});
