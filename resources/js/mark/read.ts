// The site's deleted-account refusal is handed to one request only. Once a preview has been sent,
// closing it cancels rendering immediately but still leaves time to read that one refusal.
import { shareDeadline } from '../trips/deadline';
import { accountGeneration, rememberedAccountId } from '../account';
import type { Controller } from '../record/controller';
import type { Reply } from '../record/sync';
import { previewHeaders } from './access';
import { observeSession } from '../record/observer';

const drainMs = 15_000;

interface Reading {
    next?: (proceed: boolean) => void;
}

// One request per cut can be draining and at most one renewal can wait behind it. A flurry of
// visibility/focus changes replaces that waiter instead of retaining an unbounded promise chain.
const reads = new Map<string, Reading>();

/** Read the selected review or its renewed cut under the exact viewer that dispatched it. */
export async function readPreviewTrip(
    ctl: Controller,
    uuid: string,
    stale?: AbortSignal,
    maxPoints?: number,
): Promise<Reply> {
    const viewer = () => (ctl.state.account.kind === 'account' ? ctl.state.account.me.user.id : null);
    const id = viewer();
    const generation = accountGeneration();
    const current = () => viewer() === id && rememberedAccountId() === id && accountGeneration() === generation;
    if (id === null || !current() || stale?.aborted) return { status: 0 };
    const key = id + '-' + generation + '-' + uuid;
    const earlier = reads.get(key);
    if (earlier) {
        earlier.next?.(false);
        const proceed = await new Promise<boolean>((resolve) => (earlier.next = resolve));
        if (!proceed || stale?.aborted || !current() || reads.has(key)) return { status: 0 };
    }
    const session = observeSession(ctl);
    if (!session) return { status: 0 };
    const reading: Reading = {};
    reads.set(key, reading);
    const request = new AbortController();
    const cancel = () => request.abort();
    const timer = setTimeout(cancel, drainMs);
    const aborted = new Promise<null>((resolve) => request.signal.addEventListener('abort', () => resolve(null)));
    try {
        const suffix = maxPoints === undefined ? '' : '?max_points=' + maxPoints;
        const started = Date.now();
        const response = fetch('/account/trips/' + encodeURIComponent(uuid) + suffix, {
            credentials: 'same-origin',
            mode: 'same-origin',
            redirect: 'error',
            cache: 'no-store',
            headers: { Accept: 'application/json', 'X-Expected-Account': String(id), ...previewHeaders },
            signal: request.signal,
        });
        const reply = await Promise.race([response, aborted]);
        if (!reply) return { status: 0 };
        if (reply.status === 401) {
            session.denied?.();
            const body = await Promise.race([reply.json().catch(() => null), aborted]);
            // A timed-out body loses the notice, never the refusal itself.
            const message = typeof body?.message === 'string' ? body.message : 'api.error.unauthenticated';
            if ((await session.refused(message)) && current()) await ctl.refused?.(message, id, generation);
            return { status: 401 };
        }
        session.finish();
        if (reply.status === 412 && reply.headers.get('X-Account-Mismatch') === '1' && current()) {
            session.mismatch?.();
            return { status: 0 };
        }
        if (stale?.aborted || !current()) {
            cancel();
            return { status: 0 };
        }
        if (reply.status !== 200) return { status: reply.status };
        stale?.addEventListener('abort', cancel);
        const body = await Promise.race([reply.json(), aborted]);
        if (!current() || request.signal.aborted) return { status: 0 };
        const remaining = reply.headers.get('X-Share-Remaining-Ms');
        return remaining === null
            ? { status: 200, body }
            : { status: 200, body, shareUntil: shareDeadline(started, remaining) };
    } catch {
        return { status: 0 };
    } finally {
        clearTimeout(timer);
        stale?.removeEventListener('abort', cancel);
        session.finish();
        reads.delete(key);
        reading.next?.(true);
    }
}
