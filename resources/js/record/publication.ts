// Publication never owns the GPS queue. Only a contiguous, positively acknowledged prefix
// from this browser can be shown, and only while its local zone revision is still current.
import type { Follow } from '../trips/types';
import { revokeLive } from './browser';
import { dispatch, guard } from './dispatch';
import { pendingDiscards } from './discards';
import { publicRoute, publicWalkCode } from './public-route';
import {
    clearWithdrawal,
    consentVersion,
    cooldown,
    erased,
    fenceWithdrawal,
    interrupted,
    ownerKey,
    permitKey,
    rememberCooldown,
    type RetainedStop,
    zoneSnapshot,
} from './store';
import type { Reply, SyncDeps } from './sync';
import { accountDeadline, throttled } from './update-retry';
import type { TripRecord, UploadMode, Zone } from './types';

/** Private to one persisted recording. Never copy into a request as a whole. */
export interface Device {
    secret: string;
    generation?: string;
    revision?: string;
    confirmed: number;
}

/** Stored separately so losing an upload acknowledgement can never lose a pending stop. */
export interface Publication {
    publicMask?: number;
    epoch: number;
    generation: string;
    zones?: string;
    fence: string;
    /** Revoked independently of the trip when the browser runs out of space. */
    permit: string;
    /** Name of the non-recoverable Web Lock held by the recording document. */
    authority: string;
    renewAt: number;
    stopping: boolean;
    /** First fence plus two leases, or null when an unresolved confirmation requires acknowledgment. */
    withdrawalUntil?: number | null;
    /** A Stop from any tab clears this before it waits for the upload lock. */
    preparing?: boolean;
    /** Unknown consent result. Fence the observed epoch too if the replacement never committed. */
    priorEpoch?: number;
    priorConsent?: number;
    /** Only this attempt may withdraw a predicted epoch after a lost reply. */
    confirmation?: string;
}

/** The owner's observed consent version, distinct from the upload revision. */
export interface Audience {
    /** What the public link shows, a sum of `PUBLIC_PARTS`. Zero or absent without a link. */
    public_mask?: number;
    audience?: { id: number; state: string }[];
    generation: string;
    epoch: number;
    version: string;
    consent_epoch?: number;
}

/** One explicit confirmation from the owner. */
export type Decision =
    | { public_mask: number; route?: Follow['segments'] }
    | { mode: 'all' | 'selected'; friends: number[] }
    | { username: string; operation: string };

/** The account client uses only these web operations. */
export type LiveAction = 'audience' | 'replace' | 'publish' | 'request' | 'lease' | 'stop';

/** A fresh per-trip credential, persisted before the first PUT goes on the wire. */
function newDevice(): Device {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .slice(0, 43);
    return { secret, confirmed: 0 };
}

/** A repeated create can only acknowledge an empty walk, or say whether the one batch in doubt was stored.
 * A partial or ambiguous upload settles ordinary numbering but cannot certify what is stored at those numbers.
 * The exact repeat of a batch that was stored, with its answer lost, is confirmed with nothing accepted. */
function acknowledge(trip: TripRecord, reply: Reply, sent?: number): Device | undefined {
    const device = trip.device;
    const revision = reply.body?.revision;
    if (!device || device.confirmed !== trip.nextSeq || typeof revision !== 'string') return;
    if (sent === undefined) {
        const generation = reply.body?.generation;
        const next = (reply.body?.trip as { next_seq?: number })?.next_seq;
        if (typeof generation !== 'string') return;
        if (device.generation === generation && next !== undefined && [trip.nextSeq, trip.maybeSentTo].includes(next))
            return { ...device, revision, confirmed: next };
        if (next !== 0 || device.confirmed !== 0) return;
        return { ...device, generation, revision };
    }
    const confirmed = device.confirmed + sent;
    const accepted = reply.body?.accepted;
    if ((accepted !== sent && accepted !== 0) || reply.body?.next_seq !== confirmed) return;
    return { ...device, revision, confirmed };
}

/** The server shows a walk this long after the last renewal it took. */
const LEASE_MS = 60_000;
/** A share is renewed this long after it was last confirmed, which leaves time for several tries. */
const RENEW_MS = 20_000;
/**
 * When the lease of each decision runs out, by this page's steady clock, which no change of the wall clock moves. Only the page
 * that records may renew, and a share does not outlive it, so nothing of this is stored.
 */
const leases = new Map<string, number>();

