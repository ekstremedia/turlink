// The trips of the map page (`trips/model.ts`): the ghosts and the footprints, the heatmap and the view it may ask for, the finder's
// groups, the review and its play, following, and the trip's menu. Every request, the device's store and the position are fakes;
// the core is the real WebAssembly one where distances matter (Nearby, Follow), a stand-in where they do not. Synthetic places only.
import { heatAnswer } from './browse-fakes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createRecordCore, type RecordCore } from '../../resources/js/record/core';
import {
    DEFAULT_SETTINGS,
    GUEST,
    type Fix,
    type GeoFix,
    type Settings,
    type TripRecord,
} from '../../resources/js/record/types';
import type { Reply } from '../../resources/js/record/sync';
import { type Lines } from '../../resources/js/trips/api';
import type { ShareClock } from '../../resources/js/trips/deadline';
import { heatFits, within, type Box } from '../../resources/js/trips/geometry';
import { NEARBY_M, SETTLE_MS, createTrips } from '../../resources/js/trips/model';
import { PLAY_MS, pointAt } from '../../resources/js/trips/play';
import type { FollowableOuting, SettledView, TripsDeps } from '../../resources/js/trips/types';
import { boxForServer } from '../../resources/js/record/zones';
import { canShareRoute } from '../../resources/js/record/public-route';
import { START, T0, nbText, tripRecord } from './record-support';
import { core as compiled } from './support';

/** A straight line 1 km long going north from a place, as one ghost's lines. */
const northFrom = (lat: number, lon: number, km = 1): Lines => [
    Array.from({ length: 11 }, (_, i) => [lon, lat + (i / 10) * (km / 111.195)] as [number, number]),
];
const feature = (uuid: string, lines: Lines, extra: Record<string, unknown> = {}) => ({
    type: 'Feature',
    properties: { uuid, name: null, started_at_ms: T0, distance_m: 1000, ...extra },
    geometry: { type: 'MultiLineString', coordinates: lines },
});
const collection = (...features: unknown[]): Reply => ({ status: 200, body: { type: 'FeatureCollection', features } });

interface Setup {
    deps: TripsDeps;
    trips: ReturnType<typeof createTrips>;
    calls: {
        lines: string[];
        heat: Array<{ bbox: string; z: number; friends: boolean }>;
        trip: string[];
        shared: Array<[string, number]>;
        /** The links asked about while their route is followed (`trips/share-watch.ts` has the asking itself). */
        watched: Array<{ code: string; clock: ShareClock; resting: () => boolean; watching: boolean }>;
        list: number;
        /** How many times what friends shared was read, and how many times it was marked seen. */
        sharedList: number;
        seen: number;
    };
    set: {
        settings: Settings;
        position: GeoFix | null;
        walking: boolean;
        signedIn: boolean;
        device: TripRecord[];
        fixes: Record<string, Fix[]>;
        tracks: Record<string, Lines>;
        lines: Reply | ((bbox: string) => Reply);
        heat: Reply;
        trip: Reply;
        shared: Reply;
        list: Reply;
        /** What `GET trips/shared` answers, and `POST trips/shared/seen`. */
        sharedList: Reply;
        markSeen: Reply;
        core: RecordCore | null;
        /** What the server may be asked of a box: the box, a widened one or `null` (the hidden zones' rule; none to begin with). */
        sendable: (box: Box) => Box | null;
        /** The trips whose delete the server has not answered yet. */
        discarded: Set<string>;
        renamed: Array<[string, string]>;
        deleted: string[];
        exported: string[];
        closedFinder: number;
        /** How many times the page was told the list of shared trips was seen (the menu's badge goes). */
        badgeCleared: number;
        wanted: number;
        rename: 'ok' | 'invalid' | 'gone' | 'failed';
    };
}

async function setup(real = false): Promise<Setup> {
    const core = real ? await createRecordCore(compiled) : null;
    const set: Setup['set'] = {
        settings: { ...DEFAULT_SETTINGS, tracks: true },
        position: null,
        walking: false,
        signedIn: true,
        device: [],
        fixes: {},
        tracks: {},
        lines: collection(),
        heat: { status: 200, body: { trails: [] } },
        trip: { status: 404 },
        shared: { status: 404 },
        list: { status: 200, body: { trips: [], full: true, server_time: 'T' } },
        core,
        sendable: (box) => box,
        discarded: new Set(),
        renamed: [],
        deleted: [],
        exported: [],
        sharedList: { status: 200, body: { trips: [], server_time: 'T' } },
        markSeen: { status: 204 },
        closedFinder: 0,
        badgeCleared: 0,
        wanted: 0,
        rename: 'ok',
    };
    const calls: Setup['calls'] = {
        lines: [],
        heat: [],
        trip: [],
        shared: [],
        watched: [],
        list: 0,
        sharedList: 0,
        seen: 0,
    };
    const deps: TripsDeps = {
        api: {
            lines: async ({ bbox }) => (
                calls.lines.push(bbox),
                typeof set.lines === 'function' ? set.lines(bbox) : set.lines
            ),
            heat: async (query) => (calls.heat.push(query), set.heat),
            trip: async (uuid) => (calls.trip.push(uuid), set.trip),
            shared: async (code, maxPoints) => (calls.shared.push([code, maxPoints]), set.shared),
            rename: async () => ({ status: 200 }),
            list: async () => (calls.list++, set.list),
            sharedTrips: async () => (calls.sharedList++, set.sharedList),
            markSharedSeen: async () => (calls.seen++, set.markSeen),
        },
        watchShare: (code, clock, options) => {
            const watch = { code, clock, resting: options!.resting!, watching: true };
            calls.watched.push(watch);
            return () => void (watch.watching = false);
        },
        sharedSeen: () => void set.badgeCleared++,
        core: async () => set.core,
        signedIn: () => set.signedIn,
        walking: () => set.walking,
        position: () => set.position,
        serverBox: async (box) => set.sendable(box),
        discarded: async () => set.discarded,
        wantPosition: () => void set.wanted++,
        settings: () => set.settings,
        device: {
            trips: () => set.device,
            trackIds: () => set.device.filter((trip) => !trip.running).map((trip) => trip.uuid),
            lines: async (uuid) => set.tracks[uuid] ?? [],
            fixes: async (uuid) => set.fixes[uuid] ?? [],
        },
        closeFinder: () => void set.closedFinder++,
        renameSaved: async (uuid, name) => {
            if (set.rename === 'ok') set.renamed.push([uuid, name]);
            return set.rename;
        },
        deleteSaved: async (uuid) => void set.deleted.push(uuid),
        exportDevice: async (uuid) => void set.exported.push(uuid),
        t: nbText,
    };
    return { deps, trips: createTrips(deps), calls, set };
}

const OWNER = GUEST;
const here = (lat: number, lon: number, t = T0): GeoFix => ({ t, lat, lon, h_acc: 5 });
const view = (extra = {}) => ({ west: 10, south: 60, east: 10.2, north: 60.1, zoom: 12, ...extra });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the ghosts', () => {
    it('asks for a view once it has stood still, not at every move', async () => {
        const it = await setup();
        it.trips.viewSettled(view());
        it.trips.viewSettled(view({ west: 10.01 }));
        expect(it.calls.lines).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.calls.lines).toHaveLength(1);
        // The box asked is the view and half as much again on every side: a small pan stays inside it.
        expect(it.calls.lines[0]).toBe('9.91500,59.95000,10.29500,60.15000');
    });

    it('asks again for a closer view of an answer that was cut off at its limit', async () => {
        const it = await setup();
        const settled = async (over = {}) => {
            it.trips.viewSettled(view(over));
            await vi.advanceTimersByTimeAsync(SETTLE_MS);
            return it.calls.lines.length;
        };
        // As many as were asked for: the box may hold more, and a closer view would draw them.
        it.set.lines = collection(
            ...Array.from({ length: 100 }, (_, i) => feature(`g${i}`, northFrom(60 + i / 10_000, 10))),
        );
        expect(await settled()).toBe(1);
        // A map that follows the person, or a pan, at the same zoom inside the box asked: the same trips would come.
        expect(await settled({ west: 10.01, east: 10.21 })).toBe(1);
        // Over terrain a pan can settle a hair closer than it began: the same zoom.
        expect(await settled({ west: 10.02, east: 10.22, zoom: 12.003 })).toBe(1);
        expect(await settled({ west: 10.05, east: 10.15, zoom: 13 })).toBe(2);
        // That closer answer was not cut off, so it covers the views inside it, the closer ones too.
        it.set.lines = collection(feature('g1', northFrom(60, 10)));
        expect(await settled({ west: 10.08, east: 10.09, south: 60.04, north: 60.05, zoom: 16 })).toBe(3);
        expect(await settled({ west: 10.081, east: 10.089, south: 60.041, north: 60.049, zoom: 17 })).toBe(3);
    });

    it('keeps the ghosts by uuid, the newest first, and leaves out the trips the device holds', async () => {
        const it = await setup();
        it.set.device = [tripRecord('mine', OWNER)];
        it.set.lines = collection(
            feature('old', northFrom(60, 10), { started_at_ms: T0 - 5 }),
            feature('new', northFrom(60.01, 10), { started_at_ms: T0 + 5 }),
            feature('mine', northFrom(60.02, 10)),
        );
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.trips.state.ghosts.map((ghost) => ghost.uuid)).toEqual(['new', 'mine', 'old']);
        const drawn = await it.trips.tracksView();
        expect(drawn.markers.map((marker) => marker.uuid).sort()).toEqual(['new', 'old']);
        expect(drawn.lines).toHaveLength(2);
        // Each line has its trip beside it, so that a press on the line opens that trip's review.
        expect(drawn.owners.slice().sort()).toEqual(['new', 'old']);
    });

    it('draws the footprints at each trip’s first place, named by the trip', async () => {
        const it = await setup();
        it.set.device = [tripRecord('d', OWNER, { typedName: 'Min tur' })];
        it.set.tracks = { d: northFrom(60.5, 11) };
        it.set.lines = collection(feature('s', northFrom(60, 10), { name: 'Server' }));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        const { markers } = await it.trips.tracksView();
        expect(markers).toEqual([
            { uuid: 'd', name: 'Min tur', lon: 11, lat: 60.5 },
            { uuid: 's', name: 'Server', lon: 10, lat: 60 },
        ]);
    });

    it('asks nothing while My tracks is off, or for a guest, and a rename changes the key the map redraws on', async () => {
        const off = await setup();
        off.set.settings = { ...DEFAULT_SETTINGS, tracks: false };
        off.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(off.calls.lines).toHaveLength(0);

        const guest = await setup();
        guest.set.signedIn = false;
        guest.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(guest.calls.lines).toHaveLength(0);

        const it = await setup();
        it.set.lines = collection(feature('s', northFrom(60, 10), { name: 'A' }));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        const before = it.trips.tracksKey();
        expect(before).not.toBe('');
        expect(it.trips.tracksKey()).toBe(before);
        await it.trips.rename('s', 'B');
        expect(it.trips.tracksKey()).not.toBe(before);
    });

    it('has an empty key with nothing to draw, and forgets everything when the account goes', async () => {
        const it = await setup();
        expect(it.trips.tracksKey()).toBe('');
        it.set.lines = collection(feature('s', northFrom(60, 10)));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.trips.state.ghosts).toHaveLength(1);
        await it.trips.openReview('s');
        it.trips.reset();
        expect(it.trips.state.ghosts).toEqual([]);
        expect(it.trips.state.review).toBeNull();
        expect(it.trips.tracksKey()).toBe('');
    });
});

describe('a view that would tell the server where a hidden zone is (R19)', () => {
    /** A zone at home, with the page's own rule for what may be asked (the same function the controller hands in). */
    const withZone = async () => {
        const it = await setup(true);
        const home = { id: 1, lat: 60.0371, lon: 10.0613, radius: 200, shift: { bearing: 90, fraction: 0.5 } };
        it.set.sendable = (box) => boxForServer([home], box);
        return it;
    };
    const centreOf = (bbox: string) => {
        const [west, south, east, north] = bbox.split(',').map(Number) as [number, number, number, number];
        return { lon: (west + east) / 2, lat: (south + north) / 2 };
    };
    const HOME_VIEW = { west: 10.0613 - 0.33, south: 60.0371 - 0.17, east: 10.0613 + 0.33, north: 60.0371 + 0.17 };

    it('is not asked about when it is small: no ghosts, and the finder asks only for the whole world, not round the position', async () => {
        const it = await withZone();
        it.set.position = here(60.0371, 10.0613);
        it.trips.viewSettled(view({ west: 10.05, east: 10.07, south: 60.03, north: 60.04 }));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.calls.lines).toEqual([]);

        await it.trips.loadFinder();
        expect(it.calls.lines).toEqual(['-180.00000,-90.00000,180.00000,90.00000']);
    });

    it('is asked about on a coarse grid when it is large, centred exactly on the zone: the middle sent is not the zone’s (37 km view)', async () => {
        const it = await withZone();
        it.trips.viewSettled(view(HOME_VIEW));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.calls.lines).toHaveLength(1);
        const sent = centreOf(it.calls.lines[0]!);
        expect(Math.abs(sent.lon - 10.0613)).toBeGreaterThan(0.03);
        expect(Math.abs(sent.lat - 60.0371)).toBeGreaterThan(0.03);
        // Every number is on the 0.25 degree grid.
        for (const value of it.calls.lines[0]!.split(',').map(Number)) expect(value % 0.25).toBeCloseTo(0, 6);
    });

    it('is judged on the box of a tilted view too: a 3D view with home at its far edge asks for nothing, and a regional one only on the grid', async () => {
        const it = await withZone();
        // A phone in 3D (a tall trapezoid's box, 3 km wide and 12 km tall) with home at the top of the picture: it names a place.
        it.trips.viewSettled(
            view({ west: 10.0613 - 0.015, east: 10.0613 + 0.015, south: 59.93, north: 60.04, zoom: 14 }),
        );
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.calls.lines).toEqual([]);

        // A tilted view at zoom 11 (26 km by 100 km), home near its far edge: the request is the grid's, whole.
        it.trips.viewSettled(view({ west: 9.9, east: 10.2, south: 59.2, north: 60.05, zoom: 11 }));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.calls.lines).toHaveLength(1);
        for (const value of it.calls.lines[0]!.split(',').map(Number)) expect(value % 0.25).toBeCloseTo(0, 6);
    });

    /** A street's view with home in the middle of it. */
    const AT_HOME = { west: 10.0513, south: 60.0351, east: 10.0713, north: 60.0391, zoom: 15.4 };
    const askedHeat = async (it: Awaited<ReturnType<typeof setup>>, extra: Partial<SettledView>) => {
        it.trips.viewSettled(view(extra));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        return it.calls.heat;
    };

    it('still has its heat, asked as the region it lies in: the very same question with a zone and without', async () => {
        const [near, far] = [await withZone(), await setup()];
        for (const it of [near, far]) it.set.settings = { ...it.set.settings, heat: true };
        near.set.heat = { status: 200, body: heatAnswer(2, [[10.0613, 60.0371]]) };

        await askedHeat(near, AT_HOME);
        await askedHeat(far, AT_HOME);

        expect(near.calls.heat).toEqual([{ bbox: '9.87500,59.87500,10.37500,60.37500', z: 13, friends: false }]);
        expect(far.calls.heat).toEqual(near.calls.heat);
        expect(near.trips.state.heat).toMatchObject({ status: 'ready', trails: [{ parts: [{ n: 2 }] }] });
    });

    it('asks no heat again while the view stays in the region, at any zoom', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        await askedHeat(it, AT_HOME);
        await askedHeat(it, { ...AT_HOME, zoom: 18 });
        await askedHeat(it, { west: 10.2, south: 60.2, east: 10.22, north: 60.21, zoom: 13.2 });
        expect(it.calls.heat).toHaveLength(1);

        // Only leaving the covered region calls for another read.
        await askedHeat(it, { west: 10.4, south: 60.2, east: 10.42, north: 60.21, zoom: 14 });
        await askedHeat(it, { west: 10.3, south: 60.1, east: 10.5, north: 60.2, zoom: 12.5 });
        expect(it.calls.heat.map(({ z }) => z)).toEqual([13, 13]);
    });

    it('reuses one request across 100 settled pans and zooms, then checks again after a minute', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true, tracks: false };
        for (let step = 0; step < 100; step++) {
            const west = 10.01 + step * 0.002;
            await askedHeat(it, { west, east: west + 0.01, south: 60.01, north: 60.02, zoom: 13 + (step % 8) });
        }
        expect(it.calls.heat).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(60_000);
        await askedHeat(it, AT_HOME);
        expect(it.calls.heat).toHaveLength(2);
    });

    it('asks the heat of a view as wide as 64 tiles at a zoom that holds its region, and once', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        // A tilted view wider than 64 tiles of its zoom (5.6 degrees at 12): widen to its region and lower the zoom.
        const wide = { west: 5, south: 59, east: 11.5, north: 60.5, zoom: 12 };
        await askedHeat(it, wide);
        await askedHeat(it, wide);

        expect(it.calls.heat).toHaveLength(1);
        const [west, south, east, north] = it.calls.heat[0]!.bbox.split(',').map(Number) as [
            number,
            number,
            number,
            number,
        ];
        expect(heatFits({ west, south, east, north }, it.calls.heat[0]!.z)).toBe(true);
        expect(within(wide, { west, south, east, north })).toBe(true);
        for (const value of [west, south, east, north]) expect(value % 0.125).toBeCloseTo(0, 6);
    });

    it('reuses the same walk geometry when zooming in on a wide tilted view', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        await askedHeat(it, { west: 6, south: 57, east: 14, north: 63, zoom: 15 });
        await askedHeat(it, AT_HOME);
        expect(it.calls.heat[0]!.z).toBeLessThan(13);
        expect(it.calls.heat).toHaveLength(1);
    });
});

