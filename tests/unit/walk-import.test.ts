// The GPX picker discovers the viewer before looking up any walks, then pins every read to that account.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rememberAccount, rememberAccountId, rememberedAccountId } from '../../resources/js/account';
import { MAX_FILE_BYTES } from '../../resources/js/gpx/problems';
import {
    previewWalk,
    walkFile,
    walkPage,
    walkSession,
    WalkSessionChanged,
    type Walk,
} from '../../resources/js/gpx/walk-import';

const removeOwner = vi.fn();
vi.mock('../../resources/js/record/store', () => ({ idbStore: async () => ({ removeOwner }) }));

const request = vi.fn<typeof fetch>();
const signal = new AbortController().signal;
const row: Walk = { uuid: 'walk', name: null, startedAtMs: 500, utcOffsetS: 0, distanceM: 10 };
const trip = { uuid: row.uuid, access: 'owner', started_at_ms: 500, ended_at_ms: 900, totals: { point_count: 4 } };
const track = { lon: [1, 2, 3, 4], lat: [5, 6, 7, 8], starts: [0, 2] };
const gpx = 'application/gpx+xml';
const expired = () => Response.json({ message: 'api.error.unauthenticated' }, { status: 401 });
const deleted = () => Response.json({ message: 'api.error.account_deleted' }, { status: 401 });

function login(id: number) {
    rememberAccount(true);
    rememberAccountId(id);
}

beforeEach(() => {
    vi.stubGlobal('fetch', request.mockReset());
    removeOwner.mockReset();
});
afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    delete document.documentElement.dataset.account;
});

describe('the walk picker session', () => {
    it('opens guest walks only on an explicit, current guest response', async () => {
        request.mockResolvedValueOnce(expired()).mockResolvedValueOnce(Response.json({}, { status: 401 }));
        const guest = await walkSession(signal);
        expect(guest.id).toBeNull();
        expect(new Headers(request.mock.calls[0]![1]?.headers).get('X-Deletion-Owner')).toBe('0');
        await expect(walkSession(signal)).rejects.toThrow();
        login(5);
        expect(guest.current()).toBe(false);
    });

    it('stays with the person that the server named when the map writes down their id, and with nobody else', async () => {
        rememberAccount(true);
        request.mockResolvedValueOnce(Response.json({ user: { id: 5 } }));
        const viewer = await walkSession(signal);
        expect(viewer.current()).toBe(true);

        rememberAccountId(5);
        expect(viewer.current()).toBe(true);
        rememberAccountId(6);
        expect(viewer.current()).toBe(false);
        rememberAccountId(5);
        rememberAccountId(null);
        expect(viewer.current()).toBe(false);
    });

    it('accepts an id written down while it asks only if the server names the same one', async () => {
        rememberAccount(true);
        request.mockImplementation(async () => {
            rememberAccountId(5);
            return Response.json({ user: { id: 5 } });
        });
        expect((await walkSession(signal)).id).toBe(5);

        localStorage.clear();
        rememberAccount(true);
        request.mockImplementation(async () => {
            rememberAccountId(6);
            return Response.json({ user: { id: 5 } });
        });
        await expect(walkSession(signal)).rejects.toBeInstanceOf(WalkSessionChanged);
    });

    it('is a guest no longer once an id is written down, also while it asks', async () => {
        rememberAccount(true);
        request.mockImplementation(async () => expired());
        const guest = await walkSession(signal);
        rememberAccount(true);
        rememberAccountId(5);
        expect(guest.current()).toBe(false);

        request.mockImplementation(async () => {
            login(6);
            return expired();
        });
        await expect(walkSession(signal)).rejects.toBeInstanceOf(WalkSessionChanged);
        expect(rememberedAccountId()).toBe(6);
    });

    it('finishes a read when its own person is written down meanwhile, and stops it for another', async () => {
        rememberAccount(true);
        request.mockImplementation(async () => {
            rememberAccountId(5);
            return Response.json({ trips: [trip] });
        });
        expect((await walkPage(5, null, signal)).walks).toHaveLength(1);

        localStorage.clear();
        rememberAccount(true);
        request.mockImplementation(async () => {
            rememberAccountId(6);
            return Response.json({ trips: [trip] });
        });
        await expect(walkPage(5, null, signal)).rejects.toBeInstanceOf(WalkSessionChanged);
        expect(rememberedAccountId()).toBe(6);
    });

    it('retires an expired session without removing any of its saved recordings', async () => {
        login(5);
        request.mockResolvedValueOnce(Response.json({ user: { id: 5 } })).mockResolvedValueOnce(expired());
        const viewer = await walkSession(signal);
        expect(viewer.id).toBe(5);
        await expect(walkPage(5, null, signal)).rejects.toBeInstanceOf(WalkSessionChanged);
        expect(viewer.current()).toBe(false);
        expect(rememberedAccountId()).toBeNull();
        expect(removeOwner).not.toHaveBeenCalled();
    });

    it('handles the one-shot deletion on discovery for the remembered owner alone', async () => {
        login(5);
        request.mockResolvedValueOnce(deleted());
        await expect(walkSession(signal)).rejects.toBeInstanceOf(WalkSessionChanged);
        const headers = new Headers(request.mock.calls[0]![1]?.headers);
        expect(headers.get('X-Deletion-Owner')).toBe('5');
        expect(headers.has('X-Expected-Account')).toBe(false);
        expect(rememberedAccountId()).toBeNull();
        expect(removeOwner).toHaveBeenCalledExactlyOnceWith('a5');
    });

    it('honours a concurrent deletion even if the list receives an ordinary 401 first', async () => {
        login(5);
        request.mockResolvedValueOnce(expired()).mockResolvedValueOnce(deleted());
        const list = walkPage(5, null, signal);
        const file = walkFile(row, 'Walk', 5, signal);
        await Promise.all([list, file].map((result) => expect(result).rejects.toBeInstanceOf(WalkSessionChanged)));
        expect(removeOwner).toHaveBeenCalledExactlyOnceWith('a5');
        expect(rememberedAccountId()).toBeNull();
    });

    it('rejects stale successes and deletion notices without touching a later sign-in', async () => {
        login(5);
        request.mockResolvedValueOnce(Response.json({ trips: [trip] })).mockResolvedValueOnce(deleted());
        const list = walkPage(5, null, signal);
        const preview = previewWalk(row, 5, signal);
        rememberAccount(false);
        login(6);
        await Promise.all([list, preview].map((result) => expect(result).rejects.toBeInstanceOf(WalkSessionChanged)));
        expect(rememberedAccountId()).toBe(6);
        expect(removeOwner).not.toHaveBeenCalled();
    });

    it('never retires a newer account when an old delayed preview starts after login', async () => {
        login(6);
        request.mockResolvedValueOnce(expired());
        await expect(previewWalk(row, 5, signal)).rejects.toBeInstanceOf(WalkSessionChanged);
        expect(rememberedAccountId()).toBe(6);
        expect(removeOwner).not.toHaveBeenCalled();
    });
});