/** Counts the lease of an answer from when it was asked for (`asked`): the server began to count later than that. */
function hold(authority: string, asked: number, body: Reply['body']) {
    const { server_ms: now, source_until_ms: source, grant_until_ms: grant } = body ?? {};
    const ends = [source, grant].filter((until) => typeof until === 'number');
    leases.set(
        authority,
        asked + Math.min(LEASE_MS, ...(typeof now === 'number' ? ends.map((until) => until - now) : [])),
    );
}

/** What is left of the lease, in milliseconds. One that this page has not seen given counts from now. */
function leaseLeft({ authority }: Publication) {
    if (!leases.has(authority)) leases.set(authority, performance.now() + LEASE_MS);
    return leases.get(authority)! - performance.now();
}

/** No answer, or a server that could not give one: it says nothing of the share. */
const lost = ({ status }: Reply) => status === 0 || status >= 500;

type Target = Pick<TripRecord, 'owner' | 'uuid'>;
const refused: Reply = { status: 412 };

/** Caller serializes all network work with the same Web Lock as ordinary sync. */
export function publisher(
    deps: SyncDeps,
    mode: (trip: TripRecord, device?: Awaited<ReturnType<typeof zoneSnapshot>>['upload']) => UploadMode,
    observe: (key: string, stamp: number, now: number) => number,
) {
    const { store, api } = deps;
    const current = (trip: Target) => deps.owner() === trip.owner && (deps.accountConfirmed?.() ?? true);
    async function stamp(snapshot: string) {
        try {
            const bytes = new TextEncoder().encode(snapshot);
            return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
        } catch {
            return undefined;
        }
    }

    // The map and other tabs can learn of an account wait while this walk queues for the upload lock.
    function blocked(trip: Target): Reply | undefined {
        const wait = accountDeadline(Number(trip.owner.slice(1))) - Date.now();
        if (wait > 0) return throttled(wait);
    }

    // This path is serialized by the same Web Lock, including manual audience reads.
    async function request(
        trip: Target,
        action: LiveAction,
        body?: unknown,
        permitted?: () => Promise<boolean>,
        inspection?: () => boolean,
    ): Promise<Reply> {
        if (!api.live) return refused;
        const { owner } = trip;
        const since = erased(owner);
        const stored = async (name: string) => {
            const key = ownerKey(name, owner);
            return observe(key, await cooldown(store, key), deps.now());
        };
        const until = Math.max(
            await stored('live-retry'),
            action === 'request' ? await stored('live-lookup-retry') : 0,
        );
        const wait = until - deps.now();
        if (wait > 0) return throttled(wait);
        const send = async (): Promise<Reply> => {
            if (!current(trip) || (inspection && !inspection())) return { status: 0 };
            return blocked(trip) ?? api.live!(trip.uuid, action, body, permitted);
        };
        const reply = permitted ? await dispatch(permitted, send) : await send();
        if (!reply) return { status: 0 };
        if (reply.status === 429) {
            const name = reply.routeLimited ? 'live-lookup-retry' : 'live-retry';
            const stamp = deps.now() + (reply.retryAfter ?? 60) * 1000;
            observe(ownerKey(name, owner), stamp, deps.now());
            await rememberCooldown(store, name, owner, stamp, since);
        }
        return reply;
    }

    /** Stop intent wins over a late renewal or consent answer, including in another tab. */
    async function unchanged(trip: TripRecord, live: Publication, preparing = false) {
        const snapshot = await zoneSnapshot(store).catch(() => undefined);
        if (
            !snapshot ||
            mode(trip, snapshot.upload) !== 'live' ||
            !live.zones ||
            (await stamp(snapshot.key)) !== live.zones
        )
            return false;
        // Both the zone table and Stop can change while Web Crypto is running.
        const [held, latest, blocked] = await Promise.all([
            store.trip(trip.uuid),
            zoneSnapshot(store).catch(() => undefined),
            interrupted(store, trip),
        ]);
        const now = held?.publication;
        return !!(
            held?.running &&
            !blocked &&
            held.owner === trip.owner &&
            now &&
            now.epoch === live.epoch &&
            now.generation === live.generation &&
            (preparing ? now.preparing : !now.stopping) &&
            latest?.key === snapshot.key &&
            live.fence === consentVersion(trip.uuid) &&
            current(held) &&
            mode(held, latest.upload) === 'live'
        );
    }

    async function holder(trip: TripRecord, live: Publication) {
        const owner = await deps.lock?.holder?.(trip.uuid, live.authority);
        if (owner === 'local' && deps.recording?.(trip.uuid) === false) return;
        return owner;
    }
    // Stop can steal consent while the durable checks run, even if both stores fail.
    const allowed = async (trip: TripRecord, live: Publication, preparing = false) =>
        (await holder(trip, live)) === 'local' &&
        (await unchanged(trip, live, preparing)) &&
        (await holder(trip, live)) === 'local';

    const inRecorder = (trip: TripRecord, live: Publication) =>
        current(trip) &&
        mode(trip) === 'live' &&
        deps.recording?.(trip.uuid) !== false &&
        live.fence === consentVersion(trip.uuid);

    function proof(trip: TripRecord, observed: Audience) {
        const device = trip.device;
        if (
            !device?.revision ||
            !device.generation ||
            device.generation !== observed.generation ||
            device.confirmed !== trip.nextSeq ||
            trip.maybeSentTo !== undefined ||
            trip.pendingDeletes.length ||
            !trip.running ||
            trip.failed ||
            mode(trip) !== 'live' ||
            !current(trip) ||
            !deps.lock ||
            deps.lock.localOnly
        )
            return;
        return {
            generation: device.generation,
            live_secret: device.secret,
            revision: device.revision,
            next_seq: device.confirmed,
            epoch: observed.epoch,
            version: observed.version,
            share_from_start: true,
        };
    }

    /** Revisit the actual acknowledged queue, never the original (uncut) device recording. */
    async function ranges(trip: TripRecord, zones: Zone[]) {
        const hidden = await deps.gate?.(trip.owner, zones);
        if (!hidden) return;
        const spans: string[] = [];
        let first: number | undefined;
        let seq = 0;
        while (seq < trip.nextSeq) {
            const page = await store.queueRange(trip.uuid, seq, Math.min(500, trip.nextSeq - seq));
            if (!page.length) return;
            for (const entry of page) {
                if (!hidden(entry.point)) first ??= seq;
                else if (first !== undefined) {
                    spans.push(`${first}-${seq - 1}`);
                    first = undefined;
                }
                seq++;
            }
        }
        if (first !== undefined) spans.push(`${first}-${seq - 1}`);
        return spans.join(',') || '-';
    }

    // A device wipe keeps only this target. No GPS credentials, queue or permit
    // are needed to withdraw, and the recorded trip itself stays on the server.
    async function withdraw(trip: Target, publication: Omit<RetainedStop, 'withdrawalUntil'>): Promise<Reply> {
        const { epoch, generation, priorEpoch } = publication;
        const remove = (target: number, attempt = false) =>
            request(trip, 'stop', {
                epoch: target,
                generation,
                ...(attempt && publication.confirmation ? { confirmation: publication.confirmation } : {}),
            });
        let reply = await remove(epoch, priorEpoch !== undefined);
        if (reply.status === 412 && priorEpoch !== undefined) reply = await remove(priorEpoch);
        if (reply.status === 412) {
            const inspected = await request(trip, 'audience');
            if (inspected.status !== 200) return inspected;
            const state = inspected.body;
            if (!state || state.generation !== generation) return refused;
            if (Array.isArray(state.audience) && !state.public_mask && state.audience.length === 0)
                reply = { status: 204 };
            else if (
                typeof state.epoch === 'number' &&
                (state.consent_epoch === epoch ||
                    (priorEpoch !== undefined && state.consent_epoch === (publication.priorConsent ?? priorEpoch)))
            ) {
                // Partial withdrawal increments the epoch, but not the last affirmative consent.
                reply = await remove(state.epoch, priorEpoch !== undefined && state.consent_epoch === epoch);
                if (reply.status === 412) return { ...refused, body: state };
            } else return { ...refused, body: state };
        }
        return reply;
    }

    /** `lapsed`: the share ends without the person's Stop. */
    async function stop(trip: TripRecord, lapsed = false): Promise<Reply> {
        const publication = trip.publication;
        if (!publication || !api.live) return refused;
        const { epoch, generation } = publication;
        const same = (held: TripRecord) =>
            held.owner === trip.owner &&
            held.publication?.epoch === epoch &&
            held.publication.generation === generation;
        const fenced = await fenceWithdrawal(store, trip.uuid, trip.owner, epoch, lapsed);
        leases.delete(publication.authority);
        if (publication.authority) await revokeLive(trip.uuid, publication.authority);
        if (!fenced || !same(fenced)) return refused;
        const reply = await withdraw(trip, publication);
        if ([204, 404].includes(reply.status) && current(trip))
            await store
                .updateTrip(trip.uuid, (held) => (same(held) ? { publication: undefined } : {}))
                .then(() => clearWithdrawal(trip.uuid))
                .catch(() => {
                    /* Keep the fallback until the local cleanup succeeds. */
                });
        return reply;
    }

    /** Whether the share is to be confirmed now, by the clock that says so first. */
    const due = ({ publication: live }: TripRecord) =>
        !!live && !live.stopping && (live.renewAt <= deps.now() || leaseLeft(live) <= LEASE_MS - RENEW_MS);

    return {
        acknowledge,
        newDevice,
        due,
        stop,
        withdraw,
        audience: (trip: TripRecord, inspection?: () => boolean) =>
            request(trip, 'audience', undefined, undefined, inspection),
        async consent(
            uuid: string,
            observed: Audience,
            decision: Decision,
            authority: string,
            fence?: string,
            cancelledConsent?: string,
            initialZones?: string,
        ): Promise<Reply> {
            if (!fence || fence !== consentVersion(uuid)) return refused;
            const trip = await store.trip(uuid);
            if (
                !trip ||
                trip.cancelledConsent !== cancelledConsent ||
                !api.live ||
                trip.publication?.stopping ||
                (await interrupted(store, trip)) ||
                (await pendingDiscards(store, trip.owner)).includes(uuid)
            )
                return refused;
            const limited = blocked(trip);
            if (limited) return limited;
            if (trip.publication) {
                // An offer preserves earlier viewers. Never broaden their history
                // when a device edit was missed while the sheet was open.
                if (!(await allowed(trip, trip.publication))) {
                    await stop(trip, true);
                    return refused;
                }
                // Refuse an old sheet before it can replace the pending-stop record for a newer decision.
                if ((observed.consent_epoch ?? observed.epoch) !== trip.publication.epoch) return refused;
                const state = await request(trip, 'audience');
                if (state.status !== 200) return state;
                if (
                    state.body?.generation !== observed.generation ||
                    state.body.epoch !== observed.epoch ||
                    state.body.version !== observed.version
                )
                    return refused;
            }
            const fields = proof(trip, observed);
            if (!fields) return refused;
            const snapshot = await zoneSnapshot(store).catch(() => undefined);
            if (!snapshot || mode(trip, snapshot.upload) !== 'live' || snapshot.key !== initialZones) return refused;
            let route: string | undefined;
            if ('public_mask' in decision && decision.public_mask && decision.route !== undefined) {
                route = publicRoute(decision.route, snapshot.zones);
                if (!route) return refused;
            }
            const zones = await stamp(snapshot.key);
            if (!zones) return refused;
            // Only explicit consent can create the permit. A replacement shares
            // the old grant's guard until its outcome has been reconciled.
            const permit = trip.publication?.permit ?? crypto.randomUUID();
            if (!trip.publication) await store.putMeta(permitKey(uuid), permit);
            const eligible = await ranges(trip, snapshot.zones).catch(() => undefined);
            if (!eligible || fence !== consentVersion(uuid)) return refused;
            const publicMask = 'public_mask' in decision ? decision.public_mask : (observed.public_mask ?? 0);
            const publication: Publication = {
                ...(publicMask ? { publicMask } : {}),
                epoch: observed.epoch + 1,
                generation: observed.generation,
                zones,
                fence,
                permit,
                authority,
                renewAt: deps.now() + RENEW_MS,
                stopping: true,
                preparing: true,
                priorEpoch: observed.epoch,
                priorConsent: observed.consent_epoch,
                confirmation: 'username' in decision ? decision.operation : crypto.randomUUID(),
            };
            // A crash or unknown reply leaves a stop for the attempted epoch, never permission to renew it.
            // Those who could follow before lose the walk then too, which the person is told.
            const held = await store.updateTrip(uuid, (now) =>
                now.publication?.stopping || now.owner !== trip.owner || now.cancelledConsent !== cancelledConsent
                    ? {}
                    : { publication, ...(now.publication ? { sharingEnded: true as const } : {}) },
            );
            if (
                !held?.publication?.preparing ||
                held.publication.confirmation !== publication.confirmation ||
                held.publication.epoch !== publication.epoch
            )
                return refused;
            const permitted = guard(
                store,
                snapshot.key,
                () => allowed(held, publication, true),
                () => inRecorder(held, publication),
                held,
            );
            const settle = (next?: Publication) =>
                store.updateTrip(uuid, (now) =>
                    now.publication?.preparing && now.publication.epoch === publication.epoch
                        ? { publication: next, ...(next && !next.stopping ? { sharingEnded: undefined } : {}) }
                        : {},
                );
            if (!(await permitted())) {
                await settle(trip.publication);
                return refused;
            }
            // Whitelist the choice. The raw plan belongs only in this tab, even on a retry.
            const choice =
                'username' in decision
                    ? { username: decision.username, operation: decision.operation }
                    : 'public_mask' in decision
                      ? { public_mask: decision.public_mask, ...(route ? { public_route: route } : {}) }
                      : { mode: decision.mode, friends: decision.friends };
            const asked = performance.now();
            const reply = await request(
                held,
                'username' in decision ? 'request' : 'public_mask' in decision ? 'publish' : 'replace',
                {
                    ...choice,
                    ...fields,
                    ...(publicMask ? { public_mask: publicMask } : {}),
                    eligible,
                    confirmation: publication.confirmation,
                },
                permitted,
            );
            if (reply.status === 200 || reply.status === 201) {
                let granted = reply.body;
                if ('username' in decision) {
                    // An idempotent request receipt survives cancellation. Only the current
                    // audience can confirm the offer still belongs to this decision.
                    const inspected = await request(held, 'audience');
                    if (inspected.status !== 200) {
                        await settle({ ...publication, preparing: false });
                        return inspected;
                    }
                    const state = inspected.body;
                    if (
                        state?.generation !== publication.generation ||
                        state.consent_epoch !== publication.epoch ||
                        (state.public_mask ?? 0) !== (publication.publicMask ?? 0) ||
                        state.active !== true ||
                        !Array.isArray(state.audience) ||
                        !Number.isSafeInteger(reply.body?.friendship_id) ||
                        !state.audience.some((pair) => pair?.id === reply.body?.friendship_id)
                    ) {
                        // A lost receipt or immediate decline may still have moved existing
                        // viewers to the attempted epoch. Keep its guarded withdrawal.
                        const empty =
                            state?.generation === publication.generation &&
                            typeof state.epoch === 'number' &&
                            state.epoch >= publication.epoch &&
                            state.active === false &&
                            Array.isArray(state.audience) &&
                            !state.public_mask &&
                            state.audience.length === 0;
                        await settle(empty ? undefined : { ...publication, preparing: false });
                        return { ...refused, body: state };
                    }
                    // The receipt names no deadline.
                    granted = state;
                } else if ('public_mask' in decision) {
                    const state = reply.body;
                    const retained = observed.audience ?? [];
                    if (
                        state?.generation !== publication.generation ||
                        state.epoch !== publication.epoch ||
                        state.consent_epoch !== publication.epoch ||
                        state.active !== true ||
                        state.public_mask !== publicMask ||
                        (publicMask && !publicWalkCode(state)) ||
                        (state.public_has_route ?? false) !== !!route ||
                        !Array.isArray(state.audience) ||
                        state.audience.length !== retained.length ||
                        !state.audience.every(
                            (pair, i) => pair?.id === retained[i]?.id && pair?.state === retained[i]?.state,
                        )
                    ) {
                        await settle({ ...publication, preparing: false });
                        return refused;
                    }
                } else {
                    // The server returns the complete replacement, ordered by friendship ID.
                    const state = reply.body;
                    const expected = [...decision.friends].sort((a, b) => a - b);
                    if (
                        state?.generation !== publication.generation ||
                        state.epoch !== publication.epoch ||
                        state.consent_epoch !== publication.epoch ||
                        (state.public_mask ?? 0) !== (publication.publicMask ?? 0) ||
                        state.active !== true ||
                        typeof state.version !== 'string' ||
                        !Array.isArray(state.audience) ||
                        state.audience.length !== expected.length ||
                        !state.audience.every(
                            (pair, index) => pair?.state === 'accepted' && pair.id === expected[index],
                        )
                    ) {
                        await settle({ ...publication, preparing: false });
                        return refused;
                    }
                }
                if (!(await permitted())) {
                    // A Stop has already been written down, and is not told to the person who pressed it.
                    await stop(held, true);
                    return refused;
                }
                const saved = await settle({
                    ...publication,
                    stopping: false,
                    preparing: false,
                    priorEpoch: undefined,
                    priorConsent: undefined,
                });
                if (!saved?.publication || saved.publication.stopping) return refused;
                hold(authority, asked, granted);
            } else if (reply.status >= 400 && reply.status < 500) {
                await settle(trip.publication);
            } else await settle({ ...publication, preparing: false });
            return reply;
        },
        /**
         * Revoke before reconnect upload. No GPS is needed to renew during a pause. A request with no answer is tried again at
         * the next beat, until the lease is over. Nothing is sent meanwhile: `false` says the audience is not confirmed.
         */
        async check(trip: TripRecord): Promise<boolean> {
            const live = trip.publication;
            if (!live) return true;
            if (!api.live || !current(trip)) return false;
            const revoke = async () => [204, 404].includes((await stop(trip, true)).status);
            if (live.stopping || !trip.device || !(await unchanged(trip, live))) return revoke();
            const owner = await holder(trip, live);
            if (owner === 'other') return false;
            if (!owner || leaseLeft(live) <= 0) return revoke();
            // The proof of a renewal is what the server has. A batch without an answer goes again first (`sync.ts`).
            if (!due(trip) || trip.maybeSentTo !== undefined) return true;
            const result = await request(trip, 'audience');
            if (result.status === 429) return false;
            // No answer is also what a request gets that was held back here, so what allows the share is read again.
            if (lost(result) && (await allowed(trip, live))) return false;
            const state = result.body;
            if (
                result.status !== 200 ||
                !state ||
                typeof state.epoch !== 'number' ||
                (state.consent_epoch ?? state.epoch) !== live.epoch ||
                (state.public_mask ?? 0) !== (live.publicMask ?? 0) ||
                state.active !== true ||
                typeof state.version !== 'string'
            )
                return revoke();
            const fields = proof(trip, { generation: live.generation, epoch: state.epoch, version: state.version });
            const snapshot = await zoneSnapshot(store).catch(() => undefined);
            if (
                !fields ||
                !snapshot ||
                (await stamp(snapshot.key)) !== live.zones ||
                !(await deps.gate?.(trip.owner, snapshot.zones).catch(() => null))
            )
                return revoke();
            // Require a committed write before each dispatch, including a CSRF retry.
            // If no tab can persist Stop, the last confirmed lease must expire.
            const permitted = guard(
                store,
                snapshot.key,
                async () => {
                    const writable = await store.updateTrip(trip.uuid, {}).catch(() => undefined);
                    return !!writable && allowed(trip, live);
                },
                () => inRecorder(trip, live),
                trip,
            );
            const asked = performance.now();
            const lease = await request(
                trip,
                'lease',
                { ...fields, pulse: state.pulse, ...(live.publicMask ? { public_mask: live.publicMask } : {}) },
                permitted,
            );
            if (lease.status === 429 || (lost(lease) && (await permitted()))) return false;
            if (lease.status === 412 && (await allowed(trip, live))) {
                // A viewer may leave after the read, and a renewal whose answer was lost may count only now.
                // Retry a changed audience on the next beat.
                const latest = await request(trip, 'audience');
                if (latest.status === 429 || (lost(latest) && (await allowed(trip, live)))) return false;
                if (
                    latest.status === 200 &&
                    latest.body?.generation === live.generation &&
                    latest.body.consent_epoch === live.epoch &&
                    latest.body.active === true &&
                    (latest.body.epoch !== state.epoch ||
                        latest.body.version !== state.version ||
                        latest.body.pulse !== state.pulse)
                )
                    return false;
            }
            if (lease.status !== 200 || !(await allowed(trip, live))) return revoke();
            hold(live.authority, asked, lease.body);
            const saved = await store.updateTrip(trip.uuid, (now) =>
                now.publication?.epoch === live.epoch && !now.publication.stopping
                    ? { publication: { ...live, renewAt: deps.now() + RENEW_MS } }
                    : {},
            );
            return !!saved?.publication && !saved.publication.stopping;
        },
        async origin(trip: TripRecord, zones: string) {
            const { device, publication } = trip;
            if (!device?.revision || device.confirmed !== trip.nextSeq) return;
            const send =
                publication &&
                !publication.stopping &&
                leaseLeft(publication) > 0 &&
                publication.zones &&
                publication.zones === (await stamp(zones)) &&
                mode(trip) === 'live' &&
                current(trip) &&
                trip.running;
            return {
                live_secret: device.secret,
                live_revision: device.revision,
                ...(send ? { live_epoch: publication.epoch } : {}),
            };
        },
    };
}