describe('the heat after a walk or a delete has reached the server', () => {
    const settled = async (extra: Partial<Setup['set']> = {}) => {
        const it = await setup();
        Object.assign(it.set, { settings: { ...it.set.settings, heat: true } }, extra);
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        return it;
    };
    const walked = (uuid: string, endSent: boolean) => tripRecord(uuid, OWNER, { created: true, endSent });

    it('replaces a pending request once when a walk finishes uploading and ignores its stale response', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        const pending: Array<(reply: Reply) => void> = [];
        it.deps.api.heat = () => new Promise<Reply>((resolve) => pending.push(resolve));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(pending).toHaveLength(1);
        it.set.device = [walked('a', true)];
        const next = it.trips.uploaded([]);
        const again = it.trips.uploaded([]);
        expect(pending).toHaveLength(2);
        pending[1]!(it.set.heat);
        await Promise.all([next, again]);
        pending[0]!({ status: 500 });
        await vi.advanceTimersByTimeAsync(0);
        expect(it.trips.state.heat.status).toBe('ready');
    });

    it('keeps track of a pending delete across a pan and a second queued delete', async () => {
        const it = await settled({ device: [walked('s', true)] });
        it.set.device = [];
        await it.trips.remove('s');
        await it.trips.uploaded(['s']);
        expect(it.calls.heat).toHaveLength(1);
        it.trips.viewSettled(view({ west: 12, east: 12.2 }));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await it.trips.remove('t');
        await it.trips.uploaded(['t']);
        expect(it.calls.heat).toHaveLength(3);
        expect(it.calls.heat[2]).toEqual(it.calls.heat[1]);
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(4);
    });

    it('is asked for again when a walk of this device was uploaded, though the map stands still, and only then', async () => {
        const it = await settled({ device: [walked('a', false)] });
        expect(it.calls.heat).toHaveLength(1);
        await it.trips.uploaded([]);
        expect(it.calls.heat, 'the walk is still waiting').toHaveLength(1);

        it.set.device = [walked('a', true)];
        await it.trips.uploaded([]);
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(2);
    });

    it('refreshes after an upload even when the original request failed', async () => {
        const it = await settled({ heat: { status: 500 } });
        it.set.device = [walked('a', true)];
        await it.trips.uploaded([]);
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(2);
    });

    it('ignores a walk with every point hidden and changes in device order', async () => {
        const it = await settled({ device: [walked('a', true), walked('b', true)] });
        it.set.device = [walked('b', true), walked('a', true), tripRecord('hidden', OWNER, { endSent: true })];
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(1);
    });

    it('is asked for again when a deleted trip is gone from the server, not while the delete waits', async () => {
        const it = await settled();
        await it.trips.remove('s');
        await it.trips.uploaded(['s']);
        expect(it.calls.heat).toHaveLength(1);

        await it.trips.uploaded([]);
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(2);
    });

    it('comes by itself when the walk that held it back is over', async () => {
        const it = await settled({ walking: true });
        await it.trips.uploaded([]);
        expect(it.calls.heat).toEqual([]);
        it.set.walking = false;
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(1);
    });

    it('clears a withdrawn walk opened from heat before the finder has listed it', async () => {
        const answer = heatAnswer(1, [
            [10, 60],
            [10.01, 60],
        ]);
        Object.assign(answer.trails[0]!.walks[0]!, { owner_name: 'Birch', owner_username: 'birch' });
        const it = await settled({
            settings: { ...DEFAULT_SETTINGS, heat: true, heatFriends: true },
            heat: { status: 200, body: answer },
            trip: { status: 404 },
        });
        expect(it.trips.state.heat.trails).toHaveLength(1);
        await it.trips.openReview('walk-0');
        expect(it.calls.sharedList).toBe(0);
        expect(it.calls.trip).toEqual(['walk-0']);
        expect(it.trips.state.heat.trails).toBeNull();
    });

    it('opens a single visit from the server without inventing a line', async () => {
        const it = await settled({
            heat: { status: 200, body: heatAnswer(1, [[10, 60]]) },
            trip: {
                status: 200,
                body: {
                    trip: { uuid: 'walk-0', access: 'owner', name: 'Pine', started_at_ms: T0, ended_at_ms: T0 + 1000 },
                    track: { lon: [10], lat: [60], starts: [0] },
                },
            },
        });
        await it.trips.openReview('walk-0');
        expect(it.trips.state.review).toMatchObject({ status: 'ready', trip: { name: 'Pine', segments: [] } });
    });

    it('restores heat on a stationary map after a friend recheck during a walk', async () => {
        const it = await settled({ settings: { ...DEFAULT_SETTINGS, heat: true, heatFriends: true } });
        it.set.walking = true;
        await it.trips.refreshShared(() => true);
        expect(it.trips.state.heat.status).toBe('off');
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(1);
        it.set.walking = false;
        it.set.device = [walked('new', true)];
        await it.trips.uploaded([]);
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(2);
        expect(it.trips.state.heat.status).toBe('ready');
    });

    it('drops friends immediately when switched off during a walk and asks for only mine afterwards', async () => {
        const it = await settled({
            settings: { ...DEFAULT_SETTINGS, heat: true, heatFriends: true },
            heat: { status: 200, body: heatAnswer(2, [[10, 60]]) },
        });
        expect(it.trips.state.heat.trails?.map((trail) => trail.parts[0]!.n)).toEqual([2]);
        it.set.walking = true;
        it.set.settings = { ...it.set.settings, heatFriends: false };
        await it.trips.refresh();
        expect(it.trips.state.heat.trails).toBeNull();
        expect(it.calls.heat).toHaveLength(1);
        it.set.walking = false;
        await it.trips.uploaded([]);
        expect(it.calls.heat.map(({ friends }) => friends)).toEqual([true, false]);
    });

    it('asks nothing while the heatmap is off', async () => {
        const it = await settled();
        it.set.settings = { ...it.set.settings, heat: false };
        it.set.device = [walked('a', true)];
        await it.trips.uploaded([]);
        expect(it.calls.heat).toHaveLength(1);
    });
});

describe('what is asked while walking and while the map follows the person', () => {
    const settle = async (it: Awaited<ReturnType<typeof setup>>, extra = {}) => {
        it.trips.viewSettled(view(extra));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
    };

    it('withholds the bbox of the lines when a walk starts while hidden zones are being checked', async () => {
        const h = await setup();
        h.set.settings = { ...h.set.settings, heat: true, heatFriends: true };
        let resume!: () => void;
        const waiting = new Promise<void>((resolve) => (resume = resolve));
        h.deps.serverBox = async (box) => {
            await waiting;
            return box;
        };
        await settle(h);
        h.set.walking = true;
        resume();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.calls.lines).toEqual([]);
        // The heat waits for no zone: it was asked before the walk, and nothing is asked now.
        expect(h.calls.heat).toHaveLength(1);
        await h.trips.refresh();
        expect(h.calls.heat).toHaveLength(1);
    });

    it('asks no ghosts and no heat while a walk is recorded, whatever the view does', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        it.set.walking = true;
        await settle(it);
        await settle(it, { west: 10.5, east: 10.7 });
        await it.trips.refresh();
        expect(it.calls.lines).toEqual([]);
        expect(it.calls.heat).toEqual([]);

        // The walk is over: the next view is asked as ever.
        it.set.walking = false;
        await settle(it, { west: 10.6, east: 10.8 });
        expect(it.calls.lines).toHaveLength(1);
        expect(it.calls.heat).toHaveLength(1);
    });

    it.each(['list', 'lines'] as const)(
        'says that the trips could not be read when the %s fails, until they are',
        async (part) => {
            const it = await setup();
            const answer = it.set[part];
            Object.assign(it.set, { [part]: { status: 503 } });
            await it.trips.loadFinder();
            expect(it.trips.state.finder).toBe('failed');
            Object.assign(it.set, { [part]: answer });
            await vi.advanceTimersByTimeAsync(61_000);
            await it.trips.loadFinder();
            expect(it.trips.state.finder).toBe('ready');
        },
    );

    // The first trip opened from the list waited a second on a phone for the core its numbers are made with.
    it('has the core fetched once the finder has a trip to press, and not for an empty list', async () => {
        const it = await setup();
        const ahead = vi.fn();
        it.deps.coreAhead = ahead;
        await it.trips.loadFinder();
        expect(ahead).not.toHaveBeenCalled();

        it.set.device = [tripRecord('w1', 'guest')];
        await it.trips.loadFinder();
        expect(ahead).toHaveBeenCalledOnce();
    });

    it('asks nothing round the position when the finder opens during a walk', async () => {
        const it = await setup();
        it.set.walking = true;
        it.set.position = here(START.lat, START.lon);
        await it.trips.loadFinder();
        expect(it.calls.lines.every((bbox) => bbox === '-180.00000,-90.00000,180.00000,90.00000')).toBe(true);
    });

    it('does not ask at every fix when the map follows the person: only when the view leaves what was asked', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        // The camera centred on each fix: the view moves 30 m at a time.
        for (let step = 0; step < 6; step++) {
            await settle(it, { west: 10 + step * 0.0004, east: 10.2 + step * 0.0004 });
        }
        expect(it.calls.lines).toHaveLength(1);
        expect(it.calls.heat).toHaveLength(1);

        // A pan far outside asks again, and going back into the first box asks nothing: the answer is kept.
        await settle(it, { west: 12, east: 12.2 });
        expect(it.calls.lines).toHaveLength(2);
        await settle(it, { west: 10.01, east: 10.21 });
        expect(it.calls.lines).toHaveLength(2);
    });

    it('asks again when a switch changes, a minute passes, or the account goes', async () => {
        const it = await setup();
        await settle(it);
        await it.trips.refresh();
        expect(it.calls.lines).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(61_000);
        await settle(it);
        expect(it.calls.lines).toHaveLength(3);
        it.trips.reset();
        await settle(it);
        expect(it.calls.lines).toHaveLength(4);
    });

    /** The whole world as the finder asks for it, and an answer that was cut off at its hundred. */
    const WORLD = '-180.00000,-90.00000,180.00000,90.00000';
    const many = collection(...Array.from({ length: 100 }, (_, i) => feature(`t${i}`, northFrom(40, 10))));

    it('asks for every trip once: neither what is nearby, a view nor another opening asks for the same ones again', async () => {
        const it = await setup(true);
        it.set.position = here(60.0371, 10.0613);
        it.set.lines = collection(feature('near', northFrom(60.04, 10.06)), feature('far', northFrom(40, 10)));
        await it.trips.loadFinder();
        expect(it.calls.lines).toEqual([WORLD]);
        expect(it.trips.finderRows().nearby.map((row) => row.uuid)).toEqual(['near']);
        await settle(it);
        await it.trips.loadFinder();
        expect(it.calls.lines).toEqual([WORLD]);
        // Not for ever: another device may have sent a trip since.
        await vi.advanceTimersByTimeAsync(61_000);
        await it.trips.loadFinder();
        expect(it.calls.lines).toEqual([WORLD, WORLD]);
    });

    it('asks for what is nearby after an answer that was cut off, or that could not be had', async () => {
        for (const lines of [many, { status: 500 }]) {
            const it = await setup(true);
            it.set.position = here(60.0371, 10.0613);
            it.set.lines = lines;
            await it.trips.loadFinder();
            expect(it.calls.lines).toHaveLength(2);
            await it.trips.loadFinder();
            expect(it.calls.lines).toHaveLength(4);
        }
    });

    it('asks the Nearby box on a grid of 0.05 degree, never the person’s own place', async () => {
        const it = await setup(true);
        it.set.position = here(60.0371, 10.0613);
        it.set.lines = many;
        await it.trips.loadFinder();
        const near = it.calls.lines.find((bbox) => bbox !== WORLD)!;
        for (const value of near.split(',').map(Number))
            expect(Math.abs(value / 0.05 - Math.round(value / 0.05))).toBeLessThan(1e-6);
        const [west, south, east, north] = near.split(',').map(Number) as [number, number, number, number];
        expect(west).toBeLessThan(10.0613 - 0.1);
        expect(east).toBeGreaterThan(10.0613 + 0.1);
        expect(south).toBeLessThan(60.0371);
        expect(north).toBeGreaterThan(60.0371);
    });
});

describe('an answer that is overtaken by the account going', () => {
    it('does not show a lines answer that was in flight across reset()', async () => {
        const it = await setup();
        let answer: (reply: Reply) => void = () => {};
        it.deps.api.lines = () => new Promise<Reply>((resolve) => (answer = resolve));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        it.trips.reset();
        answer(collection(feature('old-account', northFrom(60, 10))));
        await vi.advanceTimersByTimeAsync(0);
        expect(it.trips.state.ghosts).toEqual([]);
    });

    it('does not show the list or the pictures of the finder that were in flight across reset()', async () => {
        const it = await setup();
        it.set.device = [tripRecord('d', OWNER)];
        it.set.tracks = { d: northFrom(60, 10) };
        let list: (reply: Reply) => void = () => {};
        it.deps.api.list = () => new Promise<Reply>((resolve) => (list = resolve));
        const opening = it.trips.loadFinder();
        it.trips.reset();
        list({ status: 200, body: { trips: [{ uuid: 'old', started_at_ms: T0 }], full: true, server_time: 'T' } });
        await opening;
        expect(it.trips.state.listed).toEqual([]);
        expect(it.trips.state.pictures).toEqual({});
    });

    it('does not start a follow of the old account’s trip, and does not keep what it read', async () => {
        const it = await setup(true);
        let trip: (reply: Reply) => void = () => {};
        it.deps.api.trip = () => new Promise<Reply>((resolve) => (trip = resolve));
        const starting = it.trips.startFollow('theirs');
        await vi.advanceTimersByTimeAsync(0);
        it.trips.reset();
        trip({
            status: 200,
            body: {
                uuid: 'theirs',
                started_at_ms: T0,
                track: { lon: [10, 10.001], lat: [60, 60.001], ele: [null, null], starts: [0] },
            },
        });
        expect(await starting).toBe(false);
        expect(it.trips.state.follow).toBeNull();
        // Nothing of it was kept for a Follow after a review.
        let asked = 0;
        it.deps.api.trip = async () => (asked++, { status: 404 });
        await it.trips.openReview('theirs');
        expect(asked).toBe(1);
    });
});

describe('a trip whose delete is queued does not come back', () => {
    it('is left out of the ghosts, and of the finder’s list', async () => {
        const it = await setup();
        it.set.discarded = new Set(['gone']);
        it.set.lines = collection(feature('gone', northFrom(60, 10)), feature('kept', northFrom(60.01, 10)));
        it.set.list = {
            status: 200,
            body: {
                trips: [
                    { uuid: 'gone', started_at_ms: T0 },
                    { uuid: 'kept', started_at_ms: T0 + 1 },
                ],
                full: true,
                server_time: 'T',
            },
        };
        await it.trips.loadFinder();
        expect(it.trips.state.ghosts.map((ghost) => ghost.uuid)).toEqual(['kept']);
        expect(it.trips.state.listed.map((trip) => trip.uuid)).toEqual(['kept']);
    });
});

describe('the names of the trips drawn on the map', () => {
    it('use the trip’s own offset from UTC, like the finder row: late on a Saturday in UTC is Sunday there', async () => {
        const it = await setup();
        // 23:30 UTC on 2026-06-06 and two hours ahead: 01:30 on the 7th.
        const started = Date.UTC(2026, 5, 6, 23, 30);
        it.set.lines = collection(feature('x', northFrom(60, 10), { started_at_ms: started }));
        it.set.list = {
            status: 200,
            body: {
                trips: [{ uuid: 'x', started_at_ms: started, ended_at_ms: started + 1000, utc_offset_s: 7200 }],
                full: true,
                server_time: 'T',
            },
        };
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await it.trips.loadFinder();
        const row = it.trips.finderRows().mine.find((one) => one.uuid === 'x')!;
        const marker = (await it.trips.tracksView()).markers.find((one) => one.uuid === 'x')!;
        expect(marker.name).toBe(row.name);
        expect(row.name).toContain('7.');
    });
});

describe('leaving the page', () => {
    it('stops the settle timer and the play timer', async () => {
        const it = await setup();
        it.set.device = [tripRecord('d', OWNER)];
        it.set.fixes = {
            d: [0, 1, 2].map((n) => ({ n, t: T0 + n * 1000, lat: 60 + n * 0.001, lon: 10, hidden: false })),
        };
        await it.trips.openReview('d');
        it.trips.togglePlay();
        it.trips.viewSettled(view());
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        it.trips.dispose();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(SETTLE_MS * 4);
        expect(it.calls.lines).toEqual([]);
    });
});

