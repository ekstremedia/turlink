// A withdrawal can outlive the recording, its device row and the optional live map.
import { shallowReactive, watch } from 'vue';
import type { Controller, ControllerState } from './controller';
import { MAX_WITHDRAWAL_MS } from './store';

/** Keep only the confirmed owner's notice deadlines. Sync owns the durable withdrawal. */
export function createWithdrawals(
    state: ControllerState,
    confirmed: () => boolean,
    pending: Controller['withdrawalPending'],
    discarded?: () => Promise<Map<string, number | null>>,
) {
    const held = shallowReactive(new Map<string, number | null>());
    // Disk timestamps identify a fence. Only elapsed time in this document can
    // prove two complete leases have passed, even if the device clock jumps.
    const horizons = new Map<string, { deadline: number; until: number }>();
    const own = () => state.recorder.trip?.uuid;
    let key = '';
    let timer: ReturnType<typeof setTimeout> | undefined;

    // This fallback can also warn during temporary IndexedDB unavailability.
    // Another tab retiring a different walk must not overwrite our notice.
    function remove(uuid: string, deadline: number | null) {
        held.delete(uuid);
        if (!key || !confirmed()) return;
        try {
            if (localStorage.getItem(key + uuid) === String(deadline)) localStorage.removeItem(key + uuid);
        } catch {
            /* The device queue remains authoritative. */
        }
    }
    function schedule() {
        clearTimeout(timer);
        const now = performance.now();
        let next = Infinity;
        for (const [uuid, deadline] of held) {
            if (deadline === null) continue;
            const prior = horizons.get(uuid);
            const until = prior?.deadline === deadline ? prior.until : now + MAX_WITHDRAWAL_MS;
            if (prior?.deadline !== deadline) horizons.set(uuid, { deadline, until });
            if (until <= now) remove(uuid, deadline);
            else next = Math.min(next, until);
        }
        if (Number.isFinite(next)) timer = setTimeout(schedule, next - now);
    }

    function rememberStop(uuid: string, deadline: number | null = Date.now() + MAX_WITHDRAWAL_MS, proven = false) {
        if (!key || !confirmed()) return;
        const prior = held.get(uuid);
        // Keep the first observed fence on retry. Only a durable marker can
        // replace an indefinite notice or identify a new established consent.
        if (prior === deadline || (!proven && prior !== undefined && deadline !== null)) return;
        const horizon = horizons.get(uuid);
        if (horizon?.deadline === deadline && horizon.until <= performance.now()) return;
        if (deadline === null) horizons.delete(uuid);
        held.set(uuid, deadline);
        try {
            localStorage.setItem(key + uuid, String(deadline));
        } catch {
            /* The publication or discard survives quota failure. */
        }
        schedule();
    }
    function forgetStop(uuid: string) {
        const deadline = held.get(uuid);
        horizons.delete(uuid);
        if (key && confirmed() && deadline !== undefined) {
            remove(uuid, deadline);
            schedule();
        }
    }

    const dispose = watch(
        () => state.account,
        (account, _, cleanup) => {
            if (account.kind !== 'account' || !confirmed()) return;
            key = 'turlink-stop-notices-' + account.me.user.id + ':';
            try {
                for (let n = 0; n < localStorage.length; n++) {
                    const name = localStorage.key(n);
                    if (!name?.startsWith(key)) continue;
                    const text = localStorage.getItem(name);
                    const deadline = text === 'null' ? null : Number(text);
                    if (deadline === null || (Number.isSafeInteger(deadline) && deadline > 0))
                        held.set(name.slice(key.length), deadline);
                }
            } catch {
                /* The stored publication and queued discard remain authoritative. */
            }
            if (held.size) schedule();
            const reconcile = watch(
                [() => state.trips, () => state.notes?.discardWaiting],
                ([trips], _, retire) => {
                    let active = true;
                    retire(() => {
                        active = false;
                    });
                    if (!confirmed()) return;
                    for (const trip of trips) {
                        const publication = trip.publication;
                        if (publication?.stopping && !publication.preparing)
                            rememberStop(
                                trip.uuid,
                                publication.withdrawalUntil ?? null,
                                publication.withdrawalUntil !== undefined,
                            );
                    }
                    // A peer can discard while this map remains open. Re-read its
                    // queue on each refresh, retrying failures without losing evidence.
                    void (async () => {
                        const deadlines = await discarded?.().catch(() => undefined);
                        const current = () => active && state.account === account && confirmed();
                        if (!current()) return;
                        if (deadlines) for (const [uuid, deadline] of deadlines) rememberStop(uuid, deadline, true);
                        for (const [uuid, deadline] of held) {
                            if (deadlines?.has(uuid) || trips.some((trip) => trip.uuid === uuid && trip.publication))
                                continue;
                            void pending(uuid)
                                .then((waiting) => {
                                    if (waiting === false && current() && deadline === held.get(uuid)) forgetStop(uuid);
                                })
                                .catch(() => {
                                    /* An unavailable store cannot confirm a withdrawal. */
                                });
                        }
                    })();
                },
                { immediate: true },
            );
            cleanup(() => {
                reconcile();
                clearTimeout(timer);
                key = '';
                held.clear();
                horizons.clear();
            });
        },
        { immediate: true, flush: 'sync' },
    );
    return {
        get stopping() {
            return confirmed() && held.has(own() ?? '');
        },
        get withdrawing() {
            return confirmed() && [...held.keys()].some((uuid) => uuid !== own());
        },
        rememberStop,
        forgetStop,
        dispose,
    };
}
