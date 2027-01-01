// The two trip pages in jsdom, over the REAL WebAssembly core and the real trip view (only the map, which needs WebGL, is a stand-in):
// `/turer/{uuid}`, the owner's page of one trip, and `/t/{code}`, the page of a share code. What each reads and with
// which credentials, what is on the page (the numbers, the bar's links, the sharer's name and what the share hides),
// that the view is READ-ONLY (no editing tools, no kept-copy line, no export), what a trip that is not there says, and
// the words in each language. The server's side of the same pages is `tests/trip_pages.rs`; the real browser's is
// `tests/browser/sharing.spec.ts`.
import { readFileSync } from 'node:fs';
import type { Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import * as device from '../../resources/js/record/store';
import { accountOwner } from '../../resources/js/record/types';
import { rememberAccount, rememberAccountId } from '../../resources/js/account';
import { coreUrl } from '../../resources/js/gpx/core-url';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import { tripViewSource } from '../../resources/js/gpx/trip-view';
import SharedTrip from '../../resources/js/pages/SharedTrip.vue';
import Trip from '../../resources/js/pages/Trip.vue';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { mountPage, nextTick, unmountPages } from './mount';
import { dismissDialog } from './dialog';

const map = vi.hoisted(() => ({ started: [] as Array<{ editing?: unknown; suggestions?: unknown[] }>, destroyed: 0 }));
vi.mock('../../resources/js/map', () => ({
    startTripMap: (options: { editing?: unknown; suggestions?: unknown[] }) => {
        map.started.push(options);
        return {
            destroy: () => void map.destroyed++,
            setTrack: () => {},
            setSuggestions: () => {},
            watchView: () => () => {},
            heightAt: async () => 1000,
            centre: () => ({ lon: 10, lat: 60 }),
        };
    },
}));

const wasm = readFileSync('resources/wasm/turlink_core.wasm');
const UUID = '0b6f6c2e-6a3b-4a43-9a53-6f3b2a1c9d10';
const CODE = 'ExampleCode0000000000x';
const LANGUAGES = [{ code: 'nb', name: 'Norsk bokmål', href: `/trips/${UUID}` }];

/** What the server answers for a trip of 41 points 50 m apart going north: the contract's columns (`docs/app-api.md`). */
function answer(name: string | null = 'Rundt vannet', points = 41) {
    const n = 41;
    return {
        // `totals.point_count` is the trip's own number of points: more than the track's when the server thinned the track.
        trip: {
            uuid: UUID,
            name,
            started_at_ms: 1_700_000_000_000,
            ended_at_ms: 1_700_000_600_000,
            totals: { point_count: points },
        },
        track: {
            count: n,
            t: Array.from({ length: n }, (_, i) => 1_700_000_000_000 + i * 15_000),
            lat: Array.from({ length: n }, (_, i) => 60 + (i * 50) / 111_195),
            lon: Array.from({ length: n }, () => 10),
            ele: Array.from({ length: n }, (_, i) => 500 + i),
            starts: [0],
        },
    };
}

/** What each address answers, and every request made: `[url, credentials]`. */
function serve(routes: Record<string, () => Response>) {
    const asked: Array<[string, RequestCredentials | undefined]> = [];
    const send = vi.fn(async (url: string, init?: RequestInit) => {
        asked.push([url, init?.credentials]);
        if (url === '/map/outdoor.json') return Response.json({ version: 8 });
        if (url === coreUrl) return new Response(wasm);
        const route = routes[url];
        return route ? route() : new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', send);
    return asked;
}

beforeEach(() => {
    forgetStyle();
    map.started.length = 0;
    map.destroyed = 0;
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});
afterEach(() => vi.unstubAllGlobals());

/** Lets the read, the core, the viewer and the dynamic import of the trip view finish. */
const settled = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 });
const q = (host: HTMLElement, selector: string) => host.querySelector<HTMLElement>(selector);
const byId = (host: HTMLElement, id: string) => q(host, `[data-testid="${id}"]`);

const ownerProps = (extra = {}) => ({
    languages: LANGUAGES,
    tilesUrl: '/tiles',
    trip: { uuid: UUID, name: 'Rundt vannet', ended: true },
    ...extra,
});
const sharedProps = (trip = {}, extra = {}) => ({
    languages: LANGUAGES,
    tilesUrl: '/tiles',
    code: CODE,
    trip: {
        name: 'Rundt vannet',
        owner: 'Kari',
        hidden_m: 200,
        gpx: false,
        too_short: false,
        own_view: false,
        ...trip,
    },
    ...extra,
});

describe("the owner's page of a trip, /trips/{uuid}", () => {
    it('reads the trip from the account with the session, opens it read-only and shows its numbers', async () => {
        const asked = serve({ [`/account/trips/${UUID}`]: () => Response.json(answer()) });

        const host = mountPage(Trip, ownerProps());
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

        expect(asked.filter(([url]) => url.includes('/account/'))).toEqual([[`/account/trips/${UUID}`, 'same-origin']]);
        expect(q(host, '#gpx-trip-title')!.textContent).toBe('Rundt vannet');
        // The numbers are the core's, over the track the server sent: 40 steps of 50 m.
        expect(q(host, '.work')!.textContent).toMatch(/Distanse\s*2\s*km/);
        // Read-only: the map was started without an editor, and there is no editing tool, no kept-copy line, no export.
        await settled(() => expect(map.started).toHaveLength(1));
        expect(map.started[0]!.editing).toBeUndefined();
        expect(map.started[0]!.suggestions).toEqual([]);
        for (const absent of [
            '[data-edit="toggle"]',
            '[data-keep]',
            '[data-tool="export"]',
            '[data-mode]',
            '.edit-tools',
            '[data-testid="gpx-smooth-note"]',
        ]) {
            expect(q(host, absent), absent).toBeNull();
        }
        expect(host.querySelector('.walk-contours')).toBeNull();
        expect(host.textContent).not.toContain(nb['gpx.open.privacy']);
    });

    it('has the name of the walk as its title, also after the owner gave it another', async () => {
        document.title = 'Rundt vannet · TurLink';
        serve({ [`/account/trips/${UUID}`]: () => Response.json(answer('Over åsen')) });
        mountPage(Trip, ownerProps());
        await settled(() => expect(document.title).toBe('Over åsen · TurLink'));
    });

    it("has the bar's links, a download of the server's own GPX and the way to the map, in the page's language", async () => {
        serve({ [`/account/trips/${UUID}`]: () => Response.json(answer()) });

        const host = mountPage(Trip, ownerProps(), { locale: 'en', messages: en });

        expect(byId(host, 'trip-gpx')!.getAttribute('href')).toBe(`/account/trips/${UUID}/gpx`);
        expect(byId(host, 'trip-map')!.getAttribute('href')).toBe('/en/kart/');
        expect(byId(host, 'trip-share')!.textContent!.trim()).toBe('Share');
    });

    it('offers publication directly next to sharing only for a finished walk owned by this account', async () => {
        serve({ [`/account/trips/${UUID}`]: () => Response.json(answer()) });
        const host = mountPage(Trip, ownerProps({ viewerId: 7 }), { locale: 'en', messages: en });
        expect(byId(host, 'trip-stats')!.getAttribute('aria-checked')).toBe('true');
        const button = byId(host, 'contribute-walk')!;
        expect(button.closest('header')).toBeTruthy();
        expect(host.querySelectorAll('[data-testid="contribute-walk"]')).toHaveLength(1);
        expect(button.getAttribute('aria-label')).toBe(en['gpx.picture.submit']);
        expect(byId(host, 'trip-share')).not.toBeNull();
    });

    it('offers neither the file nor a share of a trip without a point', async () => {
        serve({
            [`/account/trips/${UUID}`]: () =>
                Response.json({ ...answer(), track: { count: 0, t: [], lat: [], lon: [], ele: [], starts: [] } }),
        });
        const host = mountPage(Trip, ownerProps());
        await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());
        expect(byId(host, 'trip-gpx')).toBeNull();
        expect(byId(host, 'trip-share')).toBeNull();
        expect(byId(host, 'contribute-walk')).toBeNull();
        expect(byId(host, 'trip-map')).not.toBeNull();
    });

    it('shows full walking totals on a thinned track and offers weight when steps and calories are unknown', async () => {
        const walk = { distance_m: 7350, moving_s: 3840, steps: null, ascent_m: 0, active_kcal: null };
        const asked = serve({ [`/account/trips/${UUID}`]: () => Response.json({ ...answer('Loop', 52_000), walk }) });
        const host = mountPage(Trip, ownerProps({ viewerId: 7 }), { locale: 'en', messages: en });
        await settled(() => expect(byId(host, 'trip-walk-summary')).not.toBeNull());
        const numbers = byId(host, 'trip-walk-summary')!;
        expect([...numbers.querySelectorAll('strong')].map((el) => el.textContent)).toEqual([
            '7.35 km',
            '1 h 4 min',
            en['stats.unknown'],
            '0 m',
        ]);
        expect(q(host, '.stats-choice a')?.getAttribute('href')).toBe('/en/profil#body-measurements');
        expect(asked.filter(([url]) => url.includes('/account/'))).toHaveLength(1);
    });

    it('removes displayed owner geometry when another tab changes generation with the picker closed', async () => {
        rememberAccount(true);
        rememberAccountId(7);
        try {
            const walk = { distance_m: 1530, moving_s: 752, steps: 0, ascent_m: null, active_kcal: 68 };
            serve({ [`/account/trips/${UUID}`]: () => Response.json({ ...answer(), walk }) });
            const host = mountPage(Trip, ownerProps({ viewerId: 7 }));
            await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
            expect(byId(host, 'trip-walk-summary')?.textContent).toContain('≈ 68 kcal');
            expect(byId(host, 'trip-walk-summary')?.textContent).toContain(nb['stats.steps'] + '0');
            expect(q(host, '.stats-choice a')).toBeNull();
            rememberAccount(false);
            window.dispatchEvent(new Event('storage'));
            await nextTick();
            expect(q(host, '#gpx-trip-title')).toBeNull();
            expect(byId(host, 'trip-walk-summary')).toBeNull();
            expect(byId(host, 'trip-gpx')).toBeNull();
            expect(byId(host, 'trip-share')).toBeNull();
            expect(byId(host, 'contribute-walk')).toBeNull();
        } finally {
            localStorage.clear();
        }
    });
    it('keeps the form for publishing a route when the map in another tab confirms the same person', async () => {
        rememberAccount(true);
        const inbox = '/account/contributed-routes?for_submission=1';
        try {
            const asked = serve({
                [`/account/trips/${UUID}`]: () => Response.json(answer()),
                '/account/me': () => Response.json({ user: { id: 7, username: 'kari' } }),
                '/community-texts': () => Response.json(nb),
                [inbox]: () => Response.json({ open: false, terms: 'v1', routes: [] }),
            });
            const host = mountPage(Trip, ownerProps({ viewerId: 7 }));
            await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
            byId(host, 'contribute-walk')!.click();
            await settled(() => expect(asked.map(([url]) => url)).toContain(inbox));

            rememberAccountId(7);
            window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id', newValue: '7' }));
            await new Promise((resolve) => setTimeout(resolve, 50));

            expect(q(host, '[data-trip-page="gone"]')).toBeNull();
            expect(q(host, '#gpx-trip-title')).not.toBeNull();
            expect(q(host, 'dialog[open]')).not.toBeNull();
        } finally {
            localStorage.clear();
        }
    });
    it.each(['trip', 'sheet'])('cleans only the proven owner when the %s sees deletion', async (where) => {
        rememberAccount(true);
        rememberAccountId(7);
        const store = device.memoryStore();
        const remove = vi.spyOn(store, 'removeOwner');
        const open = vi.spyOn(device, 'idbStore').mockResolvedValue(store);
        const gone = () => Response.json({ message: 'api.error.account_deleted' }, { status: 401 });
        try {
            serve({
                [`/account/trips/${UUID}`]: () => (where === 'trip' ? gone() : Response.json(answer())),
                [`/account/trips/${UUID}/shares`]: gone,
                '/account/me': () => Response.json({ user: { id: 7 } }),
                '/account/friends': () => Response.json({ friendships: [] }),
                '/account/updates': () => new Response(null, { status: 204 }),
            });
            const host = mountPage(Trip, ownerProps({ viewerId: 7 }));
            if (where === 'sheet') {
                await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
                byId(host, 'trip-share')!.click();
            }
            await settled(() => expect(remove).toHaveBeenCalledExactlyOnceWith(accountOwner(7)));
            expect(byId(host, 'share-sheet')).toBeNull();
            expect(byId(host, 'trip-gpx')).toBeNull();
            expect(q(host, '#gpx-trip-title')).toBeNull();
            expect(q(host, '[data-trip-page="gone"]')).not.toBeNull();
        } finally {
            open.mockRestore();
            localStorage.clear();
        }
    });

    it("opens the share sheet from its button, and the sheet asks for the trip's shares", async () => {
        const asked = serve({
            [`/account/trips/${UUID}`]: () => Response.json(answer()),
            [`/account/trips/${UUID}/shares`]: () => Response.json({ shares: [] }),
            '/account/me': () => Response.json({ settings: {} }),
        });
        const host = mountPage(Trip, ownerProps());
        expect(byId(host, 'share-sheet')).toBeNull();
        byId(host, 'trip-share')!.focus();
        await settled(() => expect(byId(host, 'share-sheet')?.closest('dialog')?.open).toBe(false));
        expect(asked.map(([url]) => url)).not.toContain(`/account/trips/${UUID}/shares`);
        byId(host, 'trip-share')!.click();
        await nextTick();
        expect(byId(host, 'share-sheet')!.closest('dialog')!.open).toBe(true);
        await settled(() => expect(asked.map(([url]) => url)).toContain(`/account/trips/${UUID}/shares`));
    });

    it('opens #share on arrival and reuses its draft immediately after dismissal', async () => {
        const original = location.href;
        try {
            history.replaceState(null, '', '#share');
            serve({
                [`/account/trips/${UUID}`]: () => Response.json(answer()),
                [`/account/trips/${UUID}/shares`]: () => Response.json({ shares: [] }),
                '/account/me': () => Response.json({ settings: {} }),
            });
            const host = mountPage(Trip, ownerProps());
            await settled(() => expect(byId(host, 'share-gpx')).not.toBeNull());
            byId(host, 'share-gpx')!.click();
            const dialog = byId(host, 'share-sheet')!.closest('dialog')!;
            dismissDialog(dialog, 'escape');
            await nextTick();
            expect(location.hash).toBe('');
            byId(host, 'trip-share')!.click();
            await settled(() => expect((byId(host, 'share-gpx') as HTMLInputElement)?.checked).toBe(true));
            expect(byId(host, 'share-sheet')!.closest('dialog')).toBe(dialog);
        } finally {
            history.replaceState(null, '', original);
        }
    });

    it('offers another attempt if the sheet could not be loaded', async () => {
        const requested = vi.fn(() => {
            throw new Error('offline');
        });
        vi.doMock('../../resources/js/components/ShareSheet.vue', requested);
        const asked = serve({
            [`/account/trips/${UUID}`]: () => Response.json(answer()),
            [`/account/trips/${UUID}/shares`]: () => Response.json({ shares: [] }),
            '/account/me': () => Response.json({ settings: {} }),
        });
        const host = mountPage(Trip, ownerProps());
        try {
            byId(host, 'trip-share')!.click();
            await settled(() => expect(host.textContent).toContain(nb['share.sheet.load_failed_all']));
            expect(byId(host, 'trip-share')!.textContent).toBe(nb['share.sheet.retry']);
            expect(asked.map(([url]) => url)).not.toContain(`/account/trips/${UUID}/shares`);
        } finally {
            vi.doUnmock('../../resources/js/components/ShareSheet.vue');
        }
        byId(host, 'trip-share')!.click();
        await settled(() => expect(byId(host, 'share-make')).not.toBeNull());
        expect(host.textContent).not.toContain(nb['share.sheet.load_failed_all']);
    });

    it('does not offer the sheet for a trip still being recorded, and says why', async () => {
        serve({ [`/account/trips/${UUID}`]: () => Response.json(answer()) });

        const host = mountPage(Trip, ownerProps({ viewerId: 7, trip: { uuid: UUID, name: null, ended: false } }));

        expect(byId(host, 'trip-share')).toBeNull();
        expect(byId(host, 'contribute-walk')).toBeNull();
        expect(byId(host, 'share-sheet')).toBeNull();
        expect(byId(host, 'trip-stats')).toBeNull();
        expect(byId(host, 'trip-running')!.textContent).toBe(nb['trip.page.running']);
    });

    it('says the trip is gone (a trip deleted while the page was open) and loads none of the view or the map', async () => {
        const asked = serve({});

        const host = mountPage(Trip, ownerProps());
        await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());

        expect(q(host, 'h1')!.textContent).toBe(nb['trip.page.gone']);
        expect(q(host, 'main .walk-contours')).not.toBeNull();
        expect(asked.map(([url]) => url)).not.toContain('/map/outdoor.json');
        expect(asked.map(([url]) => url)).not.toContain(coreUrl);
        expect(map.started).toEqual([]);
    });

    it('says it could not show a trip that fails to read, in an alert, and a trip with no point is said to have none', async () => {
        serve({ [`/account/trips/${UUID}`]: () => new Response('{}', { status: 500 }) });
        const failed = mountPage(Trip, ownerProps());
        await settled(() => expect(q(failed, '[role="alert"] p')).not.toBeNull());
        expect(q(failed, '[role="alert"] p')!.textContent).toBe(nb['trip.page.failed']);
        expect(q(failed, 'main .walk-contours')).not.toBeNull();

        serve({
            [`/account/trips/${UUID}`]: () =>
                Response.json({ ...answer(), track: { count: 0, t: [], lat: [], lon: [], ele: [], starts: [] } }),
        });
        const empty = mountPage(Trip, ownerProps());
        await settled(() => expect(q(empty, '[data-trip-page="gone"] h1')).not.toBeNull());
        expect(q(empty, '[data-trip-page="gone"] h1')!.textContent).toBe(nb['trip.page.empty']);
        expect(q(empty, 'main .walk-contours')).not.toBeNull();
    });
});

