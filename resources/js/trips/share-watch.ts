// Whether a link still reads while its trip is on the screen (`GET /api/shared/{code}/status`, `docs/app-api.md`): the page of a
// code (`pages/SharedTrip.vue`) and the route followed from one on `/kart` (`trips/model.ts`) ask when the page is
// shown again and once a minute while it is visible, so that a trip whose link was withdrawn goes from a page that is
// already open.
//
// Only a `204` and a `404` say anything. No network, a `429`, a server error or a sign-in page of some Wi-Fi leaves the trip and
// its known end as they were, and the next question comes no sooner for it.
import { shareDeadline, type ShareClock } from './deadline';

/** How often a visible page asks. */
export const STATUS_MS = 60_000;

/**
 * Tells `clock` what the server says of `code`, until the returned function is called. `atOnce` asks right away (nothing else has
 * told the page when the share ends); while `resting` nothing is asked.
 */
export function watchShare(
    code: string,
    clock: ShareClock,
    { atOnce, resting }: { atOnce?: boolean; resting?: () => boolean } = {},
): () => void {
    const life = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asking: AbortController | undefined;

    /** Asks nothing more. A question on its way is taken back: its answer would be old news when the page is shown again. */
    function rest() {
        clearTimeout(timer);
        asking?.abort();
        asking = undefined;
    }

    /** The next question comes a minute from now, whatever becomes of this one; one that has stalled until then is given up. */
    function later() {
        timer = setTimeout(() => {
            rest();
            void ask();
        }, STATUS_MS);
    }

    async function ask() {
        if (asking || life.signal.aborted) return;
        clearTimeout(timer);
        later();
        if (resting?.()) return;
        const mine = (asking = new AbortController());
        const asked = Date.now();
        const answer = await fetch(`/api/shared/${encodeURIComponent(code)}/status`, {
            cache: 'no-store',
            credentials: 'omit',
            signal: mine.signal,
        }).catch(() => null);
        if (asking !== mine) return;
        asking = undefined;
        // A walk that began while the question was on its way keeps its route, as if it had not been asked.
        if (resting?.()) return;
        const left = answer?.headers.get('X-Share-Remaining-Ms');
        // Final, whatever was heard before: the device's clock can have been set back meanwhile.
        if (answer?.status === 404) clock.hear(0, Infinity);
        if (answer?.status === 204) clock.hear(left == null ? Infinity : shareDeadline(asked, left), asked);
    }

    /** The page was hidden, shown, frozen by the browser or taken back from its Back/Forward cache. */
    function look(event: Event) {
        if (event.type === 'pagehide' || document.hidden) return rest();
        if (event.type === 'pageshow' && !(event as PageTransitionEvent).persisted) return;
        clock.hear();
        void ask();
    }

    document.addEventListener('visibilitychange', look, life);
    window.addEventListener('pagehide', look, life);
    window.addEventListener('pageshow', look, life);
    if (!document.hidden) {
        if (atOnce) void ask();
        else later();
    }

    return () => {
        life.abort();
        rest();
    };
}
