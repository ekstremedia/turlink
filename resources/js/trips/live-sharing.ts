// The person's own walk as friends see it live: who the server says sees it, sharing it, and Stop. The friends' walks are
// `live-friends.ts`, which makes this and has the socket, the page's visibility and the request budget the two of them share.
import { ref, watch } from 'vue';
import type { Controller } from '../record/controller';
import type { Audience, Decision } from '../record/publication';
import { publicWalkCode } from '../record/public-route';
import type { Reply } from '../record/sync';
import { throttled } from '../record/update-retry';
import { elapsed, startRead } from './live-walk';
import type { Follow } from './types';

/** The server's answer about the person's own walk: who sees it, and until when it says so. */
export interface Owner extends Audience {
    active: boolean;
    public_has_route?: boolean;
    /** Separate identifier, authorizing only the opted-in social image. */
    public_preview?: string;
    public_viewers?: number;
    consent_epoch: number;
    pulse: number;
    audience: { id: number; state: 'pending' | 'accepted' }[];
    server_ms: number;
    grant_until_ms: number | null;
    source_until_ms: number | null;
}

const counter = (value: number) => Number.isSafeInteger(value) && value >= 0;
const deadline = (value: number | null) => value === null || (counter(value) && value > 0 && value <= 8640000000000000);
const token = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
function validOwner(owner: Owner) {
    return (
        owner &&
        token(owner.version) &&
        token(owner.generation) &&
        typeof owner.active === 'boolean' &&
        (owner.public_has_route === undefined || typeof owner.public_has_route === 'boolean') &&
        (owner.public_viewers === undefined || counter(owner.public_viewers)) &&
        counter(owner.epoch) &&
        counter(owner.consent_epoch) &&
        owner.consent_epoch <= owner.epoch &&
        counter(owner.pulse) &&
        owner.server_ms > 0 &&
        deadline(owner.server_ms) &&
        deadline(owner.source_until_ms) &&
        deadline(owner.grant_until_ms) &&
        Array.isArray(owner.audience) &&
        owner.audience.every(
            (row) => row && counter(row.id) && row.id > 0 && (row.state === 'pending' || row.state === 'accepted'),
        ) &&
        new Set(owner.audience.map((row) => row.id)).size === owner.audience.length &&
        (!owner.active ||
            ((owner.audience.length || owner.public_mask) &&
                owner.source_until_ms &&
                owner.grant_until_ms &&
                owner.source_until_ms - owner.server_ms <= 60_000))
    );
}

/** Keep either credential out of reactive state and any reply passed on to the screen. */
function takeCode(reply: Reply) {
    const code = publicWalkCode(reply.body);
    delete reply.body?.public_short_code;
    delete reply.body?.public_code;
    return code;
}

/** What of the panel's state is this half's to say; `stopping` and `offline` it only reads. */
interface SharingState {
    owner: Owner | null;
    sharing: boolean;
    working: boolean;
    ownerFailed: boolean;
    readonly stopping: boolean;
    readonly offline: boolean;
}

/** What `live-friends.ts` lends it. */
interface Host {
    ctl: Controller;
    state: SharingState;
    /** The page is still this account's. */
    current: () => boolean;
    /** And is before the person. */
    available: () => boolean;
    ownTrip: () => string | undefined;
    /** The panel is open. */
    open: () => boolean;
    /** When the server may be asked again, in ms since the epoch. */
    limit: () => number;
    throttle: (seconds: number) => void;
    /** Asks within the request budget, for the walk there is then. */
    automatic: () => Promise<void>;
    retireAutomatic: () => void;
}