describe('a trip the server thinned (more than 20,000 points)', () => {
    // The server answers a track of at most 20,000 points by default; the numbers on the page are the core's over THAT track, so a
    // page that says nothing would show a distance that is a little short of the trip's own, and nobody would know why.
    const thinned = () => answer('Rundt vannet', 52_000);

    it("says in one line, on the owner's page, that the numbers come from a simplified track, with both counts", async () => {
        serve({ [`/account/trips/${UUID}`]: () => Response.json(thinned()) });

        const host = mountPage(Trip, ownerProps());
        await settled(() => expect(byId(host, 'trip-simplified')).not.toBeNull());

        expect(byId(host, 'trip-simplified')!.textContent).toMatch(/forenklet spor/);
        expect(byId(host, 'trip-simplified')!.textContent).toMatch(/41\D+52\s000/);
        // It is part of the trip view's own region, not an alert: the numbers are right for what is shown.
        expect(byId(host, 'trip-simplified')!.getAttribute('role')).toBeNull();
    });

    it("says it on a code's page too, from the cut trip's count", async () => {
        serve({ [`/api/shared/${CODE}`]: () => Response.json(thinned()) });

        const host = mountPage(SharedTrip, sharedProps(), { locale: 'en', messages: en });
        await settled(() => expect(byId(host, 'trip-simplified')).not.toBeNull());

        expect(byId(host, 'trip-simplified')!.textContent).toBe(
            'The numbers are worked out from a simplified track: 41 of 52,000 points.',
        );
    });

    it.each([
        ['a trip the server sent whole', 41],
        ['an answer that has fewer points than the track (cannot be, and is not worth a sentence)', 10],
    ])('says nothing for %s', async (_what, points) => {
        serve({ [`/account/trips/${UUID}`]: () => Response.json(answer('Rundt vannet', points)) });

        const host = mountPage(Trip, ownerProps());
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

        expect(byId(host, 'trip-simplified')).toBeNull();
    });

    it('says nothing when the answer does not tell the trip’s own count', async () => {
        const body = answer();
        delete (body.trip as { totals?: unknown }).totals;
        serve({ [`/account/trips/${UUID}`]: () => Response.json(body) });

        const host = mountPage(Trip, ownerProps());
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

        expect(byId(host, 'trip-simplified')).toBeNull();
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])('has the sentence in the language of the page (%s)', async (locale, messages) => {
        serve({ [`/account/trips/${UUID}`]: () => Response.json(thinned()) });

        const host = mountPage(Trip, ownerProps(), { locale, messages });
        await settled(() => expect(byId(host, 'trip-simplified')).not.toBeNull());

        const text = byId(host, 'trip-simplified')!.textContent!;
        expect(text).not.toContain('{');
        expect(text).not.toContain('trip.page.simplified');
        expect(text).toMatch(/52\D?000/);
    });
});