describe('the account copy of a walk', () => {
    it('continues past a whole rejected page and stops if the cursor repeats', async () => {
        request
            .mockResolvedValueOnce(
                Response.json({
                    trips: [
                        null,
                        { ...trip, ended_at_ms: null },
                        { ...trip, access: 'friend' },
                        { ...trip, totals: { point_count: 0 } },
                    ],
                    next_cursor: 'a+b',
                }),
            )
            .mockResolvedValueOnce(Response.json({ trips: [trip], next_cursor: 'a+b' }));
        const page = await walkPage(5, null, signal);
        expect(page).toEqual({ walks: [], next: 'a+b' });
        const next = await walkPage(5, page.next, signal);
        expect(next.walks.map((walk) => walk.uuid)).toEqual(['walk']);
        expect(next.next).toBeNull();
        expect(request.mock.calls[1]![0]).toBe('/account/trips?limit=100&cursor=a%2Bb');
    });

    it('preserves preview gaps and downloads the complete original file only on request', async () => {
        const xml = '<gpx><trk><trkseg/><trkseg/></trk></gpx>';
        const download = new Response(xml, { headers: { 'Content-Type': gpx + '; charset=utf-8' } });
        // A browser's Blob and File belong to the same window. jsdom's File stringifies a Node 22 Blob.
        vi.spyOn(download, 'blob').mockImplementation(
            async () => new Blob([await download.arrayBuffer()], { type: gpx }),
        );
        request.mockResolvedValueOnce(Response.json({ trip, track })).mockResolvedValueOnce(download);
        expect(await previewWalk(row, 5, signal)).toEqual([
            [
                [1, 5],
                [2, 6],
            ],
            [
                [3, 7],
                [4, 8],
            ],
        ]);
        expect(request).toHaveBeenCalledOnce();
        const file = await walkFile(row, 'Hill / Walk', 5, signal);
        expect(file.name).toBe('Hill-Walk.gpx');
        expect(await file.text()).toBe(xml);
        expect(request.mock.calls.map(([url]) => url)).toEqual([
            '/account/trips/walk?max_points=500',
            '/account/trips/walk/gpx?plan=1',
        ]);
        for (const [, init] of request.mock.calls) {
            expect(new Headers(init?.headers).get('X-Expected-Account')).toBe('5');
            expect(init?.cache).toBe('no-store');
        }
    });

    it('rejects a different walk, a shared preview and a changed account', async () => {
        request
            .mockResolvedValueOnce(Response.json({ trip: { ...trip, uuid: 'other' }, track }))
            .mockResolvedValueOnce(Response.json({ trip: { ...trip, access: 'friend' }, track }))
            .mockResolvedValueOnce(new Response(null, { status: 412 }));
        await expect(previewWalk(row, 5, signal)).rejects.toThrow();
        await expect(previewWalk(row, 5, signal)).rejects.toThrow();
        await expect(walkFile(row, 'Walk', 5, signal)).rejects.toBeInstanceOf(WalkSessionChanged);
    });

    it('enforces the size limit before reading and after decompression', async () => {
        const response = (bytes: number) =>
            new Response(null, { headers: { 'Content-Type': gpx, 'Content-Length': String(bytes) } });
        const large = response(MAX_FILE_BYTES + 1);
        const compressed = response(100);
        const read = vi.spyOn(large, 'blob');
        vi.spyOn(compressed, 'blob').mockResolvedValue({ size: MAX_FILE_BYTES + 1 } as Blob);
        request.mockResolvedValueOnce(large).mockResolvedValueOnce(compressed);
        await expect(walkFile(row, 'Walk', 5, signal)).rejects.toBeInstanceOf(RangeError);
        expect(read).not.toHaveBeenCalled();
        await expect(walkFile(row, 'Walk', 5, signal)).rejects.toBeInstanceOf(RangeError);
    });
});
