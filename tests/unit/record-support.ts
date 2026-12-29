// What the recording tests share: a measure of metres that stands in for the core's WebAssembly one (the same
// haversine on the same sphere, written out here so that a test does not load the module), a route walked on a
// synthetic map, and a clock. Nothing here is a real place or a real track.
import type { AccountChoices, UnsentChoices } from '../../resources/js/record/map-choices';
import nb from '../../lang/nb.json';
import type { Reply, TripApi } from '../../resources/js/record/sync';
import type { GeoFix, LatLon, Owner, TripRecord } from '../../resources/js/record/types';

/** The page's `t` in Bokmål, from the real language file: a name made from it is the one a person would read. */
export function nbText(key: string, params: Record<string, string | number> = {}): string {
    const words = nb as Record<string, string>;
    return Object.entries(params).reduce(
        (text, [name, value]) => text.replace(`{${name}}`, String(value)),
        words[key] ?? key,
    );
}

const EARTH_RADIUS_M = 6_371_008.8;

/** Great-circle metres, as `turlink_core::distance_between` measures them. */
export function haversine(a: LatLon, b: LatLon): number {
    const rad = Math.PI / 180;
    const h =
        Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
        Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** The synthetic walk's start: nowhere in particular on the map of Norway (not anyone's home). */
export const START: LatLon = { lat: 60.1, lon: 10.2 };

/** The first millisecond of the synthetic walk (2026-12-18T10:00:00Z). */
export const T0 = 1_797_588_000_000;

/** A fix `seconds` after the walk began and `metres` north of its start (plus `east` metres east of it). */
export function fixAt(seconds: number, metres: number, east = 0, extra: Partial<GeoFix> = {}): GeoFix {
    return {
        t: T0 + seconds * 1000,
        lat: START.lat + metres / 111_195,
        lon: START.lon + east / (111_195 * Math.cos((START.lat * Math.PI) / 180)),
        h_acc: 5,
        ...extra,
    };
}

/** A walk on the device as the recorder leaves it when it ends: it started at `T0` and was an hour long (`extra` changes any field). */
export function tripRecord(uuid: string, owner: Owner, extra: Partial<TripRecord> = {}): TripRecord {
    return {
        uuid,
        owner,
        startedAtMs: T0,
        running: false,
        endedAtMs: T0 + 3_600_000,
        utcOffsetS: 3600,
        lang: 'nb',
        nextN: 0,
        lastFixMs: T0 + 3_600_000,
        distanceM: 0,
        runMs: 0,
        created: false,
        nextSeq: 0,
        endSent: false,
        pendingDeletes: [],
        ...extra,
    };
}

/** One request the fake server was asked, as the sync made it. */
export interface Call {
    /** `delete` is the delete of a stretch of points; `remove` is the delete of the whole trip (a discarded walk). */
    kind: 'put' | 'points' | 'end' | 'delete' | 'remove';
    uuid: string;
    body?: unknown;
}

/** What the fake server holds of one trip. */
export interface ServerTrip {
    uploadEpoch?: number;
    nextSeq: number;
    /** The `seq` of every stored point, in the order stored. */
    stored: number[];
    startedAtMs?: number;
    endedAtMs?: number;
    lang?: string;
    /** The name that came with the end: the person's own, which the server keeps. */
    typedName?: string;
    deleted: Array<[number, number]>;
}

/**
 * A server that keeps the trip contract of `docs/app-api.md` (numbering, ignored repeats, the 409 gap) and answers a script
 * of refusals first: `refuse(reply)` makes the next request, whatever it is, get `reply` and change nothing.
 */