describe('the heatmap', () => {
    it('is not asked for while it is off, and then holds the trails the server gave', async () => {
        const it = await setup();
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.calls.heat).toHaveLength(0);
        expect(it.trips.state.heat.status).toBe('off');

        it.set.settings = { ...it.set.settings, heat: true, heatFriends: true };
        it.set.heat = { status: 200, body: heatAnswer(2, [[10, 60]]) };
        await it.trips.refresh();
        expect(it.calls.heat).toEqual([{ bbox: expect.any(String), z: 12, friends: true }]);
        expect(it.trips.state.heat).toMatchObject({
            status: 'ready',
            trails: [{ parts: [{ n: 2, line: [[10, 60]] }] }],
        });
    });

    it('asks for the entire view at the finest zoom that fits its region in 64 tiles (R30)', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        const wide = view({ west: 0, east: 40, south: 50, north: 70, zoom: 11.6 });
        it.trips.viewSettled(wide);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        const { bbox, z } = it.calls.heat[0]!;
        const [west, south, east, north] = bbox.split(',').map(Number) as [number, number, number, number];
        const box = { west, south, east, north };
        expect(within(wide, box)).toBe(true);
        expect(heatFits(box, z)).toBe(true);
        expect(heatFits(box, z + 1)).toBe(false);
    });

    it('draws nothing and says "too wide" when the server refuses the view, and "failed" for any other trouble', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        it.set.heat = { status: 422, body: { errors: { bbox: ['api.error.out_of_range'] } } };
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.trips.state.heat).toEqual({ status: 'too-wide', trails: null });

        it.set.heat = { status: 500 };
        await it.trips.refresh();
        expect(it.trips.state.heat).toEqual({ status: 'failed', trails: null });

        it.set.heat = { status: 200, body: { nonsense: true } };
        await it.trips.refresh();
        expect(it.trips.state.heat.status).toBe('failed');

        it.set.heat = { status: 200, body: { trails: [] } };
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.trips.state.heat.status).toBe('ready');
    });

    it('keeps the drawn trails while the next view is on its way, and drops them when the switch goes off', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        it.set.heat = { status: 200, body: heatAnswer(1, [[10, 60]]) };
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        let release: (reply: Reply) => void = () => {};
        it.deps.api.heat = () => new Promise<Reply>((resolve) => (release = resolve));
        const asking = it.trips.refresh();
        expect(it.trips.state.heat.status).toBe('loading');
        expect(it.trips.state.heat.trails).not.toBeNull();
        release({ status: 200, body: { trails: [] } });
        await asking;

        it.set.settings = { ...it.set.settings, heat: false };
        await it.trips.refresh();
        expect(it.trips.state.heat).toEqual({ status: 'off', trails: null });
    });

    it('lets an answer that is overtaken go', async () => {
        const it = await setup();
        it.set.settings = { ...it.set.settings, heat: true };
        const waiting: Array<(reply: Reply) => void> = [];
        it.deps.api.heat = () => new Promise<Reply>((resolve) => waiting.push(resolve));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        const second = it.trips.refresh();
        waiting[1]!({ status: 200, body: heatAnswer(3, [[1, 2]]) });
        await second;
        waiting[0]!({ status: 200, body: heatAnswer(9, [[9, 9]]) });
        await vi.advanceTimersByTimeAsync(0);
        expect(it.trips.state.heat.trails?.map((trail) => trail.parts[0]!.line[0]![0])).toEqual([1]);
    });
});

describe('the finder', () => {
    it('puts the trips within 10 km of the position under Nearby, nearest first, and the rest under My tracks', async () => {
        const it = await setup(true);
        it.set.signedIn = true;
        it.set.position = here(START.lat, START.lon);
        it.set.device = [tripRecord('far', OWNER, { startedAtMs: T0 + 3 })];
        it.set.tracks = { far: northFrom(START.lat + 0.5, START.lon) };
        it.set.list = {
            status: 200,
            body: {
                trips: [
                    {
                        uuid: 'near2',
                        name: 'Nær to',
                        started_at_ms: T0 + 1,
                        ended_at_ms: T0 + 2,
                        totals: { distance_m: 1000 },
                    },
                    {
                        uuid: 'near1',
                        name: 'Nær en',
                        started_at_ms: T0 + 2,
                        ended_at_ms: T0 + 3,
                        totals: { distance_m: 1000 },
                    },
                    { uuid: 'run', started_at_ms: T0 + 4 },
                ],
            },
        };
        it.set.lines = collection(
            feature('near2', northFrom(START.lat + 0.05, START.lon)),
            feature('near1', northFrom(START.lat + 0.02, START.lon)),
        );
        await it.trips.loadFinder();
        const groups = it.trips.finderRows();
        expect(groups.nearby.map((row) => row.uuid)).toEqual(['near1', 'near2']);
        expect(groups.nearby[0]!.awayM!).toBeGreaterThan(1500);
        expect(groups.nearby[0]!.awayM!).toBeLessThan(NEARBY_M);
        expect(groups.mine.map((row) => [row.uuid, row.state])).toEqual([
            ['run', 'recording'],
            ['far', 'done'],
        ]);
        expect(groups.mine[0]).toMatchObject({ name: 'Tas opp på en annen enhet', openable: false });
        expect(groups.shared).toEqual([]);
        expect(groups.hasPosition).toBe(true);
        expect(it.calls.lines.some((bbox) => bbox === '-180.00000,-90.00000,180.00000,90.00000')).toBe(true);
    });

    it('has no Nearby without a position, and says it has none to be near', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('a', OWNER)];
        it.set.tracks = { a: northFrom(START.lat, START.lon) };
        await it.trips.loadFinder();
        const groups = it.trips.finderRows();
        expect(groups.nearby).toEqual([]);
        expect(groups.mine.map((row) => row.uuid)).toEqual(['a']);
        expect(groups.hasPosition).toBe(false);
    });

    it('works Nearby out when the first fix comes after the finder opened', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('a', OWNER)];
        it.set.tracks = { a: northFrom(START.lat, START.lon) };
        await it.trips.loadFinder();
        expect(it.trips.finderRows().nearby).toEqual([]);
        it.set.position = here(START.lat, START.lon);
        it.trips.fix(it.set.position);
        await vi.advanceTimersByTimeAsync(0);
        expect(it.trips.finderRows().nearby.map((row) => row.uuid)).toEqual(['a']);
    });

    it('says of an open trip on another device that has been quiet for 10 minutes that it is not finished', async () => {
        const it = await setup(true);
        const now = Date.parse('2026-12-23T12:00:00.000Z');
        const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
        // All started two hours ago: it is the last news that decides, not the start plus the time it was walked.
        const open = (uuid: string, updated: unknown, extra = {}) => ({
            uuid,
            started_at_ms: now - 7_200_000,
            totals: { distance_m: 1200, duration_s: 60 },
            updated_at: updated,
            ...extra,
        });
        it.set.list = {
            status: 200,
            body: {
                trips: [
                    open('quiet', minutesAgo(10)),
                    open('walking', minutesAgo(9.9)),
                    open('ended', minutesAgo(90), { ended_at_ms: now - 5_400_000 }),
                    open('unsaid', undefined),
                ],
                full: true,
                server_time: minutesAgo(0),
            },
        };
        await it.trips.loadFinder();
        const rows = Object.fromEntries(it.trips.finderRows().mine.map((row) => [row.uuid, row]));

        expect(rows.quiet).toMatchObject({
            name: nbText('map.trips.unfinished'),
            heardAtMs: now - 600_000,
            state: 'recording',
            openable: false,
        });
        for (const uuid of ['walking', 'unsaid']) {
            expect(rows[uuid]).toMatchObject({ name: nbText('map.trips.recording_elsewhere'), heardAtMs: null });
        }
        expect(rows.ended).toMatchObject({ state: 'done', heardAtMs: null });
    });

    it('has the guest’s device trips only, asking the server nothing', async () => {
        const it = await setup(true);
        it.set.signedIn = false;
        it.set.device = [tripRecord('a', OWNER), tripRecord('b', OWNER, { running: true })];
        await it.trips.loadFinder();
        expect(it.calls.list).toBe(0);
        expect(it.calls.lines).toHaveLength(0);
        expect(it.trips.finderRows().mine.map((row) => [row.uuid, row.openable])).toEqual([
            ['a', true],
            ['b', false],
        ]);
    });
});

describe('Shared with me', () => {
    /** A trip of `GET trips/shared`, as the server writes it: the summary of the cut, the sharer and whether it is new. */
    const sharedTrip = (uuid: string, owner: string, extra: Record<string, unknown> = {}) => ({
        uuid,
        name: `Tur ${uuid}`,
        started_at_ms: T0,
        ended_at_ms: T0 + 1000,
        utc_offset_s: 3600,
        totals: { distance_m: 2500 },
        access: 'friend',
        owner: { name: owner, username: owner.toLowerCase() },
        shared_at: '2026-12-18T09:00:00.000Z',
        new: true,
        ...extra,
    });
    const answer = (...trips: unknown[]): Reply => ({ status: 200, body: { trips, server_time: 'T' } });

    it.each(['123', 0, -1, 7.5, Number.MAX_SAFE_INTEGER + 1, {}, undefined])(
        'refuses a supplied malformed receipt %j instead of posting a legacy acknowledgement',
        async (receipt) => {
            const h = await setup();
            h.set.sharedList = answer(sharedTrip('one', 'Ola'));
            h.set.sharedList.body!.seen_through = receipt;
            await h.trips.loadFinder();
            expect(h.calls.seen).toBe(0);
        },
    );
    it.each([
        '1000',
        null,
        [],
        { one: '1000' },
        { one: null },
        { one: 0.5 },
        { one: -3 },
        { one: Number.MAX_SAFE_INTEGER },
    ])('conceals the unverified list when supplied expiry metadata is malformed %j', async (expiry) => {
        const h = await setup();
        h.set.sharedList = answer(sharedTrip('one', 'Ola'));
        h.set.sharedList.body!.expires_in_ms = expiry;
        await h.trips.loadFinder();
        expect(h.trips.state.shared).toEqual([]);
        expect(h.calls.seen).toBe(0);
    });
    it('never acknowledges the whole list when an individual row could not be parsed', async () => {
        const h = await setup();
        h.set.sharedList = answer(sharedTrip('s1', 'Ola'), sharedTrip('s2', 'Kari', { owner: null }));
        h.set.sharedList.body!.expires_in_ms = { s1: 500 };
        await h.trips.loadFinder();
        expect(h.trips.state.shared.map((row) => row.uuid)).toEqual(['s1']);
        expect(h.calls.seen).toBe(0);
        expect(h.set.badgeCleared).toBe(0);
        await vi.advanceTimersByTimeAsync(500);
        expect(h.trips.state.shared).toEqual([]);
        h.set.sharedList = answer(sharedTrip('s2', 'Kari'));
        await h.trips.refreshShared(() => true);
        expect(h.calls.seen).toBe(0);
    });
    it.each([true, false])(
        'a first empty finder retires unverified heat loaded before it (held = %s)',
        async (held) => {
            const h = await setup();
            h.set.settings = { ...h.set.settings, heat: true, heatFriends: true };
            const old = { status: 200, body: heatAnswer(1, [[10, 60]]) };
            let finish!: (reply: Reply) => void;
            if (held) h.deps.api.heat = () => new Promise((resolve) => (finish = resolve));
            else h.set.heat = old;
            h.trips.viewSettled(view());
            await vi.advanceTimersByTimeAsync(SETTLE_MS);
            if (!held) expect(h.trips.state.heat.trails?.map((trail) => trail.parts[0]!.line[0]![0])).toEqual([10]);
            h.deps.api.heat = async () => ({ status: 200, body: { trails: [] } });
            await h.trips.loadFinder();
            if (held) finish(old);
            await vi.advanceTimersByTimeAsync(0);
            expect(h.trips.state.heat.trails ?? []).toEqual([]);
        },
    );

    it("lists what friends shared in a group of its own, in the server's order, with the sharer's name for the place", async () => {
        const it = await setup();
        it.set.sharedList = answer(sharedTrip('s1', 'Ola'), sharedTrip('s2', 'Kari', { name: undefined, new: false }));

        await it.trips.loadFinder();

        const groups = it.trips.finderRows();
        expect(groups.shared.map((row) => [row.uuid, row.owner, row.openable, row.state])).toEqual([
            ['s1', 'Ola', true, 'done'],
            ['s2', 'Kari', true, 'done'],
        ]);
        expect(groups.shared[0]).toMatchObject({ name: 'Tur s1', distanceM: 2500, awayM: null, lines: null });
        // A trip with no name of its own is named by its date, at the trip's own offset.
        expect(groups.shared[1]!.name).not.toBe('');
        // They are in no other group: not Nearby (they have no line here), not My tracks.
        expect(groups.nearby).toEqual([]);
        expect(groups.mine).toEqual([]);
    });

    it('marks the list as seen once when something in it is new, and tells the page so that the badge goes', async () => {
        const it = await setup();
        it.set.sharedList = answer(sharedTrip('s1', 'Ola'), sharedTrip('s2', 'Kari', { new: false }));

        await it.trips.loadFinder();

        expect(it.calls.sharedList).toBe(1);
        expect(it.calls.seen).toBe(1);
        expect(it.set.badgeCleared).toBe(1);
    });

    it('keeps a shared trip’s drawing apart from the lines the map is given', async () => {
        const it = await setup();
        const drawing = [
            [
                [10, 60],
                [10.01, 60.01],
            ],
        ];
        it.set.sharedList = answer(
            sharedTrip('s1', 'Ola', { drawing }),
            sharedTrip('s2', 'Pia', { drawing: [[[10, 60]], 'nonsense'] }),
            sharedTrip('s3', 'Kari'),
        );
        await it.trips.loadFinder();
        const rows = it.trips.finderRows().shared.map((row) => [row.uuid, row.lines, row.picture]);
        expect(rows).toEqual([
            ['s1', null, drawing],
            ['s2', null, null],
            ['s3', null, null],
        ]);
    });

    it('does not mark anything as seen when nothing is new, or when the list could not be read', async () => {
        const old = await setup();
        old.set.sharedList = answer(sharedTrip('s1', 'Ola', { new: false }));
        await old.trips.loadFinder();
        expect(old.calls.seen).toBe(0);
        expect(old.set.badgeCleared).toBe(0);
        expect(old.trips.finderRows().shared).toHaveLength(1);

        const broken = await setup();
        broken.set.sharedList = { status: 500 };
        await broken.trips.loadFinder();
        expect(broken.calls.seen).toBe(0);
        expect(broken.trips.finderRows().shared).toEqual([]);
    });

    it('keeps the badge when the server did not answer the seen call: the trips are still new', async () => {
        const it = await setup();
        it.set.sharedList = answer(sharedTrip('s1', 'Ola'));
        it.set.markSeen = { status: 500 };

        await it.trips.loadFinder();

        expect(it.calls.seen).toBe(1);
        expect(it.set.badgeCleared).toBe(0);
    });

    it('asks nothing of a guest, and drops an answer that comes after the account went', async () => {
        const guest = await setup();
        guest.set.signedIn = false;
        await guest.trips.loadFinder();
        expect(guest.calls.sharedList).toBe(0);

        const it = await setup();
        let finish: (reply: Reply) => void = () => {};
        it.deps.api.sharedTrips = () => new Promise<Reply>((resolve) => (finish = resolve));
        const loading = it.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(0);
        it.trips.reset();
        finish(answer(sharedTrip('s1', 'Ola')));
        await loading;
        expect(it.trips.finderRows().shared).toEqual([]);
        expect(it.calls.seen).toBe(0);
    });

    it("opens a friend's trip in review through the one read of a trip, as the cut trip with the sharer's name and the share's GPX", async () => {
        const it = await setup(true);
        it.set.trip = {
            status: 200,
            body: {
                trip: {
                    uuid: 's1',
                    name: 'Ola sin tur',
                    started_at_ms: T0,
                    ended_at_ms: T0 + 1,
                    totals: { distance_m: 300 },
                    access: 'friend',
                    owner: { name: 'Ola', username: 'ola' },
                    gpx: false,
                    cut: { start_m: 200, end_m: 200, empty: false },
                },
                track: { lon: [10, 10], lat: [60, 60.001], ele: [1, 2], starts: [] },
            },
        };

        await it.trips.openReview('s1');

        const trip = it.trips.state.review!.trip!;
        expect(it.calls.trip).toEqual(['s1']);
        expect(trip).toMatchObject({ onDevice: false, onServer: false, shared: { owner: 'Ola', gpx: false } });
    });

    it.each([
        ['no access at all', undefined],
        ['an access this page does not know', 'link'],
        ['an access that is not text', 7],
    ])(
        'offers the owner\'s rows (share, page, rename, delete) only on the word "owner", not for %s',
        async (_what, access) => {
            const it = await setup(true);
            it.set.trip = {
                status: 200,
                body: {
                    trip: { uuid: 's', name: 'Ukjent', started_at_ms: T0, ended_at_ms: T0 + 1, totals: {}, access },
                    track: { lon: [10, 10], lat: [60, 60.001], ele: [], starts: [] },
                },
            };

            await it.trips.openReview('s');

            // Unknown ownership is no ownership: the trip is shown, with nothing to change or share, and no sharer's name to say.
            expect(it.trips.state.review!.trip).toMatchObject({ onServer: false, shared: null });
        },
    );

    it("gives the account's own trip no sharer", async () => {
        const it = await setup(true);
        it.set.trip = {
            status: 200,
            body: {
                trip: { uuid: 's', name: 'Min', started_at_ms: T0, ended_at_ms: T0 + 1, access: 'owner', totals: {} },
                track: { lon: [10, 10], lat: [60, 60.001], ele: [], starts: [] },
            },
        };

        await it.trips.openReview('s');

        expect(it.trips.state.review!.trip).toMatchObject({ onServer: true, shared: null });
    });
});

