// Asks our own server for the radar's pictures (R54), and keeps them while they are wanted. The browser never asks MET.
//
// What it promises (`docs/app-api.md`, "The radar"):
//   * every picture is the whole country and no request names a place. They carry no cookie and no referrer;
//   * the list is read when somebody begins to look, then when it says itself that it is worth it (`next`), and only while the
//     page is seen. After a failure it waits a minute, or until the network is back;
//   * a list is had when its newest picture is here too: one without it is a failure. A failure leaves the last list, whose age
//     is told by the clock (`stateOf`), and one that has become too old to say anything is let go when somebody looks again;
//   * a picture is fetched when it is to be drawn, once, and held as it came until the list no longer names it.
import { parseList, stateOf, type List } from './model';

/** After this long a request is given up. */
const TIMEOUT_MS = 20_000;
/** How long a failure is left alone. */
export const AGAIN_MS = 60_000;
/** The list is never asked for more often than this, nor more seldom, whatever `next` and the clock of the device say. */
const LEAST_MS = 2_000;
export const MOST_MS = 6 * 60_000;

export interface Shown {
    /** The last that was had; `null` before the first. */
    list: List | null;
    /** The last try failed. */
    failed: boolean;
}

async function get(address: string): Promise<Response | null> {
    try {
        const response = await fetch(address, {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            mode: 'same-origin',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        return response.ok ? response : null;
    } catch {
        // Offline or given up.
        return null;
    }
}

export function createRadar(show: (shown: Shown) => void) {
    let list: List | null = null;
    let failed = false;
    let wanted = false;
    let busy = false;
    /** When the list is to be read again. */
    let due = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const held = new Map<string, Promise<ArrayBuffer | null>>();

    const tell = () => show({ list, failed });

    function plan() {
        clearTimeout(timer);
        if (wanted && !document.hidden) timer = setTimeout(ask, Math.max(0, due - Date.now()));
    }

    async function ask() {
        if (busy || !wanted) return;
        busy = true;
        const response = await get('/api/radar');
        const next = parseList(await response?.json().catch(() => null));
        // The radar may have been hidden while the list was in flight.
        if (!wanted) {
            busy = false;
            return;
        }
        const newest = next?.pictures.at(-1);
        failed = !next || (!!newest && !(await picture(newest.url)));
        busy = false;
        const now = Date.now();
        if (failed) {
            // It is this list's to try again.
            if (newest) held.delete(newest.url);
            due = now + AGAIN_MS;
        } else {
            list = next!;
            const named = new Set(list.pictures.map(({ url }) => url));
            for (const url of held.keys()) if (!named.has(url)) held.delete(url);
            due = Math.min(Math.max(list.next, now + LEAST_MS), now + MOST_MS);
        }
        tell();
        plan();
    }

    async function fetchPicture(url: string) {
        const response = await get(url);
        return (await response?.arrayBuffer().catch(() => null)) ?? null;
    }

    /** The picture at `url` as it came; `null` where it cannot be had, which is the answer for a minute. */
    function picture(url: string): Promise<ArrayBuffer | null> {
        const before = held.get(url);
        if (before) return before;
        const coming = fetchPicture(url);
        held.set(url, coming);
        void coming.then((png) => png || setTimeout(() => held.get(url) === coming && held.delete(url), AGAIN_MS));
        return coming;
    }

    /** Somebody looks, or looks again: what was held may be from long ago. */
    function look() {
        if (list && !document.hidden && stateOf(list, Date.now()) === 'unavailable') {
            list = null;
            tell();
        }
        plan();
    }
    function online() {
        if (failed) due = 0;
        plan();
    }
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', online);

    return {
        /** Somebody looks, or nobody does any more. */
        want(now: boolean) {
            if (now === wanted) return;
            wanted = now;
            if (now) look();
            else clearTimeout(timer);
        },
        picture,
        dispose() {
            wanted = false;
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', look);
            window.removeEventListener('online', online);
        },
    };
}