describe('the page of a share code, /t/{code}', () => {
    const readCode = () => ({ [`/api/shared/${CODE}`]: () => Response.json(answer()) });

    it('reads the cut trip with NO credentials, and shows the sharer, what is hidden and the trip, read-only', async () => {
        const asked = serve(readCode());

        const host = mountPage(SharedTrip, sharedProps());
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

        expect(byId(host, 'trip-stats')).toBeNull();
        // No cookie goes with the read: a signed-in visitor opening a link reads what anyone does.
        expect(asked.filter(([url]) => url.startsWith('/api/'))).toEqual([[`/api/shared/${CODE}`, 'omit']]);
        expect(q(host, '#shared-owner')!.textContent).toBe('Delt av Kari');
        expect(q(host, '#shared-hidden-note')!.textContent!.trim()).toBe(
            'De første og siste 200 m av turen er skjult.',
        );
        await settled(() => expect(map.started).toHaveLength(1));
        expect(map.started[0]!.editing).toBeUndefined();
        for (const absent of ['[data-edit="toggle"]', '[data-keep]', '[data-tool="export"]', '[data-mode]']) {
            expect(q(host, absent), absent).toBeNull();
        }
        // The page never sends the browser the account's own routes.
        expect(asked.some(([url]) => url.startsWith('/account'))).toBe(false);
    });

    it('offers "Walk the same trip" as a link to the map that follows this code, with the language\'s prefix', async () => {
        serve(readCode());

        const nbPage = mountPage(SharedTrip, sharedProps());
        const enPage = mountPage(SharedTrip, sharedProps(), { locale: 'en', messages: en });

        expect(q(nbPage, '#shared-walk-same')!.getAttribute('href')).toBe(`/kart/#walk=${CODE}`);
        expect(q(enPage, '#shared-walk-same')!.getAttribute('href')).toBe(`/en/kart/#walk=${CODE}`);
        expect(q(enPage, '#shared-walk-same')!.textContent!.trim()).toBe('Walk the same trip');
    });

    it('offers "Walk the same trip" and the file only while there is a trip to walk: not when the cut leaves nothing, nor once the code is dead', async () => {
        serve({});
        const tooShort = mountPage(SharedTrip, sharedProps({ too_short: true, gpx: true }));
        expect(q(tooShort, '#shared-walk-same')).toBeNull();
        expect(q(tooShort, '#shared-gpx')).toBeNull();

        // The page that is open when the code is withdrawn: the link is there while it reads, gone with the trip.
        const dying = mountPage(SharedTrip, sharedProps());
        expect(q(dying, '#shared-walk-same')).not.toBeNull();
        await settled(() => expect(q(dying, '[data-trip-page="gone"]')).not.toBeNull());
        expect(q(dying, '#shared-walk-same')).toBeNull();

        // A trip with no point to show has no route to follow either.
        serve({
            [`/api/shared/${CODE}`]: () =>
                Response.json({
                    ...answer(),
                    track: answer().track && { count: 0, t: [], lat: [], lon: [], ele: [], starts: [] },
                }),
        });
        const empty = mountPage(SharedTrip, sharedProps({ gpx: true }));
        await settled(() => expect(q(empty, '[data-trip-page="gone"]')).not.toBeNull());
        expect(q(empty, '#shared-walk-same')).toBeNull();
        expect(q(empty, '#shared-gpx')).toBeNull();
    });

    it("has the GPX link only where the share allows it, and it is the code's own route", async () => {
        serve(readCode());

        const without = mountPage(SharedTrip, sharedProps({ gpx: false }));
        const allowed = mountPage(SharedTrip, sharedProps({ gpx: true }));

        expect(q(without, '#shared-gpx')).toBeNull();
        expect(q(allowed, '#shared-gpx')!.getAttribute('href')).toBe(`/api/shared/${CODE}/gpx`);
    });

    it('says nothing of hidden ends when the share hides none', async () => {
        serve(readCode());

        const host = mountPage(SharedTrip, sharedProps({ hidden_m: 0 }));

        expect(q(host, '#shared-hidden-note')).toBeNull();
    });

    it('shows no view and asks for no track when the cut leaves nothing, and says so', async () => {
        const asked = serve(readCode());

        const host = mountPage(SharedTrip, sharedProps({ too_short: true }));
        await nextTick();

        expect(q(host, '#shared-too-short')!.textContent).toBe(nb['share.page.too_short']);
        expect(q(host, 'main .walk-contours')).not.toBeNull();
        expect(q(host, '.work')).toBeNull();
        expect(asked.map(([url]) => url)).not.toContain(`/api/shared/${CODE}`);
        // The page still has its one heading.
        expect(q(host, 'h1')!.textContent).toBe('Rundt vannet');
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])(
        'says the server\'s own "no longer available" for a code withdrawn while the page is open (%s)',
        async (locale, messages) => {
            const asked = serve({});

            const host = mountPage(SharedTrip, sharedProps(), { locale, messages });
            await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());

            expect(q(host, '[data-trip-page="gone"] h1')!.textContent).toBe(messages['share.page.unavailable_title']);
            expect(q(host, 'main .walk-contours')).not.toBeNull();
            expect(q(host, '[data-trip-page="gone"]')!.textContent).toContain(messages['share.page.unavailable']);
            const home = q(host, '[data-trip-page="gone"] a')!;
            expect(home.textContent).toBe(messages['share.page.home']);
            expect(home.getAttribute('href')).toBe(locale === 'nb' ? '/' : `/${locale}`);
            expect(asked.map(([url]) => url)).not.toContain(coreUrl);
            expect(map.started).toEqual([]);
        },
    );

    describe('while it is open', () => {
        const STATUS = `/api/shared/${CODE}/status`;
        const status = (code: number, left?: number) => () =>
            new Response(null, {
                status: code,
                headers: left === undefined ? {} : { 'X-Share-Remaining-Ms': String(left) },
            });
        /** The visitor comes back to the tab, which is when the page asks at once. */
        const shownAgain = () => void document.dispatchEvent(new Event('visibilitychange'));
        /** The answer to it has been dealt with. */
        const answered = () => new Promise((done) => setTimeout(done));
        const timesAsked = (asked: Array<[string, unknown]>) => asked.filter(([url]) => url === STATUS).length;
        /** Nothing of the trip is on the page: only that it is gone, in the words of the server's own page. */
        function expectGone(host: HTMLElement) {
            expect(q(host, '[data-trip-page="gone"] h1')!.textContent).toBe(nb['share.page.unavailable_title']);
            expect(host.querySelectorAll('h1')).toHaveLength(1);
            for (const absent of [
                '#gpx-trip-title',
                '[data-total]',
                '[data-map="host"]',
                '.work',
                '#shared-walk-same',
                '#shared-gpx',
                '#shared-owner',
                '#shared-hidden-note',
                '#shared-too-short',
            ])
                expect(q(host, absent), absent).toBeNull();
            for (const word of ['Rundt vannet', 'Kari']) expect(host.innerHTML).not.toContain(word);
        }

        it('goes with everything it shows when the link is withdrawn, and asks no more', async () => {
            const routes: Record<string, () => Response> = { ...readCode(), [STATUS]: status(204) };
            const asked = serve(routes);
            const host = mountPage(SharedTrip, sharedProps({ gpx: true }));
            await settled(() => expect(map.started).toHaveLength(1));
            expect(timesAsked(asked)).toBe(0);

            shownAgain();
            await settled(() => expect(timesAsked(asked)).toBe(1));
            expect(asked.find(([url]) => url === STATUS)).toEqual([STATUS, 'omit']);
            for (const silent of [status(500), status(429)]) {
                await answered();
                routes[STATUS] = silent;
                shownAgain();
            }
            await answered();
            expect(timesAsked(asked)).toBe(3);
            expect(q(host, '#gpx-trip-title')).not.toBeNull();
            expect(q(host, '#shared-gpx')).not.toBeNull();

            routes[STATUS] = status(404);
            shownAgain();
            await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());
            expectGone(host);
            expect(map.destroyed).toBe(1);
            shownAgain();
            await answered();
            expect(timesAsked(asked)).toBe(4);
        });

        it('goes when the end that is known now comes, without a word from the server', async () => {
            const routes: Record<string, () => Response> = { ...readCode(), [STATUS]: status(204, 40) };
            serve(routes);
            const host = mountPage(SharedTrip, sharedProps());
            await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

            shownAgain();
            await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());
            expectGone(host);
        });

        it.each([
            ['withdrawn', status(404)],
            ['ended', status(204, 40)],
        ])('goes also when it only says that the trip is too short, once the link is %s', async (_what, answers) => {
            const asked = serve({ [STATUS]: answers });

            const host = mountPage(SharedTrip, sharedProps({ too_short: true }));

            // The page read no track that would have told it when the link ends, so it asks at once.
            expect(q(host, '#shared-too-short')).not.toBeNull();
            expect(timesAsked(asked)).toBe(1);
            await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());
            expectGone(host);
            expect(asked.map(([url]) => url)).not.toContain(`/api/shared/${CODE}`);
        });

        it.each([
            ['runs out', 204, 40],
            ['has run out', 404, undefined],
        ])('stays before its owner in the apps when the code that opened it %s', async (_when, now, left) => {
            const asked = serve({
                [`/api/shared/${CODE}`]: () =>
                    Response.json(answer(), { headers: { 'X-Share-Remaining-Ms': String(left ?? 1) } }),
                [STATUS]: status(now, left),
            });
            const host = mountPage(SharedTrip, sharedProps({ hidden_m: 0, own_view: true }));
            await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

            shownAgain();
            await new Promise((done) => setTimeout(done, 60));
            expect(q(host, '#gpx-trip-title')!.textContent).toBe('Rundt vannet');
            expect(q(host, '[data-trip-page="gone"]')).toBeNull();
            // Nobody can withdraw it, so nothing is asked.
            expect(timesAsked(asked)).toBe(0);
        });

        it('asks no more once the page is left', async () => {
            const asked = serve({ ...readCode(), [STATUS]: status(204) });
            const host = mountPage(SharedTrip, sharedProps());
            await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

            unmountPages();
            shownAgain();
            expect(timesAsked(asked)).toBe(0);
        });
    });

    it('says it could not show a trip that fails to read, without saying why', async () => {
        serve({ [`/api/shared/${CODE}`]: () => new Response('{}', { status: 503 }) });

        const host = mountPage(SharedTrip, sharedProps());
        await settled(() => expect(q(host, '[role="alert"] p')).not.toBeNull());

        expect(q(host, '[role="alert"] p')!.textContent).toBe(nb['share.page.failed']);
        expect(q(host, '[data-trip-page="gone"]')).toBeNull();
    });
});

