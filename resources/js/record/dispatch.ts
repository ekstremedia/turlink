// One short critical section across browser tabs. A GPS request, consent or
// renewal and a zone or upload-mode edit must have a single observable order.
import type { Reply } from './sync';
import type { Store } from './store';
import type { TripRecord } from './types';

/** Identifies the client editing device settings across documents. */
export const PRIVACY_LOCK = 'turlink-record-privacy';

/** A zone edit or mode change waits only for the final check and synchronous send. */
export async function editPrivacy<T>(edit: () => Promise<T>): Promise<T> {
    return navigator.locks ? navigator.locks.request(PRIVACY_LOCK, edit) : edit();
}

type Started = { response: Promise<Reply> };
type Check = (() => Promise<boolean>) & {
    submit?: (send: () => Promise<Reply>) => Promise<Started | undefined>;
};

/** Bind the validated snapshot to the exact instant of dispatch, including a CSRF resend. */
export function guard(
    store: Store,
    key: string,
    check: () => Promise<boolean>,
    current: () => boolean,
    live?: TripRecord,
): Check {
    const submit = async (send: () => Promise<Reply>) => {
        const start = () => (current() ? { response: send() } : undefined);
        return store.atDispatch ? store.atDispatch(key, start, live) : start();
    };
    return Object.assign(check, { submit });
}

/** Start the request under the lock. The returned network promise must outlive it. */
export async function dispatch(check: Check, send: () => Promise<Reply>): Promise<Reply | undefined> {
    let sent = false;
    const launch = () => {
        sent = true;
        return send();
    };
    const start = async () => {
        if (!(await check())) return;
        return check.submit ? check.submit(launch) : { response: launch() };
    };
    try {
        const started = navigator.locks
            ? await navigator.locks.request(PRIVACY_LOCK, { mode: 'shared' }, start)
            : await start();
        return started?.response;
    } catch {
        // A failed validation cancels a CSRF retry. Once send began the server might have accepted it.
        if (sent) return { status: 0 };
    }
}