describe('the review', () => {
    const walk = (lat0: number): Fix[] =>
        Array.from({ length: 5 }, (_, n) => ({
            n,
            t: T0 + n * 1000,
            lat: lat0 + n * 0.001,
            lon: 10,
            hidden: false,
            ele: 100 + n * 10,
        }));

    it('reads a trip of the device from its originals, leaving out the hidden stretch', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('d', OWNER, { typedName: 'Tur', runMs: 90_000, distanceM: 444 })];
        it.set.fixes = { d: [...walk(60), { n: 9, t: T0 + 9000, lat: 61, lon: 10, hidden: true }] };
        await it.trips.openReview('d');
        const review = it.trips.state.review!;
        expect(review.status).toBe('ready');
        expect(review.trip).toMatchObject({ name: 'Tur', onDevice: true, durationS: 90, ascentM: 40 });
        expect(review.trip!.segments[0]).toHaveLength(5);
        expect(it.calls.trip).toEqual([]);
        expect(it.set.closedFinder).toBe(1);
        // The samples carry the distance along the line, from 0 to about 444 m (5 points 111 m apart).
        const last = review.trip!.samples.at(-1)!;
        expect(last.alongM).toBeGreaterThan(440);
        expect(last.alongM).toBeLessThan(450);
    });

    it('reads a trip of the account the device does not hold from the server, thinned', async () => {
        const it = await setup(true);
        it.set.trip = {
            status: 200,
            body: {
                trip: {
                    uuid: 's',
                    name: 'Server',
                    started_at_ms: T0,
                    ended_at_ms: T0 + 1,
                    totals: { distance_m: 300, ascent_m: 12, duration_s: 600 },
                },
                track: { lon: [10, 10, 10.01], lat: [60, 60.001, 60.001], ele: [1, 2, 3], starts: [0, 2] },
            },
        };
        await it.trips.openReview('s');
        const trip = it.trips.state.review!.trip!;
        expect(it.calls.trip).toEqual(['s']);
        expect(trip).toMatchObject({ name: 'Server', onDevice: false, ascentM: 12, durationS: 600 });
        // The break starts a segment of one place, which is not a line.
        expect(trip.segments).toEqual([
            [
                [10, 60],
                [10, 60.001],
            ],
        ]);
    });

    it('opens a trip of the device under the name it has now, also when it was opened under another before', async () => {
        const it = await setup(true);
        const fixes = [0, 1].map((n) => ({ n, t: T0 + n * 5000, lat: 60 + n * 0.001, lon: 10, hidden: false }));
        it.set.fixes = { d: fixes };
        it.set.device = [tripRecord('d', OWNER, { name: 'Tur' })];
        await it.trips.openReview('d');
        expect(it.trips.state.review!.trip!.name).toBe('Tur');
        // The account's list has told of a new one since.
        it.set.device = [tripRecord('d', OWNER, { name: 'Rundt vannet' })];
        await it.trips.openReview('d');
        expect(it.trips.state.review!.trip!.name).toBe('Rundt vannet');
    });

    // R48: a bump of three fixes, 5 s apart, is gone from a recording; without the times it would be 40 m of ascent.
    const bumpy = [100, 100, 100, 100, 100, 140, 140, 140, 100, 100, 100];

    it('smooths a trip of the device by its fixes’ times: the profile’s heights and the ascent', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('d', OWNER, { typedName: 'Tur' })];
        it.set.fixes = {
            d: bumpy.map((ele, n) => ({ n, t: T0 + n * 5000, lat: 60 + n * 0.001, lon: 10, hidden: false, ele })),
        };
        await it.trips.openReview('d');
        const trip = it.trips.state.review!.trip!;

        expect(trip.samples.map((sample) => sample.ele)).toEqual(bumpy.map(() => 100));
        expect(trip.ascentM).toBe(0);
    });

    it('smooths the profile of a trip read from the server by the times of its track', async () => {
        const it = await setup(true);
        it.set.trip = {
            status: 200,
            body: {
                trip: { uuid: 's', name: 'Server', started_at_ms: T0, ended_at_ms: T0 + 50_000 },
                track: {
                    t: bumpy.map((_, n) => T0 + n * 5000),
                    lon: bumpy.map(() => 10),
                    lat: bumpy.map((_, n) => 60 + n * 0.001),
                    ele: bumpy,
                    starts: [0],
                },
            },
        };
        await it.trips.openReview('s');

        expect(it.trips.state.review!.trip!.samples.map((sample) => sample.ele)).toEqual(bumpy.map(() => 100));
    });

    it('fails for a trip it cannot read, and for a guest’s trip that is not on the device', async () => {
        const it = await setup(true);
        await it.trips.openReview('nope');
        expect(it.trips.state.review).toMatchObject({ uuid: 'nope', status: 'failed', trip: null });
        it.set.signedIn = false;
        await it.trips.openReview('other');
        expect(it.trips.state.review?.status).toBe('failed');
        expect(it.calls.trip).toEqual(['nope']);
    });

    it('does not open while a walk is recorded', async () => {
        const it = await setup(true);
        it.set.walking = true;
        await it.trips.openReview('x');
        expect(it.trips.state.review).toBeNull();
    });

    it('ignores the old response and its cache entry after closing and reopening the same trip', async () => {
        const { deps, trips } = await setup(true);
        const reply = (name: string): Reply => ({
            status: 200,
            body: {
                trip: { uuid: 's', name, started_at_ms: T0 },
                track: { lon: [10, 10], lat: [60, 60.001], ele: [1, 2], starts: [0] },
            },
        });
        let finish!: (reply: Reply) => void;
        deps.api.trip = () => new Promise((resolve) => (finish = resolve));
        const old = trips.openReview('s');
        await vi.advanceTimersByTimeAsync(0);
        trips.closeReview();
        deps.api.trip = async () => reply('current');
        await trips.openReview('s');
        finish(reply('old'));
        await old;
        expect(trips.state.review?.trip?.name).toBe('current');
        await trips.startFollow('s');
        expect(trips.state.follow?.name).toBe('current');
    });

    it('lets a trip that was overtaken by another go', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('a', OWNER), tripRecord('b', OWNER)];
        it.set.fixes = { a: walk(60), b: walk(61) };
        const first = it.trips.openReview('a');
        await it.trips.openReview('b');
        await first;
        expect(it.trips.state.review?.uuid).toBe('b');
    });

    it('moves the dot with the handle, and a touch of the handle stops the play', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('d', OWNER)];
        it.set.fixes = { d: walk(60) };
        await it.trips.openReview('d');
        it.trips.togglePlay();
        expect(it.trips.state.review!.playing).toBe(true);
        it.trips.setProgress(0.5);
        expect(it.trips.state.review).toMatchObject({ playing: false, progress: 0.5 });
        it.trips.setProgress(7);
        expect(it.trips.state.review!.progress).toBe(1);
    });

    it('plays the whole trip in 30 seconds, whatever its length, and starts over from the end', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('d', OWNER)];
        it.set.fixes = { d: walk(60) };
        await it.trips.openReview('d');
        it.trips.togglePlay();
        await vi.advanceTimersByTimeAsync(PLAY_MS / 2);
        expect(it.trips.state.review!.progress).toBeCloseTo(0.5, 1);
        await vi.advanceTimersByTimeAsync(PLAY_MS / 2 + 200);
        expect(it.trips.state.review).toMatchObject({ progress: 1, playing: false });
        it.trips.togglePlay();
        expect(it.trips.state.review).toMatchObject({ progress: 0, playing: true });
        it.trips.togglePlay();
        expect(it.trips.state.review!.playing).toBe(false);
    });

    it('finds the place and the distance between two samples', () => {
        const samples = [
            { at: [10, 60] as [number, number], ele: 1, alongM: 0 },
            { at: [11, 62] as [number, number], ele: 2, alongM: 100 },
        ];
        expect(pointAt(samples, 0.25)).toEqual({ at: [10.25, 60.5], alongM: 25 });
        expect(pointAt(samples, 2)).toEqual({ at: [11, 62], alongM: 100 });
        expect(pointAt(samples, -1)).toEqual({ at: [10, 60], alongM: 0 });
        expect(pointAt([], 0.5)).toBeNull();
    });

    it('opens a walk with one fix, so that its menu has the GPX', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('one', OWNER)];
        it.set.fixes = { one: walk(60).slice(0, 1) };
        await it.trips.openReview('one');
        expect(it.trips.state.review).toMatchObject({ status: 'ready' });
        expect(it.trips.state.review!.trip!.segments).toEqual([]);
    });
});

/** A trip `d` of the device, open in the review. */
const openRoute = async (it: Setup) => {
    it.set.device = [tripRecord('d', OWNER, { typedName: 'Rute' })];
    // 20 points 100 m apart going north.
    it.set.fixes = {
        d: Array.from({ length: 21 }, (_, n) => ({
            n,
            t: T0 + n * 1000,
            lat: 60 + (n * 100) / 111_195,
            lon: 10,
            hidden: false,
        })),
    };
    await it.trips.openReview('d');
};

describe('following', () => {
    it('goes on with the route being followed when the next Follow fails: the bar stays, and takes fixes', async () => {
        const it = await setup(true);
        await openRoute(it);
        expect(await it.trips.startFollow('d')).toBe(true);
        // A trip whose two places are the same one has no length to follow.
        it.set.device = [...it.set.device, tripRecord('still', OWNER)];
        it.set.fixes = {
            ...it.set.fixes,
            still: [0, 1].map((n) => ({ n, t: T0 + n, lat: 60, lon: 10, hidden: false })),
        };
        expect(await it.trips.startFollow('still')).toBe(false);
        expect(it.trips.state.follow!.uuid).toBe('d');
        it.trips.fix(here(60 + 1000 / 111_195, 10));
        expect(it.trips.state.follow!.seen!.along!.toEndM).toBeCloseTo(1000, -1);
    });

    it('follows the route of a reviewed trip: the review closes, the position is wanted, the numbers are the core’s', async () => {
        const it = await setup(true);
        await openRoute(it);
        expect(await it.trips.startFollow('d')).toBe(true);
        expect(it.trips.state.review).toBeNull();
        expect(it.set.wanted).toBe(1);
        const follow = it.trips.state.follow!;
        expect(canShareRoute(follow)).toBe(true);
        expect(follow).not.toHaveProperty('shared');
        expect(follow).toMatchObject({
            name: 'Rute',
            way: { closed: false },
            seen: null,
            walked: [],
            goal: null,
            tell: false,
        });
        expect(follow.way!.lengthM).toBeGreaterThan(1990);
        // How far each end is, whichever way they mean to go.
        it.trips.fix(here(60 + 500 / 111_195, 10));
        const { seen } = it.trips.state.follow!;
        expect([seen!.along!.toStartM, seen!.along!.toEndM].map((metres) => Math.round(metres / 10) * 10)).toEqual([
            500, 1500,
        ]);
        expect(seen!.off).toBe(false);
    });

    /** The place so far north and east of the route's start. */
    const at = (north: number, east = 0) =>
        here(60 + north / 111_195, 10 + east / (111_195 * Math.cos((60 * Math.PI) / 180)));
    async function followed() {
        const it = await setup(true);
        await openRoute(it);
        await it.trips.startFollow('d');
        return {
            ...it,
            follow: () => it.trips.state.follow!,
            go: (north: number, east = 0) => it.trips.fix(at(north, east)),
        };
    }
    const lengthOf = (lines: Lines) =>
        lines.reduce(
            (sum, line) =>
                sum + line.slice(1).reduce((all, [, lat], i) => all + Math.abs(lat - line[i]![1]) * 111_195, 0),
            0,
        );

    it('shows that they are off the route and how far, and tells nothing they have not asked for (R27)', async () => {
        const it = await followed();
        it.go(100);
        // One far fix is no stray; the second is.
        it.go(300, 200);
        expect(it.follow().seen!.off).toBe(false);
        it.go(300, 200);
        const { off, awayM, nearest } = it.follow().seen!;
        expect([off, Math.round(awayM)]).toEqual([true, 200]);
        expect(nearest.lat).toBeCloseTo(at(300).lat, 5);
        expect(nearest.lon).toBeCloseTo(10, 5);
        it.go(400);
        it.go(500);
        expect(it.follow()).toMatchObject({ seen: { off: false }, strays: 0, returns: 0 });
    });

    it('counts a stray and a return once each, each time, for whoever has asked to be told', async () => {
        const it = await followed();
        it.go(100);
        it.trips.tellFollow(true);
        for (const [north, east] of [[300, 200], [300, 200], [350, 200], [400, 0], [500, 0]]) it.go(north!, east); // prettier-ignore
        expect(it.follow()).toMatchObject({ strays: 1, returns: 1 });
        for (const [north, east] of [[600, 90], [600, 90], [700, 0], [700, 0]]) it.go(north!, east); // prettier-ignore
        expect(it.follow()).toMatchObject({ strays: 2, returns: 2 });
        it.trips.tellFollow(false);
        for (const [north, east] of [[600, 90], [600, 90], [700, 0], [700, 0]]) it.go(north!, east); // prettier-ignore
        expect(it.follow()).toMatchObject({ strays: 2, returns: 2 });
    });

    it('has what is walked of it drawn, whichever way it is walked and wherever it is joined', async () => {
        const it = await followed();
        // Joined half way, gone towards the start, then a detour and on again.
        for (const north of [1000, 900, 800, 700]) it.go(north);
        expect(lengthOf(it.follow().walked)).toBeCloseTo(300, -1);
        const before = it.follow().walked;
        it.go(698);
        // Two metres more are not worth a new line on the map.
        expect(it.follow().walked).toBe(before);
        for (const [north, east] of [[600, 300], [400, 300]]) it.go(north!, east); // prettier-ignore
        for (const north of [300, 200]) it.go(north);
        expect(it.follow().walked).toHaveLength(2);
        expect(lengthOf(it.follow().walked)).toBeCloseTo(400, -1);
    });

    it('has a goal the person chooses, with the way to it, and tells of a stray while it has one', async () => {
        const it = await followed();
        it.go(500);
        it.trips.aimFollow('start');
        expect(it.follow()).toMatchObject({ goal: 'start', tell: true });
        expect(it.follow().toGoal!.leftM).toBeCloseTo(500, -1);
        // The arrows point the way they are to go: south, to the start.
        const [way] = it.follow().towards;
        expect(way![0]![1]).toBeGreaterThan(way!.at(-1)![1]);
        it.trips.aimFollow({ lat: at(1500).lat, lon: 10.0001 });
        expect(it.follow()).toMatchObject({ goal: 'place', tell: true });
        expect(it.follow().toGoal!.leftM).toBeCloseTo(1000, -1);
        expect(it.follow().toGoal!.lon).toBeCloseTo(10, 5);
        it.go(600);
        expect(it.follow().toGoal!.leftM).toBeCloseTo(900, -1);
        it.trips.aimFollow(null);
        expect(it.follow()).toMatchObject({ goal: null, toGoal: null, tell: false, towards: [] });
    });

    it('takes a goal away where it is reached, and goes on with the route', async () => {
        const it = await followed();
        it.go(500);
        it.trips.aimFollow({ lat: at(700).lat, lon: 10 });
        for (const north of [550, 600, 650]) it.go(north);
        expect(it.follow()).toMatchObject({ goal: 'place', reached: 0 });
        for (const north of [690, 700]) it.go(north);
        expect(it.follow()).toMatchObject({ goal: null, toGoal: null, towards: [], tell: false, reached: 1 });
        it.go(800);
        expect(it.follow().seen!.along!.toEndM).toBeCloseTo(1200, -1);
    });

    it('keeps a goal that is chosen before there is a position, until there is one', async () => {
        const it = await followed();
        it.trips.aimFollow('end');
        expect(it.follow()).toMatchObject({ goal: 'end', toGoal: null, towards: [] });
        it.go(100);
        expect(it.follow().toGoal!.leftM).toBeCloseTo(1900, -1);
        expect(lengthOf(it.follow().towards)).toBeCloseTo(1900, -1);
    });

    it('aims at nothing and tells nothing after Stop', async () => {
        const it = await followed();
        it.go(100);
        it.trips.stopFollow();
        it.trips.aimFollow('end');
        it.trips.tellFollow(true);
        expect(it.trips.state.follow).toBeNull();
    });

    it('stops, and a fix after that changes nothing', async () => {
        const it = await setup(true);
        await openRoute(it);
        await it.trips.startFollow('d');
        it.trips.stopFollow();
        expect(it.trips.state.follow).toBeNull();
        it.trips.fix(here(60, 10));
        expect(it.trips.state.follow).toBeNull();
    });

    it('cannot follow a trip with no line, or without the core', async () => {
        const noLine = await setup(true);
        noLine.set.device = [tripRecord('one', OWNER)];
        noLine.set.fixes = { one: [{ n: 0, t: T0, lat: 60, lon: 10, hidden: false }] };
        expect(await noLine.trips.startFollow('one')).toBe(false);
        expect(noLine.trips.state.follow).toBeNull();

        const noCore = await setup(false);
        await openRoute(noCore);
        expect(await noCore.trips.startFollow('d')).toBe(false);
    });
});