describe('a trip page that could not show its trip', () => {
    const PAGES = [
        { what: 'the owner’s page', url: `/account/trips/${UUID}`, said: nb['trip.page.failed'] },
        { what: 'a code’s page', url: `/api/shared/${CODE}`, said: nb['share.page.failed'] },
    ];
    const mount = (url: string) =>
        url.startsWith('/account') ? mountPage(Trip, ownerProps()) : mountPage(SharedTrip, sharedProps());
    const retry = (host: HTMLElement) => byId(host, 'trip-retry');
    const online = () => void window.dispatchEvent(new Event('online'));
    const reads = (asked: Array<[string, unknown]>, url: string) => asked.filter(([one]) => one === url).length;
    afterEach(() => vi.restoreAllMocks());

    /** A page whose first read is lost, on the error; what it answers from then on is the test's. */
    async function lost(
        url: string,
        first: () => Response = () => {
            throw new TypeError('Failed to fetch');
        },
    ) {
        const routes = { [url]: first };
        const asked = serve(routes);
        const host = mount(url);
        await settled(() => expect(retry(host)).not.toBeNull());
        return { host, routes, asked };
    }

    it.each(PAGES)('has a button that reads it again: $what', async ({ url, said }) => {
        const { host, routes, asked } = await lost(url);
        expect(q(host, '[role="alert"] p')!.textContent).toBe(said);

        routes[url] = () => Response.json(answer());
        const button = retry(host)!;
        button.click();
        // Pressed twice, and the network comes back at the same moment: still one read.
        button.click();
        online();
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
        expect(reads(asked, url)).toBe(2);
        expect(q(host, '[role="alert"] p')).toBeNull();
        expect(retry(host)).toBeNull();
    });

    it.each(PAGES)('reads it again by itself when the network is back: $what', async ({ url }) => {
        const { host, routes } = await lost(url, () => new Response('{}', { status: 502 }));
        routes[url] = () => Response.json(answer());
        online();
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
        expect(q(host, '[role="alert"] p')).toBeNull();
    });

    it('offers the button again when the next read is lost too, and stops at a trip that has gone meanwhile', async () => {
        const url = PAGES[1]!.url;
        const { host, routes } = await lost(url);
        retry(host)!.click();
        await nextTick();
        expect(retry(host)).toBeNull();
        await settled(() => expect(retry(host)).not.toBeNull());

        routes[url] = () => new Response('{}', { status: 404 });
        retry(host)!.click();
        await settled(() => expect(q(host, '[data-trip-page="gone"]')).not.toBeNull());
        expect(retry(host)).toBeNull();
    });

    it('asks nothing when the network is back and the trip is there, nor once the page is left', async () => {
        const url = `/api/shared/${CODE}`;
        const asked = serve({ [url]: () => Response.json(answer()) });
        const host = mountPage(SharedTrip, sharedProps());
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
        online();
        await nextTick();
        expect(reads(asked, url)).toBe(1);

        unmountPages();
        const left = await lost(url);
        unmountPages();
        online();
        await nextTick();
        expect(reads(left.asked, url)).toBe(1);
    });

    it('asks nothing for an account that has signed out in another tab', async () => {
        rememberAccount(true);
        rememberAccountId(7);
        try {
            const url = `/account/trips/${UUID}`;
            const asked = serve({ [url]: () => new Response('{}', { status: 503 }) });
            const host = mountPage(Trip, ownerProps({ viewerId: 7 }));
            await settled(() => expect(retry(host)).not.toBeNull());
            rememberAccount(false);
            window.dispatchEvent(new Event('storage'));
            await nextTick();
            online();
            await nextTick();
            expect(reads(asked, url)).toBe(1);
            expect(retry(host)).toBeNull();
        } finally {
            localStorage.clear();
        }
    });

    it.each(PAGES)('fetches only the view again when that is what was lost: $what', async ({ url, said }) => {
        const load = vi.spyOn(tripViewSource, 'load').mockRejectedValue(new TypeError('Failed to fetch'));
        const asked = serve({ [url]: () => Response.json(answer()) });
        const host = mount(url);
        await settled(() => expect(retry(host)).not.toBeNull());
        // These pages have no file that could be opened again.
        expect(q(host, '[role="alert"] p')!.textContent).toBe(said);
        expect(reads(asked, url)).toBe(1);

        let arrive = () => {};
        load.mockImplementation(async () => {
            await new Promise<void>((done) => (arrive = done));
            return { default: (await import('../../resources/js/components/TripView.vue')).default as Component };
        });
        retry(host)!.click();
        await nextTick();
        // A slow answer is waited for in so many words, not with an empty page.
        expect(q(host, '[data-trip-page="status"]')!.textContent).toBe(q(host, 'h1')!.textContent!.trim());
        expect(q(host, '[data-trip-page="status"]')!.textContent).not.toBe('');
        expect(retry(host)).toBeNull();
        arrive();
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
        expect(q(host, '[data-trip-page="status"]')!.textContent).toBe('');
        expect(q(host, '[role="alert"] p')).toBeNull();
        expect(reads(asked, url)).toBe(1);
    });
});