export function fakeServer() {
    const trips = new Map<string, ServerTrip>();
    const calls: Call[] = [];
    const refusals: Array<{ reply: Reply; kind?: Call['kind']; skip: number }> = [];
    const gone = new Set<string>();
    /** The names the server gives at the end of a trip (`name(uuid, text)`): none unless a test says so, as with no tiles near. */
    const names = new Map<string, string>();

    function trip(uuid: string): ServerTrip {
        if (!trips.has(uuid)) trips.set(uuid, { nextSeq: 0, stored: [], deleted: [] });
        return trips.get(uuid)!;
    }

    function answer(call: Call, work: () => Reply): Promise<Reply> {
        calls.push(call);
        const at = refusals.findIndex((one) => !one.kind || one.kind === call.kind);
        if (at !== -1 && refusals[at]!.skip > 0) refusals[at]!.skip--;
        else if (at !== -1) return Promise.resolve(refusals.splice(at, 1)[0]!.reply);
        if (gone.has(call.uuid)) return Promise.resolve({ status: 404, body: { message: 'api.error.not_found' } });
        return Promise.resolve(work());
    }

    const api: TripApi = {
        put: (uuid, body) =>
            answer({ kind: 'put', uuid, body }, () => {
                const made = !trips.has(uuid);
                const one = trip(uuid);
                if (made) one.startedAtMs = body.started_at_ms;
                if (body.fence_upload) one.uploadEpoch = (one.uploadEpoch ?? 0) + 1;
                return {
                    status: made ? 201 : 200,
                    body: {
                        trip: { next_seq: one.nextSeq },
                        ...(body.fence_upload ? { upload_epoch: one.uploadEpoch } : {}),
                    },
                };
            }),
        points: (uuid, points, proof) =>
            answer({ kind: 'points', uuid, body: points }, () => {
                const one = trip(uuid);
                if ((proof?.upload_epoch ?? 0) !== (one.uploadEpoch ?? 0))
                    return {
                        status: 409,
                        body: {
                            message: 'api.error.trip_seq_gap',
                            next_seq: one.nextSeq,
                            upload_epoch: one.uploadEpoch ?? 0,
                        },
                    };
                if (points[0]!.seq > one.nextSeq) {
                    return { status: 409, body: { message: 'api.error.trip_seq_gap', next_seq: one.nextSeq } };
                }
                let accepted = 0;
                for (const point of points) {
                    if (point.seq < one.nextSeq) continue;
                    one.stored.push(point.seq);
                    one.nextSeq = point.seq + 1;
                    accepted++;
                }
                return { status: 200, body: { accepted, next_seq: one.nextSeq } };
            }),
        end: (uuid, body) =>
            answer({ kind: 'end', uuid, body }, () => {
                const one = trip(uuid);
                one.endedAtMs = body.ended_at_ms;
                one.lang = body.lang;
                // A typed name is stored as typed and the naming that ending does leaves it (`docs/app-api.md`, "Rename and end").
                if (body.name !== undefined) one.typedName = body.name;
                return { status: 200, body: { trip: { uuid, name: one.typedName ?? names.get(uuid) ?? null } } };
            }),
        deleteTrip: (uuid) =>
            answer({ kind: 'remove', uuid }, () => {
                // `204` the first time and a `404` after it, as the contract has it: the tombstone answers every later request.
                trips.delete(uuid);
                gone.add(uuid);
                return { status: 204 };
            }),
        deletePoints: (uuid, ranges) =>
            answer({ kind: 'delete', uuid, body: ranges }, () => {
                const one = trip(uuid);
                let deleted = 0;
                for (const pair of ranges.split(',')) {
                    const [from, to] = pair.split('-').map(Number) as [number, number];
                    one.deleted.push([from, to]);
                    const kept = one.stored.filter((seq) => seq < from || seq > to);
                    deleted += one.stored.length - kept.length;
                    one.stored = kept;
                }
                return { status: 200, body: { deleted, next_seq: one.nextSeq } };
            }),
    };

    return {
        api,
        trips,
        calls,
        /** The kinds of the requests so far, in order: `put points points end`. */
        kinds: () => calls.map((call) => call.kind),
        /** The next request (of `kind`, if given, after `skip` of that kind have gone through) is answered `reply` and changes nothing. */
        refuse(reply: Reply, kind?: Call['kind'], skip = 0) {
            refusals.push({ reply, kind, skip });
        },
        /** The name the server will give this trip when it is ended. */
        name(uuid: string, text: string) {
            names.set(uuid, text);
        },
        /** The server has deleted this trip: every request for it is a 404 from now on. */
        delete(uuid: string) {
            gone.add(uuid);
        },
        /** The server already holds this many points of a trip (a reply that was lost, an interrupted adoption). */
        have(uuid: string, count: number) {
            const one = trip(uuid);
            one.nextSeq = count;
            one.stored = Array.from({ length: count }, (_, i) => i);
        },
    };
}

/** The choices of the layers panel an account has not been told of, in memory instead of `localStorage`. */
export function memoryUnsent(): UnsentChoices {
    let all: Record<Owner, AccountChoices> = {};
    return {
        get: (owner) => all[owner] ?? {},
        set: (owner, choices) => void (all = { ...all, [owner]: choices }),
        clear: () => void (all = {}),
    };
}

/** An account that keeps the layers panel's choices as the server does. `status` is what the next writes are answered. */
export function fakeChoices(map: AccountChoices = {}) {
    const account = {
        map,
        status: 200,
        sent: [] as AccountChoices[],
        save: async (choices: AccountChoices): Promise<Reply> => {
            account.sent.push({ ...choices });
            if (account.status === 200) account.map = { ...account.map, ...choices };
            return { status: account.status };
        },
    };
    return account;
}