describe('following the trip of a share code ("Walk the same trip")', () => {
    const CODE = 'ExampleCode0000000000x';
    /** What `GET /api/shared/{code}` answers for a route of 20 points 100 m apart going north: the cut trip, never more. */
    const sharedRoute = (extra: Record<string, unknown> = {}): Reply => ({
        status: 200,
        body: {
            trip: { uuid: 'shared-trip', name: 'Rute fra Ola', started_at_ms: T0, ...extra },
            track: {
                count: 21,
                t: Array.from({ length: 21 }, (_, n) => T0 + n * 1000),
                lat: Array.from({ length: 21 }, (_, n) => 60 + (n * 100) / 111_195),
                lon: Array.from({ length: 21 }, () => 10),
                ele: Array.from({ length: 21 }, () => 800),
                starts: [],
            },
        },
    });

    it("follows the cut route the code reads, asked for with no account, with the position wanted and the numbers the core's", async () => {
        const it = await setup(true);
        it.set.signedIn = false;
        it.set.shared = sharedRoute();

        expect(await it.trips.startFollowShared(CODE)).toBe(true);

        // Asked of the code's own route, thinned as a followed route is, and never of an account's.
        expect(it.calls.shared).toEqual([[CODE, 2000]]);
        expect(it.calls.trip).toEqual([]);
        expect(it.set.wanted).toBe(1);
        const follow = it.trips.state.follow!;
        expect(follow).toMatchObject({ name: 'Rute fra Ola', source: 'link', seen: null, goal: null });
        expect(canShareRoute(follow)).toBe(false);
        expect(follow.way!.lengthM).toBeGreaterThan(1990);
        expect(follow.segments[0]).toHaveLength(21);
        it.trips.fix(here(60 + 1000 / 111_195, 10));
        expect(it.trips.state.follow!.seen!.along!.toEndM).toBeCloseTo(1000, -1);
    });

    it('names a route that has no name by its date', async () => {
        const it = await setup(true);
        it.set.shared = sharedRoute();
        (it.set.shared.body as { trip: Record<string, unknown> }).trip.name = undefined;

        await it.trips.startFollowShared(CODE);

        expect(it.trips.state.follow!.name).not.toBe('');
    });

    it.each([
        ['a code that is dead', { status: 404 }],
        ['a server that fails', { status: 500 }],
        ['a network that fails', { status: 0 }],
        ['an answer that is not a trip', { status: 200, body: { trip: {} } }],
    ])('says it cannot follow %s', async (_what, reply) => {
        const it = await setup(true);
        it.set.shared = reply as Reply;
        expect(await it.trips.startFollowShared(CODE)).toBe(false);
        expect(it.trips.state.follow).toBeNull();
    });

    it('never asks the server for a text that is not a code', async () => {
        const it = await setup(true);
        it.set.shared = sharedRoute();

        for (const text of ['', 'short', '../../account/me', `${CODE}x`, 'ExampleCode0000000000?', ' '.repeat(22)]) {
            expect(await it.trips.startFollowShared(text), text).toBe(false);
        }

        expect(it.calls.shared).toEqual([]);
    });

    it('cannot follow without the core, and a route with one place is none', async () => {
        const noCore = await setup(false);
        noCore.set.shared = sharedRoute();
        expect(await noCore.trips.startFollowShared(CODE)).toBe(false);

        const one = await setup(true);
        const { body } = sharedRoute() as unknown as { body: { track: Record<string, unknown> } };
        one.set.shared = {
            status: 200,
            body: {
                trip: { uuid: 'x' },
                track: { ...body.track, count: 1, t: [T0], lat: [60], lon: [10], ele: [800] },
            },
        };
        expect(await one.trips.startFollowShared(CODE)).toBe(false);
        expect(one.trips.state.follow).toBeNull();
    });

    it('drops an answer that arrives after the account went', async () => {
        const it = await setup(true);
        it.set.shared = sharedRoute();

        const starting = it.trips.startFollowShared(CODE);
        it.trips.reset();

        expect(await starting).toBe(false);
        expect(it.trips.state.follow).toBeNull();
        expect(it.calls.watched).toEqual([]);
    });

    /** Following the code, which reads for `left` milliseconds more. */
    async function followed(left?: number) {
        const it = await setup(true);
        it.set.shared = { ...sharedRoute(), ...(left === undefined ? {} : { shareUntil: Date.now() + left }) };
        expect(await it.trips.startFollowShared(CODE)).toBe(true);
        return { ...it, watch: it.calls.watched[0]! };
    }

    it('asks about the link while its route is followed, and ends the follow when it reads no more', async () => {
        const it = await followed();
        expect(it.calls.watched).toMatchObject([{ code: CODE, watching: true }]);
        // Nothing is asked while a walk is recorded.
        expect(it.watch.resting()).toBe(false);
        it.set.walking = true;
        expect(it.watch.resting()).toBe(true);
        it.set.walking = false;
        it.set.settings = { ...it.set.settings, heat: true, heatFriends: true };
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(it.trips.state.heat.status).toBe('ready');

        it.watch.clock.hear(0, Date.now());

        expect(it.trips.state.follow).toBeNull();
        expect(it.trips.state.linksEnded).toBe(1);
        expect(it.watch.watching).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        // The link has nothing to do with what friends share: their heat stays.
        expect(it.trips.state.heat.status).toBe('ready');
    });

    it('ends the follow by the latest end of the link, shorter or longer, also with no network', async () => {
        const shorter = await followed(60_000);
        shorter.watch.clock.hear(Date.now() + 1_000, Date.now());
        const longer = await followed(1_000);
        longer.watch.clock.hear(Date.now() + 60_000, Date.now());
        const silent = await followed(1_000);

        await vi.advanceTimersByTimeAsync(1_000);

        expect(shorter.trips.state.follow).toBeNull();
        expect(silent.trips.state.follow).toBeNull();
        expect(longer.trips.state.follow).not.toBeNull();
        await vi.advanceTimersByTimeAsync(59_000);
        expect(longer.trips.state.follow).toBeNull();
    });

    it('follows the same code again after it ended, when its owner has given it more time', async () => {
        const it = await followed(1_000);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(it.trips.state.follow).toBeNull();

        it.set.shared = sharedRoute();
        expect(await it.trips.startFollowShared(CODE)).toBe(true);
        expect(it.calls.watched.map((watch) => watch.watching)).toEqual([false, true]);
    });

    it.each([
        ['Stop following', (it: Setup) => it.trips.stopFollow()],
        ['another account', (it: Setup) => it.trips.reset()],
        ['leaving the page', (it: Setup) => it.trips.dispose()],
    ])('asks no more after %s, and leaves no timer and no word of a link that ended', async (_what, end) => {
        const it = await followed(60_000);
        end(it);

        expect(it.watch.watching).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        it.watch.clock.hear(0, Date.now());
        expect(it.trips.state.linksEnded).toBe(0);
    });

    it('leaves the route that is followed now alone when the link of the one before ends', async () => {
        const it = await followed(1_000);
        await openRoute(it);
        expect(await it.trips.startFollow('d')).toBe(true);
        expect(it.watch.watching).toBe(false);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(it.trips.state.follow!.uuid).toBe('d');
    });
});