export function createSharing(host: Host) {
    const { ctl, state, current, available, ownTrip, limit, throttle, automatic, retireAutomatic } = host;

    // Sync updates the device list after the first PUT. The recorder's copy may still say it is local.
    function localWalk() {
        const uuid = ownTrip();
        const trip = ctl.state.trips.find((row) => row.uuid === uuid) ?? ctl.state.recorder.trip;
        return trip?.created === false && !trip.publication ? trip : undefined;
    }

    /** Only the signed-in recorder may choose to upload this walk in place of the device default. */
    function uploadCandidate() {
        const { account, recorder } = ctl.state;
        const trip = recorder.trip;
        if (!trip || account?.kind !== 'account' || account.owner !== trip.owner || !navigator.locks) return;
        if (recorder.phase !== 'recording' && recorder.phase !== 'paused') return;
        if (ctl.uploadMode(trip.uuid) !== 'live' && !trip.failed) return trip.uuid;
    }

    /** A private recording can be registered before its first point, only on this walker's request. */
    function waitingForUpload() {
        const trip = localWalk();
        const { account, recorder } = ctl.state;
        return (
            !!trip &&
            !trip.failed &&
            !!navigator.locks &&
            account?.kind === 'account' &&
            account.owner === trip.owner &&
            (recorder.phase === 'recording' || recorder.phase === 'paused') &&
            ctl.uploadMode(trip.uuid) === 'live'
        );
    }

    const preparing = ref<string>();
    const prepareFailed = ref<string>();
    async function prepareWalk() {
        const uuid = ownTrip();
        const current = () =>
            available() &&
            !state.offline &&
            !state.stopping &&
            !state.working &&
            uuid === ownTrip() &&
            waitingForUpload();
        if (!uuid || preparing.value || !current()) return;
        preparing.value = uuid;
        prepareFailed.value = undefined;
        try {
            await ctl.prepareWalk(uuid, current);
        } catch {
            // A storage failure leaves the recording local and the same action available to retry.
        } finally {
            if (preparing.value === uuid) {
                preparing.value = undefined;
                if (current()) prepareFailed.value = uuid;
            }
        }
    }

    async function uploadThisWalk(uuid: string) {
        if (
            !available() ||
            !host.open() ||
            state.offline ||
            state.stopping ||
            state.working ||
            uploadCandidate() !== uuid
        )
            return false;
        if (!(await ctl.uploadThisWalk(uuid))) return false;
        if (ownTrip() === uuid && host.open() && !state.owner && !inspecting) {
            if (localWalk()) await prepareWalk();
            else void inspect();
        }
        return true;
    }

    const eligible = () =>
        available() &&
        !state.offline &&
        !state.stopping &&
        ctl.uploadMode(ownTrip()) === 'live' &&
        !!navigator.locks &&
        !!state.owner &&
        ctl.state.recorder.phase !== 'resume' &&
        ctl.state.trips.some(
            (trip) =>
                trip.uuid === ownTrip() &&
                !trip.publication?.stopping &&
                trip.device?.generation === state.owner?.generation,
        );

    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let anchor: { start: ReturnType<typeof startRead>; duration: number } | undefined;
    let stopVersion = 0;
    let verifyWithdrawal = false;

    // The sync lock can be occupied by a stalled upload. Coalesce all later inspections
    // into one trailing read without holding up unrelated account notifications.
    let inspecting: Promise<void> | undefined;
    const checkingTrip = ref<string>();
    let inspectAgain = false;
    function inspect() {
        inspectAgain = true;
        return (inspecting ??= (async () => {
            try {
                while (inspectAgain) {
                    inspectAgain = false;
                    await read();
                }
            } finally {
                inspecting = undefined;
                checkingTrip.value = undefined;
            }
        })());
    }
    async function read() {
        const uuid = ownTrip();
        if (
            !uuid ||
            !available() ||
            state.offline ||
            state.stopping ||
            state.working ||
            limit() > Date.now() ||
            ctl.uploadMode(ownTrip()) !== 'live' ||
            localWalk()
        )
            return;
        retireAutomatic();
        const captured = ++revision;
        if (verifyWithdrawal) {
            const stopping = await ctl.withdrawalPending(uuid).catch(() => undefined);
            if (!available() || captured !== revision || ownTrip() !== uuid || stopping === undefined) return;
            verifyWithdrawal = false;
            if (stopping) {
                ctl.withdrawals.rememberStop(uuid, null);
                return;
            }
            if (state.stopping || state.working || state.offline || limit() > Date.now()) return;
        }
        const start = startRead();
        // The upload lock and device reads can outlive a visible inspection.
        // Withdrawal and lease reconciliation have their own independent demand.
        const sameInspection = () => available() && captured === revision && ownTrip() === uuid;
        checkingTrip.value = uuid;
        const reply: Reply = await ctl.sync
            .audience(
                uuid,
                () =>
                    sameInspection() &&
                    !state.offline &&
                    !state.stopping &&
                    !state.working &&
                    ctl.uploadMode(ownTrip()) === 'live',
            )
            .catch(() => ({ status: 0 }));
        if (!sameInspection()) return;
        takeCode(reply);
        const owner = reply.body as unknown as Owner;
        if (reply.status !== 200 || !validOwner(owner)) {
            if (reply.status === 429) throttle(reply.retryAfter ?? 60);
            state.ownerFailed = true;
            state.owner = null;
            return;
        }
        apply(owner, start);
    }

    function retireTimers() {
        clearTimeout(timer);
        clearTimeout(expiry);
        anchor = undefined;
    }
    // Timers can pause while the computer sleeps. Recheck both clocks when
    // the page returns or the person acts on the displayed audience.
    function recheck() {
        if (!state.owner?.active || !anchor || elapsed(anchor.start) < anchor.duration) return false;
        retireTimers();
        state.owner = null;
        return true;
    }
    function checkOnFocus() {
        if (recheck() && !inspecting) void automatic();
    }
    function apply(owner: Owner, start: ReturnType<typeof startRead>) {
        retireTimers();
        // Another tab can revoke and replace the link between polls without changing the recording.
        if (
            !owner.active ||
            !owner.public_mask ||
            owner.generation !== link?.generation ||
            owner.consent_epoch !== link.consent
        )
            link = undefined;
        else if (!owner.public_has_route) link.route = undefined;
        state.ownerFailed = false;
        state.sharing = owner.active;
        const duration = owner.active
            ? Math.min(owner.grant_until_ms!, owner.source_until_ms!) - owner.server_ms
            : Infinity;
        const left = duration - elapsed(start);
        if (left > 0 && owner.active) anchor = { start, duration };
        // An older answer arriving after its deadline cannot verify recipients.
        state.owner = left > 0 ? owner : null;
        if (!owner.active) return;
        if (left > 20_000 || left <= 0) timer = setTimeout(() => void automatic(), 20_000);
        if (left > 0)
            expiry = setTimeout(
                () => {
                    if (state.owner !== owner) return;
                    state.owner = null;
                    // Expiry remains independent of a blocked or pending inspection.
                    if (!inspecting) void automatic();
                },
                Math.min(left, 2147483647),
            );
    }

    // The viewer credential stays in this recording document only.
    let link: { generation: string; consent: number; code: string; route?: Follow['segments'] } | undefined;
    function publicCode() {
        const owner = state.owner;
        return owner?.active && owner.public_mask && link?.generation === owner.generation ? link.code : undefined;
    }
    async function share(observed: Owner, decision: Decision, confirmed?: () => void): Promise<Reply> {
        checkOnFocus();
        const uuid = ownTrip();
        if (
            !uuid ||
            !available() ||
            !eligible() ||
            !navigator.onLine ||
            state.working ||
            ctl.uploadMode(ownTrip()) !== 'live' ||
            state.owner?.version !== observed.version
        )
            return { status: 412 };
        const wait = limit() - Date.now();
        if (wait > 0) return throttled(wait);
        revision++;
        const stop = stopVersion;
        state.working = true;
        const start = startRead();
        const route = 'public_mask' in decision ? decision.route : undefined;
        const reply: Reply = await ctl.sync.shareWalk(uuid, observed, decision).catch(() => ({ status: 0 }));
        const code = takeCode(reply);
        if (stop !== stopVersion || !current() || ownTrip() !== uuid) return { status: 412 };
        if (reply.status === 200 || reply.status === 201) {
            // Do not show recipients from the previous grant while a follow-up read
            // waits for the network. A request receipt alone cannot name the audience.
            const owner = reply.body as unknown as Owner;
            if (
                available() &&
                !state.offline &&
                validOwner(owner) &&
                owner.active &&
                owner.generation === observed.generation &&
                owner.epoch === observed.epoch + 1
            ) {
                if ('public_mask' in decision) {
                    link =
                        owner.public_mask && code
                            ? { generation: owner.generation, consent: owner.consent_epoch, code, route }
                            : undefined;
                } else if (link && link.consent === observed.consent_epoch) {
                    // A confirmed local friend edit keeps the same public link.
                    link.consent = owner.consent_epoch;
                }
                apply(owner, start);
                // The publisher checked this exact recipient set. Retire only the
                // corresponding draft before the version watcher runs.
                if (state.owner === owner && 'friends' in decision) confirmed?.();
            } else {
                state.owner = null;
                state.sharing = true;
            }
        } else {
            // A committed offer may have failed its follow-up verification with any
            // status. Only a durable fence distinguishes it from a refused preflight.
            const stopping = await ctl.withdrawalPending(uuid).catch(() => undefined);
            if (stop !== stopVersion || !current() || ownTrip() !== uuid) return { status: 412 };
            if (stopping !== false) {
                revision++;
                state.owner = null;
                state.sharing = true;
                if (stopping) ctl.withdrawals.rememberStop(uuid, null);
                else {
                    verifyWithdrawal = true;
                    state.working = false;
                    state.ownerFailed = true;
                    return reply;
                }
            }
        }
        state.working = false;
        await inspect();
        return reply;
    }

    async function stop() {
        link = undefined;
        const uuid = ownTrip();
        if (!uuid || !current()) return;
        const version = ++stopVersion;
        revision++;
        // A click cannot start the expiry horizon. Wait for the durable fence
        // callback, which also distinguishes an unresolved confirmation.
        if (!state.stopping) ctl.withdrawals.rememberStop(uuid, null);
        verifyWithdrawal = false;
        state.working = false;
        state.owner = null;
        const reply = await ctl.sync
            .stopSharing(uuid, (deadline) => {
                if (current() && version === stopVersion && ownTrip() === uuid)
                    ctl.withdrawals.rememberStop(uuid, deadline, true);
            })
            .catch(() => ({ status: 0 }));
        if (!current() || ownTrip() !== uuid || version !== stopVersion) return;
        if (reply.status === 204 || reply.status === 404) {
            state.sharing = false;
            ctl.withdrawals.forgetStop(uuid);
        }
    }

    return {
        publicCode,
        /** Only the exact route confirmed for this live link may stay checked on reopening the sheet. */
        publicRoute: () => (publicCode() && state.owner?.public_has_route ? link?.route : undefined),
        eligible,
        uploadCandidate,
        uploadThisWalk,
        prepareWalk,
        waitingForUpload,
        prepareFailed: () => !!prepareFailed.value && prepareFailed.value === ownTrip(),
        /** Only an outstanding check of this recording can explain a missing audience. */
        checkingOwner() {
            if (preparing.value && preparing.value === ownTrip()) return true;
            const uuid = checkingTrip.value;
            return (
                !!uuid &&
                uuid === ownTrip() &&
                !state.owner &&
                !state.ownerFailed &&
                !!navigator.locks &&
                ctl.uploadMode(ownTrip()) === 'live' &&
                ctl.state.recorder.phase !== 'resume' &&
                ctl.state.trips.some((trip) => trip.uuid === uuid && !trip.failed && !!trip.device?.generation)
            );
        },
        inspect,
        recheck,
        checkOnFocus,
        share,
        stop,
        /** The page is out of sight or without a network: an answer on its way is dropped, and nobody is named as a recipient. */
        conceal() {
            revision++;
            state.owner = null;
        },
        /** Another walk is the person's own now, or none. */
        startOver() {
            preparing.value = undefined;
            prepareFailed.value = undefined;
            link = undefined;
            stopVersion++;
            verifyWithdrawal = false;
            revision++;
            state.owner = null;
            state.ownerFailed = false;
            state.sharing = false;
            state.working = false;
            retireTimers();
        },
        /** Follows the walk as the device keeps it; its first look is at once. Returns what ends it. */
        watch() {
            const unwatchStopping = watch(
                () => state.stopping,
                (waiting, previous) => {
                    if (previous && !waiting) state.sharing = false;
                },
                { flush: 'sync' },
            );
            const unwatchTrip = watch(
                () => ctl.state.trips.find((trip) => trip.uuid === ownTrip()),
                (trip, before) => {
                    if (!trip || !current() || state.working) return;
                    if (before?.publication && !trip.publication) {
                        link = undefined;
                        revision++;
                        state.owner = null;
                        state.sharing = verifyWithdrawal;
                    }
                    if (trip.publication?.preparing) {
                        // An interrupted confirmation may still cover the previous audience.
                        // Recovery must offer Stop without treating the staged decision as consent.
                        revision++;
                        state.sharing = true;
                        state.owner = null;
                        return;
                    }
                    if (trip.publication?.stopping) return;
                    const prior = before?.uuid === trip.uuid ? before.publication : undefined;
                    const verified =
                        state.owner?.active &&
                        state.owner.generation === trip.publication?.generation &&
                        state.owner.consent_epoch === trip.publication.epoch;
                    const restored =
                        trip.publication &&
                        !verified &&
                        (!prior ||
                            prior.stopping ||
                            prior.preparing ||
                            trip.publication.permit !== prior.permit ||
                            trip.publication.epoch !== prior.epoch);
                    if (restored) {
                        // A durable permit can outlive the screen. Keep Stop available while
                        // the server confirms whether the audience is still active.
                        revision++;
                        state.sharing = true;
                        state.owner = null;
                    }
                    if (restored || (host.open() && !state.owner && trip.device?.generation)) void automatic();
                },
                { immediate: true },
            );
            return () => {
                unwatchTrip();
                unwatchStopping();
            };
        },
        retireTimers,
    };
}