// Each page is sent only the texts a READ-ONLY trip view shows (not the editor's, the export's or the file picker's 200-odd `gpx.`
// texts, nor a drawn route's). The server's choice is its `messages(&[...])` prefixes less `DRAWN_ROUTE_TEXTS`; this reads both
// from the Rust files and gives the page exactly those, in the page's own mount, then asks which keys the page and the real trip
// view looked up. The key check in `tests/i18n_keys.test.mjs` follows only static imports, and the trip view is a lazy chunk, so
// it is this test that keeps the narrow lists honest: a key the lists forget would show on the page as the key itself.
describe('the texts the server sends each trip page', () => {
    const quoted = (list: string) => [...list.matchAll(/"([^"]*)"/g)].map((one) => one[1]!);
    /** The keys under those prefixes that both handlers leave out, read from the list's source. */
    const withheld = quoted(
        /const DRAWN_ROUTE_TEXTS[^=]*=\s*\[([^\]]*)\]/.exec(
            readFileSync('src/http/handlers/trip_pages.rs', 'utf8'),
        )![1]!,
    );
    /** The prefixes the handler passes as the page's `messages`, read from its source. */
    const sentBy = (file: string): string[] => {
        const call = /messages\s*=>\s*without_drawn_route_texts\(\s*locale\.messages\(\s*&\[([^\]]*)\]/.exec(
            readFileSync(file, 'utf8'),
        );
        if (!call) throw new Error(`${file} sends no messages without the drawn route's`);
        return quoted(call[1]!);
    };
    const sends = (key: string, prefixes: string[]) =>
        !withheld.includes(key) && prefixes.some((prefix) => key.startsWith(prefix));
    const catalog = (language: Record<string, string>, prefixes: string[]) =>
        Object.fromEntries(Object.entries(language).filter(([key]) => sends(key, prefixes)));
    /** A catalog that remembers every real key somebody looked up. */
    const watched = (messages: Record<string, string>) => {
        const asked = new Set<string>();
        const note = (key: string | symbol) => typeof key === 'string' && key in nb && asked.add(key);
        const proxy = new Proxy(messages, {
            get: (target, key) => (note(key), target[key as string]),
            has: (target, key) => (note(key), key in target),
        });
        return { proxy, asked };
    };
    const unsent = (asked: Set<string>, prefixes: string[]) => [...asked].filter((key) => !sends(key, prefixes));
    /** The same trip with no height at all, which makes the pages say what they cannot know. */
    const flat = () => {
        const body = answer();
        body.track.ele = body.track.ele.map(() => null as never);
        return body;
    };

    it.each(['en', 'nb'] as const)(
        "gives the owner's page, with its sheet open, every text it asks for and no editing text (%s)",
        async (language) => {
            const prefixes = sentBy('src/http/handlers/trip_pages.rs');
            const { proxy, asked } = watched(catalog(language === 'en' ? en : nb, prefixes));
            serve({
                [`/account/trips/${UUID}`]: () => Response.json(answer('Rundt vannet', 52_000)),
                [`/account/trips/${UUID}/shares`]: () => Response.json({ shares: [] }),
                '/account/me': () => Response.json({ settings: {} }),
            });

            const host = mountPage(Trip, ownerProps(), { locale: language, messages: proxy });
            await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
            byId(host, 'trip-share')!.click();
            await settled(() => expect(byId(host, 'share-make')).not.toBeNull());

            expect(unsent(asked, prefixes)).toEqual([]);
            // The editor's and the export's texts are not on the page, and nothing is shown as a key.
            expect(
                prefixes.filter((prefix) => ['gpx.', 'gpx.edit.', 'gpx.keep.', 'gpx.export.'].includes(prefix)),
            ).toEqual([]);
            expect(host.textContent).not.toMatch(/\b(gpx|share|trip|units|common|nav)\.[a-z_]+\b/);
        },
    );

    it.each(['en', 'nb'] as const)(
        "gives the code's page every text it asks for, with and without heights, and no editing text (%s)",
        async (language) => {
            const prefixes = sentBy('src/http/handlers/shared_page.rs');
            for (const body of [answer('Rundt vannet', 52_000), flat()]) {
                const { proxy, asked } = watched(catalog(language === 'en' ? en : nb, prefixes));
                serve({ [`/api/shared/${CODE}`]: () => Response.json(body) });

                const host = mountPage(SharedTrip, sharedProps({ gpx: true }), { locale: language, messages: proxy });
                await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());

                expect(unsent(asked, prefixes)).toEqual([]);
                expect(
                    prefixes.filter((prefix) => ['gpx.', 'gpx.edit.', 'gpx.keep.', 'gpx.export.'].includes(prefix)),
                ).toEqual([]);
                expect(host.textContent).not.toMatch(/\b(gpx|share|trip|units|common|nav)\.[a-z_]+\b/);
                unmountPages();
            }
        },
    );

    it.each([
        ['trip_pages', Trip, ownerProps],
        ['shared_page', SharedTrip, sharedProps],
    ] as const)('has the words and the button of a trip that could not be shown (%s)', async (handler, Page, props) => {
        const prefixes = sentBy(`src/http/handlers/${handler}.rs`);
        const { proxy, asked } = watched(catalog(nb, prefixes));
        serve({
            [`/account/trips/${UUID}`]: () => new Response('{}', { status: 503 }),
            [`/api/shared/${CODE}`]: () => new Response('{}', { status: 503 }),
        });

        const host = mountPage(Page, props(), { messages: proxy });
        await settled(() => expect(byId(host, 'trip-retry')).not.toBeNull());

        expect(unsent(asked, prefixes)).toEqual([]);
        expect(byId(host, 'trip-retry')!.textContent!.trim()).toBe(nb['trip.page.retry']);
    });

    it('sends far fewer `gpx.` texts than the whole tool has (the page is a read-only view)', () => {
        const all = Object.keys(nb).filter((key) => key.startsWith('gpx.')).length;
        for (const file of ['src/http/handlers/trip_pages.rs', 'src/http/handlers/shared_page.rs']) {
            const sent = Object.keys(catalog(nb, sentBy(file))).filter((key) => key.startsWith('gpx.')).length;
            expect(sent, file).toBeLessThan(all / 2);
        }
    });
});