describe('switching the route that is followed (own and friends’ trips, links and outings)', () => {
    const CODES = ['ExampleCode0000000000a', 'ExampleCode0000000000b'] as const;
    /** 2 km going north from 60 N, at `lon` degrees east: each route of a test has its own. */
    const line = (lon: number): Lines => [Array.from({ length: 21 }, (_, n) => [lon, 60 + (n * 100) / 111_195])];
    const track = (lon: number) => ({
        t: line(lon)[0]!.map((_, n) => T0 + n * 1000),
        lon: line(lon)[0]!.map((place) => place[0]),
        lat: line(lon)[0]!.map((place) => place[1]),
        ele: line(lon)[0]!.map(() => 800),
        starts: [],
    });
    const tripReply = (uuid: string, lon: number): Reply => ({
        status: 200,
        body: { trip: { uuid, name: uuid, started_at_ms: T0, access: 'owner' }, track: track(lon) },
    });
    const outing = (id: string, lon: number, extra: Partial<FollowableOuting> = {}): FollowableOuting => ({
        id,
        revision: '7',
        name: id,
        start: [lon, 60],
        marks: [],
        credit: '© Kartverket',
        line: line(lon),
        // What is drawn is lighter than what is followed.
        segments: [[line(lon)[0]![0]!, line(lon)[0]!.at(-1)!]],
        ...extra,
    });
    const always = () => true;
    const nextTurn = () => vi.advanceTimersByTimeAsync(0);

    type Kind = 'trip' | 'link' | 'outing';
    interface Held {
        id: string;
        start(): Promise<boolean | undefined | 'followed' | 'failed' | 'dropped'>;
        /** Lets the answer of the start come, as the route or as `reply`. */
        answer(reply?: Reply | null): Promise<void>;
    }
    /** A model whose three kinds of start wait for an answer that the test gives, with the core's starts counted. */
    async function held() {
        const it = await setup(true);
        const waiting = new Map<string, (reply: Reply) => void>();
        const hold = (id: string) => new Promise<Reply>((done) => waiting.set(id, done));
        it.deps.api.trip = (uuid) => (it.calls.trip.push(uuid), hold(uuid));
        it.deps.api.shared = (code, points) => (it.calls.shared.push([code, points]), hold(code));
        const starts = vi.spyOn(it.set.core!, 'follow');
        const route = (kind: Kind, n: 0 | 1): Held => {
            const lon = 10 + n * 0.1 + { trip: 0, link: 0.01, outing: 0.02 }[kind];
            const id = kind === 'link' ? CODES[n] : `${kind}-${n}`;
            return {
                id,
                start: () =>
                    kind === 'trip'
                        ? it.trips.startFollow(id)
                        : kind === 'link'
                          ? it.trips.startFollowShared(id)
                          : it.trips.startFollowOuting(
                                async () => ((await hold(id)).status === 200 ? outing(id, lon) : null),
                                always,
                            ),
                async answer(reply = tripReply(id, lon)) {
                    await nextTurn();
                    waiting.get(id)!(reply!);
                    await nextTurn();
                },
            };
        };
        const run = async (kind: Kind, n: 0 | 1) => {
            const one = route(kind, n);
            const starting = one.start();
            await one.answer();
            expect([true, 'followed']).toContain(await starting);
            starts.mockClear();
            return one;
        };
        /** The route followed is `id` and takes fixes: 1 km up its line there is 1 km to its end. */
        const goesOn = (id: string) => {
            expect(it.trips.state.follow?.uuid).toBe(id);
            it.trips.fix(here(60 + 1000 / 111_195, it.trips.state.follow!.segments[0]![0]![0]));
            expect(it.trips.state.follow!.seen!.along!.toEndM).toBeCloseTo(1000, -1);
        };
        return { ...it, route, run, starts, goesOn };
    }

    const kinds: Kind[] = ['trip', 'link', 'outing'];
    const pairs = kinds.flatMap((first) => kinds.map((second) => [first, second] as const));
    const calledOff = { trip: undefined, link: undefined, outing: 'dropped' } as const;
    const done = { trip: true, link: true, outing: 'followed' } as const;
    const refused = { trip: false, link: false, outing: 'failed' } as const;

    describe.each(pairs)('%s, then at once %s', (first, second) => {
        it.each(['in order', 'the last one first'])('follows the last one pressed only (%s)', async (order) => {
            const it = await held();
            const [a, b] = [it.route(first, 0), it.route(second, 1)];
            // Both are on their way: the answers are asked for before the first of them comes.
            const starting = [a.start()];
            await nextTurn();
            starting.push(b.start());
            for (const one of order === 'in order' ? [a, b] : [b, a]) await one.answer();
            expect(await Promise.all(starting)).toEqual([calledOff[first], done[second]]);
            expect(it.starts).toHaveBeenCalledTimes(1);
            it.goesOn(b.id);
        });

        it('keeps the first when the second cannot be followed, and takes its place when it can', async () => {
            const it = await held();
            const a = await it.run(first, 0);
            const b = it.route(second, 1);
            const failing = b.start();
            it.goesOn(a.id);
            // A dead link, a trip that is gone and an outing that is refused: none of them is the route being followed.
            await b.answer({ status: 404 });
            expect(await failing).toBe(refused[second]);
            it.goesOn(a.id);
            expect(it.trips.state).toMatchObject({ linksEnded: 0, followLost: 0 });
            const again = b.start();
            await b.answer();
            expect(await again).toBe(done[second]);
            it.goesOn(b.id);
            // Only the link whose route is followed is asked about.
            expect(it.calls.watched.filter((watch) => watch.watching).map((watch) => watch.code)).toEqual(
                second === 'link' ? [b.id] : [],
            );
        });

        it('follows neither when Stop is pressed while the second is on its way', async () => {
            const it = await held();
            await it.run(first, 0);
            const b = it.route(second, 1);
            const starting = b.start();
            await nextTurn();
            it.trips.stopFollow();
            await b.answer();
            expect(await starting).toBe(calledOff[second]);
            expect(it.trips.state.follow).toBeNull();
            expect(it.starts).not.toHaveBeenCalled();
        });
    });

    it.each(kinds)('lets an account that changes end both the route followed and a %s on its way', async (kind) => {
        const it = await held();
        await it.run('trip', 0);
        const b = it.route(kind, 1);
        const starting = b.start();
        await nextTurn();
        it.trips.reset();
        await b.answer();
        expect(await starting).toBe({ trip: false, link: false, outing: 'dropped' }[kind]);
        expect(it.trips.state).toMatchObject({ follow: null, followLost: 0 });
    });

    it('says that an outing ended when the account changed, since it is nobody’s', async () => {
        const it = await held();
        await it.run('outing', 0);
        it.trips.reset();
        expect(it.trips.state).toMatchObject({ follow: null, followLost: 1 });
        it.trips.reset();
        expect(it.trips.state.followLost).toBe(1);
    });

    /** A route followed whose right runs out in a second: a friend's trip, or a link. */
    async function expiring(kind: 'trip' | 'link') {
        const it = await held();
        const a = it.route(kind, 0);
        const starting = a.start();
        const reply = tripReply(a.id, 10);
        if (kind === 'trip')
            reply.body!.trip = { ...(reply.body!.trip as object), access: 'friend', owner: { name: 'Anna' }, cut: {} };
        await a.answer({ ...reply, shareUntil: Date.now() + 1_000 });
        expect(await starting).toBe(true);
        return it;
    }
    it.each([
        ['trip', 'outing'],
        ['trip', 'link'],
        ['link', 'outing'],
        ['link', 'trip'],
    ] as const)('ends an expired %s without calling off the %s that is on its way', async (first, second) => {
        const it = await expiring(first);
        const b = it.route(second, 1);
        const starting = b.start();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(it.trips.state.follow).toBeNull();
        expect(it.trips.state.linksEnded).toBe(first === 'link' ? 1 : 0);
        await b.answer();
        expect(await starting).toBe(done[second]);
        it.goesOn(b.id);
    });

    it.each([
        [
            'a friend’s trip whose share has another cut',
            async (it: Setup & Awaited<ReturnType<typeof held>>, friend: Held) => {
                const reply = tripReply(friend.id, 10);
                reply.body!.trip = { ...(reply.body!.trip as object), access: 'friend', cut: { start_m: 500 } };
                const opening = it.trips.openReview(friend.id);
                await friend.answer(reply);
                await opening;
            },
        ],
        ['a trip that is deleted', (it: Setup, friend: Held) => it.trips.remove(friend.id)],
    ])('ends %s without calling off the outing that is on its way', async (_what, end) => {
        const it = await expiring('trip');
        const b = it.route('outing', 1);
        const starting = b.start();
        await nextTurn();
        await end(it, it.route('trip', 0));
        expect(it.trips.state.follow).toBeNull();
        await b.answer();
        expect(await starting).toBe('followed');
        it.goesOn(b.id);
    });

    describe('the link that is followed, pressed again', () => {
        const again = async (reply: Reply) => {
            const it = await held();
            const a = await it.run('link', 0);
            const starting = a.start();
            await a.answer(reply);
            return { it, a, result: await starting };
        };
        it.each([
            ['reads no more', { status: 404 }],
            ['has run out', { ...tripReply('x', 10), shareUntil: 1 }],
        ] as Array<[string, Reply]>)('ends its route when it %s', async (_what, reply) => {
            const { it, result } = await again(reply);
            expect(result).toBe(false);
            expect(it.trips.state).toMatchObject({ follow: null, linksEnded: 1 });
            expect(it.calls.watched[0]!.watching).toBe(false);
        });

        it.each([
            ['the server fails', { status: 500 }],
            ['there is no network', { status: 0 }],
            ['the answer is not a trip', { status: 200, body: { trip: {} } }],
        ] as Array<[string, Reply]>)(
            'keeps its route when %s: that says nothing of the right',
            async (_what, reply) => {
                const { it, a, result } = await again(reply);
                expect(result).toBe(false);
                it.goesOn(a.id);
                expect(it.trips.state.linksEnded).toBe(0);
                expect(it.calls.watched[0]!.watching).toBe(true);
            },
        );

        it('ends its route also when another was pressed meanwhile, and that one still starts', async () => {
            const it = await held();
            const a = await it.run('link', 0);
            const b = it.route('outing', 1);
            const starting = [a.start(), b.start()];
            await a.answer({ status: 404 });
            expect(it.trips.state).toMatchObject({ follow: null, linksEnded: 1 });
            await b.answer();
            expect(await Promise.all(starting)).toEqual([undefined, 'followed']);
            it.goesOn(b.id);
        });

        it('does not take an earlier end from an answer that was asked for before the route it follows', async () => {
            const it = await setup(true);
            const answers: Array<(reply: Reply) => void> = [];
            it.deps.api.shared = () => new Promise((done) => answers.push(done));
            const first = it.trips.startFollowShared(CODES[0]);
            await nextTurn();
            const soon = Date.now() + 1_000;
            await vi.advanceTimersByTimeAsync(100);
            const second = it.trips.startFollowShared(CODES[0]);
            await nextTurn();
            answers[1]!(tripReply('x', 10));
            expect(await second).toBe(true);
            answers[0]!({ ...tripReply('x', 10), shareUntil: soon });
            expect(await first).toBeUndefined();
            await vi.advanceTimersByTimeAsync(2_000);
            expect(it.trips.state.follow).not.toBeNull();
        });
    });

    describe('an outing', () => {
        it('is followed on its whole line and drawn on the lighter one, with the finder and the review closed', async () => {
            const it = await setup(true);
            await openRoute(it);
            it.set.closedFinder = 0;
            it.set.position = here(60, 10.5);
            const follow = vi.spyOn(it.set.core!, 'follow');
            const found = outing('o', 10.5);
            expect(await it.trips.startFollowOuting(async () => found, always)).toBe('followed');
            expect(canShareRoute(it.trips.state.follow)).toBe(true);
            expect(follow.mock.calls).toEqual([[found.line]]);
            const { line: _whole, name, segments, ...rest } = found;
            // The fix that was there already is the first of the walk.
            expect(it.trips.state.follow).toMatchObject({
                source: 'outing',
                uuid: 'o',
                name,
                outing: rest,
            });
            expect(it.trips.state.follow!.seen!.along!.toEndM).toBeCloseTo(2000, -1);
            expect(it.trips.state.follow!.segments).toBe(segments);
            expect(JSON.stringify(it.trips.state.follow)).not.toContain('"line"');
            expect(it.trips.state.review).toBeNull();
            expect([it.set.closedFinder, it.set.wanted]).toEqual([1, 1]);
        });

        it('that comes back the way it went is drawn once, and what is walked of it on either leg is on that line', async () => {
            const it = await setup(true);
            const out = line(10)[0]!;
            const found = outing('o', 10, {
                line: [[...out, ...out.slice(0, -1).reverse()]],
                segments: [[out[0]!, out.at(-1)!]],
                returns: true,
            });
            await it.trips.startFollowOuting(async () => found, always);
            const go = (north: number) => it.trips.fix(here(60 + north / 111_195, 10));
            for (const north of [0, 500, 1000, 1500, 2000, 1500]) go(north);
            const { way, walked, seen } = it.trips.state.follow!;
            expect([way!.closed, Math.round(way!.lengthM / 10) * 10]).toEqual([true, 4000]);
            expect(walked).toHaveLength(1);
            expect(walked[0]!.at(-1)![1]).toBeCloseTo(out.at(-1)![1], 5);
            // On the way home: the rest of the way back, and all of it that lies behind them.
            expect(
                [seen!.along!.toEndM, seen!.along!.toStartM].map((metres) => Math.round(metres / 100) * 100),
            ).toEqual([1500, 2500]);
        });

        describe('that is a marked route that branches', () => {
            const east = 10 + 0.02;
            /** Three lines that meet at 60.005 north: from the south, on to the north, and one from the east towards the junction. */
            const lines = [
                [[10, 60], [10, 60.005]],
                [[10, 60.005], [10, 60.01]],
                [[east, 60.005], [10, 60.005]],
            ] as Lines; // prettier-ignore
            const lengths = [556, 556, 1112];
            async function branching() {
                const it = await setup(true);
                const found = { ...outing('n', 10, { line: lines, segments: lines }), marks: [], lengths };
                expect(await it.trips.startFollowOuting(async () => found, always)).toBe('followed');
                return {
                    ...it,
                    follow: () => it.trips.state.follow!,
                    go: (lat: number, lon = 10) => it.trips.fix(here(lat, lon)),
                };
            }

            it('is followed as its lines, with no way through it and nothing of an end', async () => {
                const it = await branching();
                expect(it.follow()).toMatchObject({ uuid: 'n', way: null, segments: lines, seen: null });
                it.go(60.003, 10.0005);
                expect(it.follow().seen).toMatchObject({ off: false, along: null, nearest: { lon: 10 } });
                expect(it.follow().seen!.awayM).toBeCloseTo(27.8, 0);
                expect(JSON.stringify(it.follow())).not.toContain('lengths');
            });

            it('has what is walked of each line drawn on it, from one into another', async () => {
                const it = await branching();
                for (const north of [60.002, 60.0035, 60.005]) it.go(north);
                for (const lon of [10.004, 10.008]) it.go(60.005, lon);
                const { walked } = it.follow();
                expect(walked).toHaveLength(2);
                expect(walked.map((line) => line.map(([lon, lat]) => [+lon.toFixed(4), +lat.toFixed(4)]))).toEqual([
                    [[10, 60.002], [10, 60.005]],
                    [[10.008, 60.005], [10, 60.005]],
                ]); // prettier-ignore
            });

            it('takes no goal, and tells whoever asked that they leave it and are back', async () => {
                const it = await branching();
                it.go(60.002);
                it.trips.aimFollow('end');
                it.trips.aimFollow({ lat: 60.004, lon: 10 });
                expect(it.follow()).toMatchObject({ goal: null, toGoal: null, tell: false, towards: [] });
                it.trips.tellFollow(true);
                for (let n = 0; n < 3; n++) it.go(60.002, 10.005);
                expect(it.follow()).toMatchObject({ seen: { off: true }, strays: 1, returns: 0 });
                for (let n = 0; n < 3; n++) it.go(60.002);
                expect(it.follow()).toMatchObject({ seen: { off: false }, strays: 1, returns: 1, reached: 0 });
            });
        });

        it('reads its line again after Stop: nothing of it is kept', async () => {
            const it = await setup(true);
            const read = vi.fn(async () => outing('o', 10));
            await it.trips.startFollowOuting(read, always);
            it.trips.stopFollow();
            await it.trips.startFollowOuting(read, always);
            expect(read).toHaveBeenCalledTimes(2);
        });

        it.each([
            ['cannot be read', async () => null],
            ['fails while it is read', async () => Promise.reject(new Error('no code'))],
            ['has no length', async () => outing('o', 10, { line: [[[10, 60], [10, 60]]] })], // prettier-ignore
            ['has a place that is no number', async () => outing('o', 10, { line: [[[10, 60], [NaN, 61], [10, 62]]] })], // prettier-ignore
        ])('that %s leaves the route followed before alone', async (_what, read) => {
            const it = await held();
            const a = await it.run('trip', 0);
            expect(await it.trips.startFollowOuting(read, always)).toBe('failed');
            it.goesOn(a.id);
        });

        it('is not read without the core', async () => {
            const it = await setup(false);
            const read = vi.fn(async () => outing('o', 10));
            expect(await it.trips.startFollowOuting(read, always)).toBe('failed');
            expect(read).not.toHaveBeenCalled();
        });

        it.each<[string, (it: Setup) => unknown]>([
            ['Stop', ({ trips }) => trips.stopFollow()],
            ['a newer start', ({ trips }) => trips.startFollowOuting(async () => outing('p', 11), always)],
            ['another account', ({ trips }) => trips.reset()],
        ])('is told at once by %s, with its line still on its way', async (_what, overtake) => {
            const it = await setup(true);
            const starting = it.trips.startFollowOuting(() => new Promise(() => {}), always);
            await nextTurn();
            overtake(it);
            expect(await Promise.race([starting, nextTurn().then(() => 'still waiting')])).toBe('dropped');
        });

        it.each([
            ['before it is read', 0],
            ['while it is read', 1],
        ])('is dropped when the person no longer wants it (%s), and the route before goes on', async (_when, reads) => {
            const it = await held();
            const a = await it.run('link', 0);
            let wanted = reads > 0;
            const read = vi.fn(async () => ((wanted = false), outing('o', 10)));
            expect(await it.trips.startFollowOuting(read, () => wanted)).toBe('dropped');
            expect(read).toHaveBeenCalledTimes(reads);
            expect(it.starts).not.toHaveBeenCalled();
            it.goesOn(a.id);
        });

        it('is dropped when a walk begins after its line has come, and one that is followed goes through a whole walk', async () => {
            const it = await held();
            const a = await it.run('outing', 0);
            const requests = structuredClone({ ...it.calls, watched: [] });
            const read = async () => ((it.set.walking = true), outing('o', 10));
            expect(await it.trips.startFollowOuting(read, always)).toBe('dropped');
            it.goesOn(a.id);
            // What a walk, a lost connection and its end do to what friends shared does not reach an outing.
            it.trips.concealShared();
            await it.trips.refreshShared(always, Promise.resolve('e'.repeat(64)));
            it.trips.sharedHint(always);
            await vi.advanceTimersByTimeAsync(2_001);
            it.set.walking = false;
            it.goesOn(a.id);
            expect({ ...it.calls, watched: [] }).toEqual(requests);
        });

        it('that nobody has come to yet says how far it is, and no one has strayed from it', async () => {
            const it = await setup(true);
            await it.trips.startFollowOuting(async () => outing('o', 10), always);
            it.trips.tellFollow(true);
            const follow = () => it.trips.state.follow!;
            expect(follow().seen).toBeNull();
            const drawn = follow().segments;
            for (const metres of [2000, 1500, 1000, 60]) {
                it.trips.fix(here(60 - metres / 111_195, 10));
                expect(follow().seen!.awayM).toBeCloseTo(metres, 0);
                expect(follow()).toMatchObject({ seen: { off: true }, strays: 0 });
            }
            it.trips.fix(here(60, 10));
            it.trips.fix(here(60, 10));
            expect(follow()).toMatchObject({ seen: { off: false }, strays: 0, returns: 0 });
            // No fix gives the map a new route to draw.
            expect(follow().segments).toBe(drawn);
        });

        it('is not touched by what happens to a trip with the same id: no right, name or delete of a trip is its own', async () => {
            const it = await setup(true);
            const row = {
                uuid: 'same',
                name: 'Morning',
                started_at_ms: T0,
                owner: { name: 'Anna' },
                cut: {},
                gpx: true,
            };
            it.set.sharedList = { status: 200, body: { trips: [row] } };
            await it.trips.loadFinder();
            expect(it.trips.state.shared).toHaveLength(1);
            await it.trips.startFollowOuting(async () => outing('same', 10), always);
            const followed = it.trips.state.follow;
            expect(await it.trips.rename('same', 'Another name')).toBe('ok');
            it.set.sharedList = { status: 200, body: { trips: [] } };
            await it.trips.loadFinder();
            await it.trips.remove('same');
            it.trips.concealShared();
            expect(it.trips.state.follow).toBe(followed);
            expect(it.trips.checkingSharedFollow()).toBe(false);
        });
    });

    describe.each(kinds)('a core that breaks down under a %s', (kind) => {
        /** The real core's nearest point to nowhere: it traps, and answers nothing after it. */
        const breakDown = (it: Setup) => it.set.core!.distanceToLine(line(10), { lat: NaN, lon: 10 });

        it('takes the bar away at the next fix and says so once', async () => {
            const it = await held();
            const a = await it.run(kind, 0);
            it.goesOn(a.id);
            breakDown(it);
            it.trips.fix(here(60, 10));
            it.trips.fix(here(60, 10));
            expect(it.trips.state).toMatchObject({ follow: null, followLost: 1, linksEnded: 0 });
            expect(it.calls.watched.every((watch) => !watch.watching)).toBe(true);
        });

        it('takes it away when another start finds out first', async () => {
            const it = await held();
            await it.run('trip', 0);
            breakDown(it);
            const b = it.route(kind, 1);
            const starting = b.start();
            await b.answer();
            // The loss is what there is to say; only the finder has a place of its own for why the outing was not followed.
            expect(await starting).toBe(kind === 'outing' ? 'failed' : undefined);
            expect(it.trips.state).toMatchObject({ follow: null, followLost: 1 });
        });
    });

    it('keeps the bar when a fix has no answer but the route is alive', async () => {
        const it = await held();
        const a = await it.run('trip', 0);
        it.trips.fix(here(NaN, 10));
        expect(it.trips.state.followLost).toBe(0);
        it.goesOn(a.id);
    });

    it('takes back the read of a fixture’s trip whose right ends, also when an earlier start has finished meanwhile', async () => {
        const it = await setup(true);
        const row = {
            uuid: 'fixture',
            name: 'Morning',
            started_at_ms: T0,
            owner: { name: 'Anna' },
            cut: {},
            gpx: true,
        };
        it.set.sharedList = { status: 200, body: { trips: [row] } };
        await it.trips.loadFinder();
        it.trips.state.shared = it.trips.state.shared.map((one) => ({ ...one, preview: { uuid: 'fixture' } as never }));
        const answers: Array<(reply: Reply) => void> = [];
        let stale: AbortSignal | undefined;
        it.deps.api.trip = (_uuid, _points, signal) => ((stale = signal), new Promise((done) => answers.push(done)));
        const first = it.trips.startFollow('own');
        await nextTurn();
        const second = it.trips.startFollow('fixture');
        await nextTurn();
        answers[0]!(tripReply('own', 10));
        expect(await first).toBeUndefined();
        expect(stale!.aborted).toBe(false);
        it.trips.concealShared();
        expect(stale!.aborted).toBe(true);
        answers[1]!(tripReply('fixture', 10));
        expect(await second).toBe(false);
    });
});

describe('the trip’s menu', () => {
    it('renames a trip everywhere it is shown, and tidies the name first', async () => {
        const it = await setup(true);
        it.set.lines = collection(feature('s', northFrom(60, 10), { name: 'Før' }));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        it.set.trip = {
            status: 200,
            body: {
                trip: { uuid: 's', name: 'Før', started_at_ms: T0, ended_at_ms: T0 + 1, totals: {} },
                track: { lon: [10, 10.001], lat: [60, 60], starts: [0] },
            },
        };
        await it.trips.openReview('s');
        // The ends are trimmed and a pasted line break is a space (`tidyName`).
        expect(await it.trips.rename('s', '  Etter\nturen ')).toBe('ok');
        expect(it.set.renamed).toEqual([['s', 'Etter turen']]);
        expect(it.trips.state.ghosts[0]!.name).toBe('Etter turen');
        expect(it.trips.state.review!.trip!.name).toBe('Etter turen');
        expect(await it.trips.rename('s', '   ')).toBe('invalid');
        expect(it.set.renamed).toHaveLength(1);
    });

    it('draws a cut trip’s new line in place of the old one, also where the view asks for no lines', async () => {
        const it = await setup(true);
        it.set.lines = collection(feature('s', northFrom(60, 10)));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        const key = it.trips.tracksKey();
        // The view reaches a hidden zone from here on.
        it.deps.serverBox = async () => null;
        const kept = [
            [10, 60],
            [10, 60.001],
        ];
        it.set.trip = {
            status: 200,
            body: {
                trip: { uuid: 's', name: null, access: 'owner', started_at_ms: T0, ended_at_ms: T0 + 1, totals: {} },
                track: { lon: [10, 10], lat: [60, 60.001], starts: [0] },
            },
        };
        await it.trips.reread('s');
        expect((await it.trips.tracksView()).lines).toEqual([kept]);
        // The map draws its lines again only when the key changes.
        expect(it.trips.tracksKey()).not.toBe(key);
    });

    it('keeps the name when the rename failed', async () => {
        const it = await setup(true);
        it.set.lines = collection(feature('s', northFrom(60, 10), { name: 'Før' }));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        it.set.rename = 'failed';
        expect(await it.trips.rename('s', 'Etter')).toBe('failed');
        expect(it.trips.state.ghosts[0]!.name).toBe('Før');
    });

    it('deletes a trip from everything that shows it, and closes the review and the follow of it', async () => {
        const it = await setup(true);
        it.set.device = [tripRecord('d', OWNER)];
        it.set.fixes = {
            d: Array.from({ length: 5 }, (_, n) => ({ n, t: T0 + n, lat: 60 + n * 0.001, lon: 10, hidden: false })),
        };
        it.set.lines = collection(feature('s', northFrom(60, 10)));
        it.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await it.trips.openReview('d');
        await it.trips.startFollow('d');
        await it.trips.remove('d');
        expect(it.set.deleted).toEqual(['d']);
        expect(it.trips.state.follow).toBeNull();
        await it.trips.openReview('s').catch(() => {});
        await it.trips.remove('s');
        expect(it.trips.state.ghosts).toEqual([]);
        expect(it.trips.state.review).toBeNull();
    });

    it('exports a trip of the device through the controller', async () => {
        const it = await setup();
        await it.trips.exportDevice('d');
        expect(it.set.exported).toEqual(['d']);
    });
});