it("shows a newly made link in the trip's open share sheet without a socket", async () => {
    rememberAccount(true);
    rememberAccountId(7);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const shares: unknown[] = [];
    const reads = vi.fn(() => Response.json({ shares }));
    const updates = vi.fn(() => new Response(null, { status: 204 }));
    try {
        serve({
            [`/account/trips/${UUID}`]: () => Response.json(answer()),
            [`/account/trips/${UUID}/shares`]: reads,
            '/account/me': () => Response.json({ user: { id: 7 }, settings: {} }),
            '/account/friends': () => Response.json({ friendships: [] }),
            '/account/updates': updates,
        });
        const host = mountPage(Trip, ownerProps({ viewerId: 7 }));
        await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
        byId(host, 'trip-share')!.click();
        await settled(() => {
            expect(updates).toHaveBeenCalledOnce();
            expect(reads).toHaveBeenCalledOnce();
        });
        expect(byId(host, 'share-links')).toBeNull();
        shares.push({
            id: 'new',
            kind: 'link',
            code: CODE,
            url: `https://example.test/t/${CODE}`,
            hide_ends_m: 200,
            gpx: false,
            created_at: '2026-12-01T10:00:00Z',
            expires_at: null,
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(byId(host, 'share-links')).not.toBeNull();
        window.dispatchEvent(new Event('pagehide'));
        await nextTick();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reads).toHaveBeenCalledTimes(2);
    } finally {
        vi.useRealTimers();
        localStorage.clear();
    }
});