describe('current rights to a friend’s finished walk', () => {
    const trip = {
        uuid: 'shared',
        name: 'Morning',
        started_at_ms: T0,
        ended_at_ms: T0 + 1,
        access: 'friend',
        owner: { name: 'Anna', username: 'anna' },
        gpx: true,
        cut: { start_m: 20, end_m: 20, empty: false },
        updated_at: 'T',
    };
    const detail: Reply = {
        status: 200,
        body: { trip, track: { lon: [10, 10], lat: [60, 60.001], ele: [1, 2], starts: [] } },
    };
    const list = (...rows: unknown[]): Reply => ({ status: 200, body: { trips: rows } });
    async function ready() {
        const h = await setup(true);
        h.set.sharedList = list(trip);
        h.set.trip = detail;
        await h.trips.loadFinder();
        return h;
    }
    const revision = 'c'.repeat(64);
    async function sharedFollow() {
        const h = await setup(true);
        h.set.sharedList = { ...list(trip), sharedRevision: revision };
        h.set.trip = detail;
        await h.trips.loadFinder();
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        h.set.walking = true;
        return h;
    }

    /** The friend's route on screen, walked with no recording. */
    async function friendFollowed(shareUntil?: number) {
        const h = await setup(true);
        h.set.sharedList = list(trip);
        h.set.trip = { ...detail, ...(shareUntil === undefined ? {} : { shareUntil }) };
        await h.trips.loadFinder();
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        return h;
    }
    type Followed = Awaited<ReturnType<typeof friendFollowed>>;

    it('keeps a friend’s trip out of the public plan even after the first fix', async () => {
        const h = await friendFollowed();
        h.trips.fix(here(60, 10));
        expect(h.trips.state.follow?.shared).toBe(true);
        expect(canShareRoute(h.trips.state.follow)).toBe(false);
    });

    it.each<[string, (h: Followed) => unknown]>([
        ['the connection goes', (h) => h.trips.concealShared()],
        [
            'the share is taken back',
            async (h) => {
                h.set.sharedList = list();
                await h.trips.refreshShared(() => true);
            },
        ],
        [
            'the list cannot be read',
            async (h) => {
                h.set.sharedList = { status: 0 };
                await h.trips.refreshShared(() => true);
            },
        ],
        [
            'the share hides other ends',
            async (h) => {
                h.set.trip = {
                    ...detail,
                    body: { ...detail.body, trip: { ...trip, cut: { start_m: 500, end_m: 500, empty: false } } },
                };
                await h.trips.openReview(trip.uuid);
            },
        ],
        [
            'the trip reads no more',
            async (h) => {
                h.set.trip = { status: 404 };
                await h.trips.openReview(trip.uuid);
            },
        ],
    ])('counts a followed friend’s route that the page takes away when %s', async (_why, end) => {
        const h = await friendFollowed();
        expect(h.trips.state.followHidden).toBe(0);
        await end(h);
        expect(h.trips.state).toMatchObject({ follow: null, followHidden: 1, followLost: 0, linksEnded: 0 });
        // What goes on after it has nothing left to take.
        h.trips.concealShared();
        expect(h.trips.state.followHidden).toBe(1);
    });

    it('counts it when the friend’s share runs out', async () => {
        const h = await friendFollowed(Date.now() + 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.trips.state).toMatchObject({ follow: null, followHidden: 1 });
    });

    it.each<[string, (h: Followed) => unknown]>([
        ['is stopped by the person', (h) => h.trips.stopFollow()],
        ['goes with the account', (h) => h.trips.reset()],
        [
            'gives way to another route',
            async (h) => {
                h.set.trip = {
                    status: 200,
                    body: {
                        trip: { uuid: 'own', name: 'Own', started_at_ms: T0, access: 'owner' },
                        track: detail.body!.track,
                    },
                };
                expect(await h.trips.startFollow('own')).toBe(true);
                h.trips.concealShared();
            },
        ],
    ])('does not count a friend’s route that %s', async (_why, end) => {
        const h = await friendFollowed();
        await end(h);
        expect(h.trips.state.followHidden).toBe(0);
    });

    it('does not count a friend’s route that is pressed again and followed as it now is', async () => {
        const h = await friendFollowed();
        const before = h.trips.state.follow;
        // Three other trips push the friend's out of what was kept, so the next press reads it anew.
        for (const uuid of ['a', 'b', 'c']) {
            h.set.trip = {
                status: 200,
                body: { trip: { uuid, name: uuid, started_at_ms: T0, access: 'owner' }, track: detail.body!.track },
            };
            await h.trips.openReview(uuid);
        }
        h.set.trip = {
            ...detail,
            body: { ...detail.body, trip: { ...trip, cut: { start_m: 500, end_m: 500, empty: false } } },
        };
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        expect(h.trips.state.follow).not.toBe(before);
        expect(h.trips.state.followHidden).toBe(0);
    });

    it('preserves an authorized shared Follow during recording only for the matching list revision', async () => {
        const h = await sharedFollow();
        const initial = h.trips.state.follow;
        const calls = structuredClone(h.calls);
        for (let n = 0; n < 2; n++) {
            await h.trips.refreshShared(() => true, Promise.resolve(revision));
            expect(h.trips.state.follow).toBe(initial);
        }
        expect(h.calls).toEqual(calls);
        await h.trips.refreshShared(() => true, Promise.resolve('e'.repeat(64)));
        expect(h.trips.state.follow).toBeNull();
        expect(h.calls).toEqual(calls);
    });

    it.each(['missing', 'detail', 'deadline', 'no proof', 'no list'])(
        'rejects an unverified recording Follow (%s)',
        async (reason) => {
            const h = await setup(true);
            h.set.sharedList = { ...list(trip), sharedRevision: reason === 'no list' ? undefined : revision };
            h.set.trip =
                reason === 'detail'
                    ? { ...detail, body: { ...detail.body, trip: { ...trip, gpx: false } } }
                    : reason === 'deadline'
                      ? { ...detail, shareUntil: Date.now() + 250 }
                      : detail;
            await h.trips.loadFinder();
            expect(await h.trips.startFollow(trip.uuid)).toBe(true);
            h.set.walking = true;
            const calls = structuredClone(h.calls);
            expect(h.trips.checkingSharedFollow()).toBe(true);
            const proof =
                reason === 'no proof' ? undefined : Promise.resolve(reason === 'missing' ? undefined : revision);
            await h.trips.refreshShared(() => true, proof);
            if (reason === 'deadline') {
                expect(h.trips.state.follow).not.toBeNull();
                await vi.advanceTimersByTimeAsync(251);
            }
            expect(h.trips.state.follow).toBeNull();
            expect(h.calls).toEqual(calls);
        },
    );

    it.each(['same', 'changed', 'missing'])(
        'finishing during a permission check keeps only the same Follow (%s)',
        async (mode) => {
            const h = await sharedFollow();
            const initial = h.trips.state.follow;
            const calls = structuredClone(h.calls);
            const read = h.trips.refreshShared(
                () => true,
                Promise.resolve(mode === 'same' ? revision : mode === 'changed' ? 'e'.repeat(64) : undefined),
            );
            h.set.walking = false;
            await read;
            expect(h.trips.state.follow).toBe(mode === 'same' ? initial : null);
            expect(h.calls).toEqual(calls);
        },
    );

    it.each([false, true])(
        'an overlapping read cannot confirm a superseded permission check (walking %s)',
        async (walking) => {
            const h = await sharedFollow();
            h.set.walking = walking;
            const first = h.trips.refreshShared(() => true, walking ? Promise.resolve(revision) : undefined);
            const second = h.trips.refreshShared(() => true, walking ? Promise.resolve(revision) : undefined);
            expect(await first).toBe(false);
            await second;
            expect(h.trips.state.follow).not.toBeNull();
        },
    );

    it.each(['current', 'newer hint', 'withdrawn', 'disconnect'])(
        'a Friends badge check covers only earlier permission hints while recording (%s)',
        async (phase) => {
            const h = await sharedFollow();
            const current = () => true;
            h.trips.sharedHint(current);
            const original = h.trips.state.follow;
            const calls = structuredClone(h.calls);
            let release!: (value: string | undefined) => void;
            const socket = h.trips.refreshShared(current, new Promise((done) => (release = done)));
            const manual = h.trips.refreshShared(
                current,
                Promise.resolve(phase === 'withdrawn' ? undefined : revision),
            );
            if (phase === 'newer hint') h.trips.sharedHint(current);
            if (phase === 'disconnect') h.trips.retirePendingShared();
            await manual;
            if (phase === 'withdrawn') expect(h.trips.state.follow).toBeNull();
            release(revision);
            await socket;
            await vi.advanceTimersByTimeAsync(2001);
            expect(h.trips.state.follow).toBe(phase === 'current' ? original : null);
            expect(h.calls).toEqual(calls);
        },
    );

    it('keeps the recording permission requirement through a delayed acknowledgement after finish', async () => {
        const h = await sharedFollow();
        const calls = structuredClone(h.calls);
        const current = () => true;
        h.trips.sharedHint(current);
        let release!: (value: string) => void;
        const earlier = h.trips.refreshShared(current, new Promise((done) => (release = done)));
        h.set.walking = false;
        expect(h.trips.checkingSharedFollow()).toBe(true);
        h.trips.sharedHint(current);
        await h.trips.refreshShared(current, Promise.resolve(revision));
        release('d'.repeat(64));
        await earlier;
        await vi.advanceTimersByTimeAsync(2001);
        expect(h.trips.state.follow).not.toBeNull();
        expect(h.trips.checkingSharedFollow()).toBe(false);
        expect(h.calls).toEqual(calls);
    });

    it('loading Friends and then starting the panel reads share the original permission deadline', async () => {
        const h = await sharedFollow();
        h.trips.sharedHint(() => true);
        await vi.advanceTimersByTimeAsync(1500);
        h.trips.sharedHint(() => true);
        await vi.advanceTimersByTimeAsync(499);
        expect(h.trips.state.follow).not.toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(h.trips.state.follow).toBeNull();
    });

    it('loses the recording Follow when opening cannot finish either list by the permission deadline', async () => {
        const h = await sharedFollow();
        const requests = structuredClone(h.calls);
        h.trips.sharedHint(() => true);
        await vi.advanceTimersByTimeAsync(2000);
        expect(h.trips.state.follow).toBeNull();
        expect(h.calls).toEqual(requests);
    });

    it('an obsolete hint cannot supersede a current authorization or create a new deadline', async () => {
        const h = await sharedFollow();
        const current = () => true;
        h.trips.sharedHint(current);
        const proof = h.trips.refreshShared(current, Promise.resolve(revision));
        h.trips.sharedHint(() => false);
        expect(await proof).not.toBe(false);
        h.trips.sharedHint(() => false);
        h.trips.retirePendingShared();
        expect(h.trips.state.follow).not.toBeNull();
    });

    it('the original deadline covers an explicit finder read and invalidates a late matching list', async () => {
        const h = await ready();
        await h.trips.openReview(trip.uuid);
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((done) => (release = done));
        const read = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(2000);
        expect(h.trips.state.review).toBeNull();
        release(list(trip));
        await read;
        expect(h.trips.state.shared).toEqual([]);
    });

    /** The finder is asked for, and what friends shared is answered `ms` later. */
    async function finderAfter(h: Setup, ms: number, reply: Reply) {
        h.deps.api.sharedTrips = () => new Promise((done) => setTimeout(() => done(reply), ms));
        const read = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(ms);
        await read;
    }

    it.each([2_500, 14_000])(
        'lists what friends shared after %d ms when nothing of theirs is shown yet',
        async (ms) => {
            const h = await setup(true);
            await finderAfter(h, ms, list(trip));
            expect(h.trips.state.shared).toHaveLength(1);
            expect(h.trips.state.sharedUnread).toBe(false);
        },
    );

    it('waits as long for the first list when the heat of friends was on', async () => {
        const h = await setup(true);
        h.set.settings = { ...h.set.settings, heat: true, heatFriends: true };
        h.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(h.trips.state.heat.status).toBe('ready');
        await finderAfter(h, 5_000, list(trip));
        expect(h.trips.state.shared).toHaveLength(1);
    });

    it('does not take an answer from before the device slept, also when nothing of a friend’s was shown', async () => {
        const h = await setup(true);
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((done) => (release = done));
        const read = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(0);
        vi.setSystemTime(Date.now() + 3_600_000);
        release(list(trip));
        await read;
        expect(h.trips.state).toMatchObject({ shared: [], sharedUnread: true });
    });

    it('says that a list it had to take away could not be read, and the next try has the time it needs', async () => {
        const h = await ready();
        await finderAfter(h, 2_500, list(trip));
        expect(h.trips.state).toMatchObject({ shared: [], sharedUnread: true, finder: 'ready' });

        await finderAfter(h, 2_500, list(trip));
        expect(h.trips.state.shared).toHaveLength(1);
        expect(h.trips.state.sharedUnread).toBe(false);
    });

    it.each<[string, Reply]>([
        ['no network', { status: 0 }],
        ['too many requests', { status: 429, retryAfter: 30 }],
        ['a server error', { status: 503 }],
        ['no list in the answer', { status: 200, body: {} }],
        ['an end that is no number', { status: 200, body: { trips: [trip], expires_in_ms: { shared: 'soon' } } }],
        ['a trip that cannot be read', list(trip, { ...trip, uuid: 'other', owner: null })],
    ])('says that the shared trips alone could not be read: %s', async (_why, reply) => {
        const h = await setup(true);
        h.set.list = {
            status: 200,
            body: { trips: [{ uuid: 'own', name: 'Own', started_at_ms: T0, ended_at_ms: T0 + 1, totals: {} }] },
        };
        h.set.sharedList = reply;
        await h.trips.loadFinder();
        // The person's own trips were read, and stand there as ever.
        expect(h.trips.state.finder).toBe('ready');
        expect(h.trips.state.listed).toHaveLength(1);
        expect(h.trips.state.sharedUnread).toBe(true);

        h.set.sharedList = list(trip);
        await h.trips.loadFinder();
        expect(h.trips.state.sharedUnread).toBe(false);
        expect(h.trips.state.shared).toHaveLength(1);
    });

    it('says so when a hint overtook the finder’s read and no other read came of it', async () => {
        const h = await setup(true);
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((done) => (release = done));
        const read = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(0);
        h.trips.sharedHint(() => true);
        release(list(trip));
        await read;
        expect(h.trips.state).toMatchObject({ shared: [], sharedUnread: true });
    });

    it('says nothing when another read answered for the finder’s, also with an empty list', async () => {
        const h = await setup(true);
        const release: Array<(reply: Reply) => void> = [];
        h.deps.api.sharedTrips = () => new Promise((done) => release.push(done));
        const read = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(0);
        const other = h.trips.refreshShared(() => true);
        release[1]!(list());
        await other;
        release[0]!(list(trip));
        await read;
        expect(h.trips.state).toMatchObject({ shared: [], sharedUnread: false });
    });

    it.each<[string, Reply, boolean]>([
        ['brings the list', list(trip), false],
        ['is lost too', { status: 503 }, true],
    ])('waits for the read that overtook the finder’s before it says anything: %s', async (_what, reply, unread) => {
        const h = await setup(true);
        const release: Array<(reply: Reply) => void> = [];
        h.deps.api.sharedTrips = () => new Promise((done) => release.push(done));
        const read = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(0);
        const other = h.trips.refreshShared(() => true);
        release[0]!(list(trip));
        await read;
        expect(h.trips.state).toMatchObject({ finder: 'ready', shared: [], sharedUnread: false });
        release[1]!(reply);
        await other;
        expect(h.trips.state.sharedUnread).toBe(unread);
        expect(h.trips.state.shared).toHaveLength(unread ? 0 : 1);
    });

    it('says it of a list that a later check took away, and takes it back when one brings it again', async () => {
        const h = await ready();
        h.set.sharedList = { status: 502 };
        await h.trips.refreshShared(() => true);
        expect(h.trips.state).toMatchObject({ shared: [], sharedUnread: true });
        h.set.sharedList = list(trip);
        await h.trips.refreshShared(() => true);
        expect(h.trips.state.shared).toHaveLength(1);
        expect(h.trips.state.sharedUnread).toBe(false);
    });

    it('says it of a list that went with the connection, and of a new opening only when that is not answered', async () => {
        const h = await ready();
        h.trips.concealShared();
        expect(h.trips.state).toMatchObject({ shared: [], sharedUnread: true });

        // Closed and opened again: it is on its way. "Try again" keeps saying it until it is there.
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((done) => (release = done));
        const opened = h.trips.loadFinder();
        expect(h.trips.state.sharedUnread).toBe(false);
        release({ status: 503 });
        await opened;
        expect(h.trips.state.sharedUnread).toBe(true);
        const pressed = h.trips.loadFinder(true);
        expect(h.trips.state.sharedUnread).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
        release(list(trip));
        await pressed;
        expect(h.trips.state.sharedUnread).toBe(false);
        expect(h.trips.state.shared).toHaveLength(1);
    });

    it('says nothing when the connection goes and friends share nothing', async () => {
        const h = await setup(true);
        await h.trips.loadFinder();
        h.trips.concealShared();
        expect(h.trips.state.sharedUnread).toBe(false);
    });

    it('says that the other shared trips are missing when a walk keeps only the one that is followed', async () => {
        const h = await setup(true);
        h.set.sharedList = { ...list(trip, { ...trip, uuid: 'other' }), sharedRevision: revision };
        h.set.trip = detail;
        await h.trips.loadFinder();
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        h.set.walking = true;
        await h.trips.refreshShared(() => true, Promise.resolve(revision));
        expect(h.trips.state.follow).not.toBeNull();
        expect(h.trips.state.shared.map((row) => row.uuid)).toEqual([trip.uuid]);
        expect(h.trips.state.sharedUnread).toBe(true);
    });

    it('takes a trip that was read before a hint away as soon as any other, though nothing was shown at the hint', async () => {
        const h = await setup(true);
        let release!: (reply: Reply) => void;
        h.deps.api.trip = () => new Promise((done) => (release = done));
        const opening = h.trips.openReview(trip.uuid);
        await vi.advanceTimersByTimeAsync(0);
        h.trips.sharedHint(() => true);
        release(detail);
        await opening;
        expect(h.trips.state.review?.status).toBe('ready');
        await vi.advanceTimersByTimeAsync(1_999);
        expect(h.trips.state.review).not.toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(h.trips.state.review).toBeNull();
    });

    it.each<[string, (h: Setup) => void]>([
        ['goes', (h) => h.trips.reset()],
        ['is signed out', (h) => h.trips.concealShared(true)],
    ])('says nothing of the shared trips of an account that %s', async (_why, leave) => {
        const h = await setup(true);
        h.set.sharedList = { status: 503 };
        await h.trips.loadFinder();
        expect(h.trips.state.sharedUnread).toBe(true);
        leave(h);
        expect(h.trips.state.sharedUnread).toBe(false);
    });

    it('asks nobody’s friends for a guest, and says nothing of them', async () => {
        const h = await setup(true);
        h.set.signedIn = false;
        await h.trips.loadFinder();
        expect(h.calls.sharedList).toBe(0);
        expect(h.trips.state).toMatchObject({ finder: 'ready', sharedUnread: false });
    });

    it.each(['disconnect', 'timeout'])(
        'retiring an inactive viewer’s own deadline cannot change routes (%s)',
        async (phase) => {
            const h = await ready();
            await h.trips.openReview(trip.uuid);
            const original = h.trips.state.review;
            let active = true;
            let release!: (reply: Reply) => void;
            h.deps.api.sharedTrips = () => new Promise((done) => (release = done));
            const read = h.trips.refreshShared(() => active);
            active = false;
            if (phase === 'disconnect') h.trips.retirePendingShared();
            else await vi.advanceTimersByTimeAsync(2000);
            expect(h.trips.state.review).toBe(original);
            active = true;
            release(list());
            await read;
            expect(h.trips.state.review).toBe(original);
        },
    );

    it.each([
        ['list', 1999],
        ['list', 2000],
        ['list', 2500],
        ['badge', 1999],
        ['badge', 2000],
        ['badge', 2500],
    ] as const)(
        'checks elapsed permission time before a matching %s reply at %dms can settle',
        async (kind, elapsed) => {
            const h = await sharedFollow();
            const original = h.trips.state.follow;
            h.set.walking = kind === 'badge';
            const current = () => true;
            h.trips.sharedHint(current);
            let release!: () => void;
            const held = new Promise<void>((done) => (release = done));
            h.deps.api.sharedTrips = async () => {
                await held;
                return { ...list(trip), sharedRevision: revision };
            };
            const read = h.trips.refreshShared(current, kind === 'badge' ? held.then(() => revision) : undefined);
            vi.setSystemTime(Date.now() + elapsed);
            release();
            await read;
            expect(h.trips.state.follow).toBe(elapsed < 2000 ? original : null);
            if (elapsed >= 2000) expect(h.trips.state.shared).toEqual([]);
        },
    );

    it('a settled hint cannot expire a newer shared decision', async () => {
        const h = await sharedFollow();
        const current = () => true;
        h.trips.sharedHint(current);
        await vi.advanceTimersByTimeAsync(500);
        await h.trips.refreshShared(current, Promise.resolve(revision));
        h.trips.sharedHint(current);
        await vi.advanceTimersByTimeAsync(1500);
        expect(h.trips.state.follow).not.toBeNull();
        await vi.advanceTimersByTimeAsync(500);
        expect(h.trips.state.follow).toBeNull();
    });

    it('a delayed authorization cannot restore a recording Follow concealed during socket loss', async () => {
        const h = await sharedFollow();
        let release!: (value: string) => void;
        const read = h.trips.refreshShared(() => true, new Promise((done) => (release = done)));
        h.trips.concealShared();
        release(revision);
        await read;
        expect(h.trips.state.follow).toBeNull();
        expect(h.trips.state.shared).toEqual([]);
    });

    it.each(['review', 'follow'])(
        'keeps an unchanged %s across a socket echo and evicts a replacement cut',
        async (mode) => {
            const h = await ready();
            await h.trips.openReview(trip.uuid);
            if (mode === 'follow') expect(await h.trips.startFollow(trip.uuid)).toBe(true);
            const view = () => (mode === 'follow' ? h.trips.state.follow : h.trips.state.review);
            const original = view();
            expect(original).not.toBeNull();
            h.set.sharedList = list({ ...trip, new: true });
            await h.trips.refreshShared(() => true);
            expect(view()).toBe(original);
            expect(h.calls.seen).toBe(0);
            h.set.sharedList = list({ ...trip, cut: { start_m: 100, end_m: 100, empty: false } });
            await h.trips.refreshShared(() => true);
            expect(view()).toBeNull();
            h.set.trip = { status: 404 };
            expect(await h.trips.startFollow(trip.uuid)).toBe(false);
        },
    );
    it.each(['review', 'follow'])('discards a delayed %s read after revocation', async (mode) => {
        const h = await ready();
        let release!: (reply: Reply) => void;
        h.deps.api.trip = () => new Promise((resolve) => (release = resolve));
        const pending = mode === 'review' ? h.trips.openReview(trip.uuid) : h.trips.startFollow(trip.uuid);
        await vi.advanceTimersByTimeAsync(0);
        h.set.sharedList = list();
        await h.trips.refreshShared(() => true);
        release(detail);
        await pending;
        expect(h.trips.state.review).toBeNull();
        expect(h.trips.state.follow).toBeNull();
    });
    it.each(['review', 'follow'])('rejects a delayed wider %s between two identical group reads', async (mode) => {
        const h = await ready();
        let release!: (reply: Reply) => void;
        h.deps.api.trip = () => new Promise((resolve) => (release = resolve));
        const pending = mode === 'review' ? h.trips.openReview(trip.uuid) : h.trips.startFollow(trip.uuid);
        await vi.advanceTimersByTimeAsync(0);
        await h.trips.refreshShared(() => true);
        release({
            ...detail,
            body: { ...detail.body, trip: { ...trip, cut: { start_m: 0, end_m: 0, empty: false } } },
        });
        await pending;
        expect(h.trips.state.review?.trip).toBeFalsy();
        expect(h.trips.state.follow).toBeNull();
    });

    it('ends the running Follow of the same trip when following it again reads another cut than the list has', async () => {
        const h = await ready();
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        // Three other trips are read after it, so that the next Follow has to ask for it again.
        for (const uuid of ['one', 'two', 'three']) {
            h.set.trip = { ...detail, body: { ...detail.body, trip: { ...trip, uuid, access: 'owner' } } };
            await h.trips.openReview(uuid);
        }
        expect(h.trips.state.follow!.uuid).toBe(trip.uuid);
        let release!: (reply: Reply) => void;
        h.deps.api.trip = () => new Promise((resolve) => (release = resolve));
        const pending = h.trips.startFollow(trip.uuid);
        await vi.advanceTimersByTimeAsync(0);
        await h.trips.refreshShared(() => true);
        expect(h.trips.state.follow).not.toBeNull();
        release({
            ...detail,
            body: { ...detail.body, trip: { ...trip, cut: { start_m: 0, end_m: 0, empty: false } } },
        });
        expect(await pending).toBe(false);
        expect(h.trips.state.follow).toBeNull();
    });

    it('closing the finder cancels the intent before a passive replacement arrives', async () => {
        const h = await ready();
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((resolve) => (release = resolve));
        const opening = h.trips.loadFinder();
        h.trips.cancelSeen();
        h.deps.api.sharedTrips = async () => list({ ...trip, new: true });
        await h.trips.refreshShared(() => true);
        release(list(trip));
        await opening;
        expect(h.calls.seen).toBe(0);
    });

    it.each([404, 200])('evicts a running Follow on a current unusable detail (%i)', async (status) => {
        const h = await ready();
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        h.set.trip = {
            status,
            body: { trip: { ...trip, cut: { empty: true } }, track: { lon: [], lat: [], starts: [] } },
        };
        await h.trips.openReview(trip.uuid);
        expect(h.trips.state.follow).toBeNull();
        expect(h.trips.state.review?.trip).toBeFalsy();
    });

    it.each([undefined, 2000])('a delayed list (%s ms) cannot extend a shorter detail deadline', async (ms) => {
        const h = await ready();
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((resolve) => (release = resolve));
        const pending = h.trips.refreshShared(() => true);
        h.set.trip = { ...detail, shareUntil: Date.now() + 250 };
        await h.trips.openReview(trip.uuid);
        release({ status: 200, body: { trips: [trip], expires_in_ms: ms === undefined ? {} : { shared: ms } } });
        await pending;
        expect(h.trips.state.review?.trip).toBeTruthy();
        await vi.advanceTimersByTimeAsync(250);
        expect(h.trips.state.review).toBeNull();
    });
    it('allows a later confirmed list to lift an earlier deadline', async () => {
        const h = await ready();
        h.set.trip = { ...detail, shareUntil: Date.now() + 250 };
        await h.trips.openReview(trip.uuid);
        await h.trips.refreshShared(() => true);
        await vi.advanceTimersByTimeAsync(250);
        expect(h.trips.state.review?.trip).toBeTruthy();
    });
    it('a delayed detail cannot remove a newer list deadline on the same cut', async () => {
        const h = await ready();
        let release!: (reply: Reply) => void;
        h.deps.api.trip = () => new Promise((resolve) => (release = resolve));
        const pending = h.trips.openReview(trip.uuid);
        await vi.advanceTimersByTimeAsync(0);
        h.set.sharedList = { status: 200, body: { trips: [trip], expires_in_ms: { shared: 250 } } };
        await h.trips.refreshShared(() => true);
        release(detail);
        await pending;
        expect(h.trips.state.review?.trip).toBeTruthy();
        await vi.advanceTimersByTimeAsync(250);
        expect(h.trips.state.review).toBeNull();
    });

    it('lists an empty cut without a date and marks it only on explicit opening', async () => {
        const h = await ready();
        h.set.sharedList = list({ ...trip, started_at_ms: null, name: null, new: true, cut: { empty: true } });
        await h.trips.refreshShared(() => true);
        expect(h.calls.seen).toBe(0);
        expect(h.trips.finderRows().shared[0]).toMatchObject({ openable: false, startedAtMs: null, distanceM: null });
        await h.trips.loadFinder();
        expect(h.calls.seen).toBe(1);
    });

    it('retires a follow at its authorization deadline even while disconnected', async () => {
        const h = await ready();
        h.set.trip = { ...detail, shareUntil: Date.now() + 900 };
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        await vi.advanceTimersByTimeAsync(900);
        expect(h.trips.state.follow).toBeNull();
        expect(h.trips.state.shared).toEqual([]);
    });
    it('retires the old follow when a second review reads a changed grant', async () => {
        const h = await ready();
        expect(await h.trips.startFollow(trip.uuid)).toBe(true);
        h.set.trip = { status: 200, body: { ...detail.body, trip: { ...trip, gpx: false } } };
        await h.trips.openReview(trip.uuid);
        expect(h.trips.state.follow).toBeNull();
        expect(h.trips.state.review?.trip?.shared?.gpx).toBe(false);
    });

    it('expiry of another grant cannot supersede this revocation read', async () => {
        const h = await ready();
        const other = { ...trip, uuid: 'other' };
        h.set.sharedList = { status: 200, body: { trips: [trip, other], expires_in_ms: { other: 300 } } };
        await h.trips.refreshShared(() => true);
        await h.trips.openReview(trip.uuid);
        let release!: (reply: Reply) => void;
        h.deps.api.sharedTrips = () => new Promise((resolve) => (release = resolve));
        const pending = h.trips.refreshShared(() => true);
        await vi.advanceTimersByTimeAsync(301);
        release(list());
        await pending;
        expect(h.trips.state.review).toBeNull();
    });

    it('a passive read overtaking a finder opening acknowledges only the replacement list', async () => {
        const h = await ready();
        const release: Array<(reply: Reply) => void> = [];
        h.deps.api.sharedTrips = () => new Promise((resolve) => release.push(resolve));
        const opened = h.trips.loadFinder();
        await vi.advanceTimersByTimeAsync(0);
        const passive = h.trips.refreshShared(() => true);
        const seen = vi.fn(async () => ({ status: 204 }));
        h.deps.api.markSharedSeen = seen;
        release[1]!({ status: 200, body: { trips: [{ ...trip, new: true }], seen_through: 22 } });
        await passive;
        release[0]!({ status: 200, body: { trips: [{ ...trip, new: true }], seen_through: 11 } });
        await opened;
        expect(seen).toHaveBeenCalledTimes(1);
        expect(seen).toHaveBeenCalledWith(22);
    });

    it('updates the expiry of an open review when the same cut now expires', async () => {
        const h = await ready();
        await h.trips.openReview(trip.uuid);
        h.set.sharedList = { status: 200, body: { trips: [trip], expires_in_ms: { shared: 500 } } };
        await h.trips.refreshShared(() => true);
        expect(h.trips.state.review).not.toBeNull();
        await vi.advanceTimersByTimeAsync(500);
        expect(h.trips.state.review).toBeNull();
        expect(h.trips.state.shared).toEqual([]);
    });
    it.each(['revoked', 'narrowed', 'unchanged after a temporary wider grant'])(
        'finder discards cached and pending heat when a cut is %s',
        async (mode) => {
            const h = await ready();
            h.set.settings = { ...h.set.settings, heat: true, heatFriends: true };
            h.set.heat = { status: 200, body: heatAnswer(1, [[10, 60]]) };
            h.trips.viewSettled(view());
            await vi.advanceTimersByTimeAsync(SETTLE_MS);
            expect(h.trips.state.heat.trails).not.toBeNull();
            let release!: (reply: Reply) => void;
            h.deps.api.heat = () => new Promise((resolve) => (release = resolve));
            const pending = h.trips.refresh();
            await vi.advanceTimersByTimeAsync(0);
            h.deps.api.heat = async () => ({ status: 200, body: { trails: [] } });
            h.set.sharedList =
                mode === 'revoked'
                    ? list()
                    : mode === 'narrowed'
                      ? list({ ...trip, cut: { start_m: 500, end_m: 500, empty: false } })
                      : list(trip);
            await h.trips.loadFinder();
            expect(h.trips.state.heat.trails ?? []).toEqual([]);
            release(h.set.heat);
            await pending;
            expect(h.trips.state.heat.trails ?? []).toEqual([]);
        },
    );
    it('rechecks once for group fallback after the direct cut expires during a passive read', async () => {
        const h = await ready();
        await h.trips.openReview(trip.uuid);
        h.set.sharedList = { status: 200, body: { trips: [trip], expires_in_ms: { shared: 200 } } };
        await h.trips.refreshShared(() => true);
        let release!: (reply: Reply) => void;
        const read = vi
            .fn()
            .mockImplementationOnce(() => new Promise<Reply>((resolve) => (release = resolve)))
            .mockResolvedValue(list({ ...trip, name: 'Verified fallback', gpx: false, new: true }));
        h.deps.api.sharedTrips = read;
        const pending = h.trips.refreshShared(() => true);
        await vi.advanceTimersByTimeAsync(201);
        expect(h.trips.state.review).toBeNull();
        release(list({ ...trip, new: true }));
        await pending;
        expect(read).toHaveBeenCalledTimes(2);
        expect(h.trips.state.shared[0]?.name).toBe('Verified fallback');
        expect(h.trips.state.review).toBeNull();
        expect(h.calls.seen).toBe(0);
    });
    it('ignores late heat and detail replies across page suspension', async () => {
        const h = await ready();
        h.set.settings = { ...h.set.settings, heat: true, heatFriends: true };
        let release!: (reply: Reply) => void;
        h.deps.api.heat = () => new Promise((resolve) => (release = resolve));
        h.trips.viewSettled(view());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await h.trips.openReview(trip.uuid);
        h.trips.concealShared();
        release(h.set.heat);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.trips.state.review).toBeNull();
        expect(h.trips.state.shared).toEqual([]);
        expect(h.trips.state.heat).toEqual({ status: 'off', trails: null });
    });
});
